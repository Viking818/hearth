// Hearth updating itself: looks at the latest release on GitHub, downloads its update file, checks it, and installs
// it beside the user's data, where the starter picks it on the next start (see boot.mjs for why and how it is safe).
// Nothing installs by itself: the page shows the new version, and the user presses Update.
import fs from 'node:fs';
import path from 'node:path';
import { APP_VERSION, ROOT, DIRS } from './settings.mjs';
import { pathToFileURL } from 'node:url';
import { UPDATE_KEYS, readPackage, verifyInstalled, cmpVersion, isVersion, updatesDir, packagedNode, failedVersions, clearFailed } from './boot.mjs';

export const REPO = 'Viking818/hearth';
const MAX_DOWNLOAD = 100 << 20;
const assetName = (version) => `Hearth-update-${version}.json.gz`;
const downloaded = (data, version) => path.join(updatesDir(data), 'download', assetName(version));
const pageOf = (version) => `https://github.com/${REPO}/releases/tag/v${version}`;

async function fetchLimited(fetch, url, max) {
  const res = await fetch(url, { headers: { 'user-agent': 'Hearth' }, redirect: 'follow', signal: AbortSignal.timeout(10 * 60e3) });
  if (!res.ok) throw new Error(`The download answered ${res.status}`);
  const parts = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > max) throw new Error('The update file is too large.');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function writeWhole(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * The newer release, if there is one: { version, ready, installer, notes, page, error }, or null.
 *   ready      the update file is downloaded and checked; installDownloaded() will take it
 *   installer  this release needs the setup program (it has no update file, or needs a newer installed Hearth)
 *   notes      what is new, from the signed list only ({ en: [], ru: [] })
 *   refused    the update file is there but failed the check (another key, changed files, another version)
 *   error      why a release with an update file is not ready (the failed check, or a download that broke)
 * The addresses are built here: nothing from GitHub's answer is followed. Throws when GitHub cannot be reached.
 */
export async function checkRelease({ current, baseVersion, data, keys = UPDATE_KEYS, fetch = globalThis.fetch, api = 'https://api.github.com', download = 'https://github.com' }) {
  const res = await fetch(`${api}/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Hearth' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const rel = await res.json();
  const version = String(rel?.tag_name || '').replace(/^v/, '');
  if (rel?.tag_name !== `v${version}` || !isVersion(version) || cmpVersion(version, current) <= 0) return null;
  const out = { version, ready: false, installer: false, refused: false, notes: { en: [], ru: [] }, page: pageOf(version), error: '' };
  const asset = (Array.isArray(rel.assets) ? rel.assets : []).find((a) => a?.name === assetName(version));
  if (!asset) return { ...out, installer: true };
  const file = downloaded(data, version);
  let buf = null;
  try {
    buf = fs.readFileSync(file); // fetched on an earlier look
    readPackage(buf, { keys });
  } catch {
    buf = null;
  }
  if (!buf) {
    try {
      if (Number(asset.size) > MAX_DOWNLOAD) throw new Error('The update file is too large.');
      buf = await fetchLimited(fetch, `${download}/${REPO}/releases/download/v${version}/${assetName(version)}`, MAX_DOWNLOAD);
    } catch (err) {
      return { ...out, error: String(err.message || err) }; // it did not come down: the next look tries again
    }
  }
  try {
    const { manifest } = readPackage(buf, { keys });
    if (manifest.version !== version) throw new Error('The update’s version is not the release’s.');
    out.notes = manifest.notes;
    if (cmpVersion(manifest.base, baseVersion) > 0) return { ...out, installer: true };
    writeWhole(file, buf);
    return { ...out, ready: true };
  } catch (err) {
    fs.rmSync(file, { force: true });
    return { ...out, refused: true, error: String(err.message || err) }; // it is not what Hearth's key signed
  }
}

/**
 * Installs a checked update into <data>/updates/<version> and makes it the one to start. Returns its signed list.
 * current: the version running now. baseVersion: the version of the installed program (its starter).
 * previous: the running version when it is an update itself; the starter goes back to it if the new one fails.
 */
export function installPackage(buf, { data, current, baseVersion, previous = '', keys = UPDATE_KEYS }) {
  const pkg = readPackage(buf, { keys });
  const m = pkg.manifest;
  if (cmpVersion(m.version, current) <= 0) throw new Error(`Hearth is already ${current}: the update (${m.version}) is not newer.`);
  if (cmpVersion(m.base, baseVersion) > 0) throw new Error(`Hearth ${m.version} needs the setup program: it cannot be installed from inside ${baseVersion}.`);
  const root = updatesDir(data);
  const dir = path.join(root, m.version);
  const tmp = path.join(root, `${m.version}.new-${process.pid}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [rel, bytes] of pkg.files) {
    const file = path.join(tmp, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  fs.writeFileSync(path.join(tmp, 'manifest.json'), pkg.text);
  fs.writeFileSync(path.join(tmp, 'manifest.sig'), pkg.signature);
  verifyInstalled(tmp, { keys }); // as the starter will read it
  // On Windows a virus scanner may still hold a file it has just looked at: wait and try again.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, dir);
      break;
    } catch (err) {
      if (i >= 10 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  writeWhole(path.join(root, 'current.json'), JSON.stringify({ version: m.version, ...(isVersion(previous) && previous !== m.version ? { previous } : {}) }));
  clearFailed(data, m.version);
  return m;
}

/** Installs the update checkRelease() left ready. */
export function installDownloaded({ version, data, current, baseVersion, previous = '', keys = UPDATE_KEYS }) {
  if (!isVersion(version)) throw new Error('No update is ready.');
  return installPackage(fs.readFileSync(downloaded(data, version)), { data, current, baseVersion, previous, keys });
}

/**
 * Clears what is left of earlier updates: every version folder but the one to start next (and the running one, when
 * Hearth runs from an update: fromUpdate), and downloads that are not newer than the running version.
 */
export function cleanUpdates({ data, running, baseVersion, fromUpdate = false }) {
  const root = updatesDir(data);
  let next = '';
  try {
    next = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8')).version;
  } catch {}
  if (!isVersion(next) || cmpVersion(next, baseVersion) <= 0) {
    next = '';
    fs.rmSync(path.join(root, 'current.json'), { force: true });
  }
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {}
  for (const name of names) {
    if (['current.json', 'failed.json', 'download'].includes(name) || (fromUpdate && name === running) || name === next) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {} // still in use: the next start clears it
  }
  try {
    for (const name of fs.readdirSync(path.join(root, 'download'))) {
      const v = /^Hearth-update-(.+)\.json\.gz$/.exec(name)?.[1];
      if (!isVersion(v) || cmpVersion(v, running) <= 0) fs.rmSync(path.join(root, 'download', name), { force: true });
    }
  } catch {}
}

// ---- This running Hearth ----

const baseRoot = process.env.HEARTH_BASE_ROOT || ROOT;
const baseVersion = isVersion(process.env.HEARTH_BASE_VERSION) ? process.env.HEARTH_BASE_VERSION : APP_VERSION;
const packaged = packagedNode(baseRoot);
const fromUpdate = path.resolve(ROOT) !== path.resolve(baseRoot); // this Hearth is an update itself
// The keys that count are the starter's: it decides on every start whether an update may run. An update checked
// with any other list could be installed and then never started.
let KEYS = UPDATE_KEYS;
if (fromUpdate) {
  try {
    KEYS = (await import(pathToFileURL(path.join(baseRoot, 'server', 'boot.mjs')).href)).UPDATE_KEYS;
  } catch {}
}
// The starter (index.mjs) runs this program and can start it again; started directly (node server/main.mjs), no.
const canRestart = Boolean(process.env.HEARTH_STARTER && process.send);
let latest = null;
let checkedAt = 0;
let error = '';
let installing = '';

export function appUpdateState() {
  const failed = failedVersions(DIRS.data).filter((v) => cmpVersion(v, APP_VERSION) > 0).sort(cmpVersion).pop() || '';
  return {
    current: APP_VERSION,
    base: baseVersion,
    packaged, // false: started from source, where updates come with the source
    canRestart,
    latest,
    checkedAt,
    error,
    installing,
    failed, // the newest update that did not start
    skipped: process.env.HEARTH_UPDATE_SKIPPED === 'invalid' ? 'invalid' : '', // an update was changed after it was installed
  };
}

export async function checkAppUpdate() {
  if (!packaged) return appUpdateState();
  try {
    latest = await checkRelease({
      current: APP_VERSION,
      baseVersion,
      data: DIRS.data,
      keys: KEYS,
      api: process.env.HEARTH_UPDATE_API || undefined,
      download: process.env.HEARTH_UPDATE_DOWNLOAD || undefined,
    });
    error = '';
  } catch (err) {
    error = String(err.message || err);
  }
  checkedAt = Date.now();
  return appUpdateState();
}

/** Installs the update that is ready. The caller then restarts Hearth (exit code RESTART). */
export function installAppUpdate() {
  if (!packaged || !canRestart) throw new Error('This Hearth was not started by its own launcher, so it cannot update itself.');
  if (!latest?.ready) throw new Error('No update is ready.');
  // (A program whose own version number was wrong would install over the folder it runs from.)
  if (path.resolve(updatesDir(DIRS.data), latest.version) === path.resolve(ROOT)) throw new Error('This version is the one that is running.');
  const m = installDownloaded({ version: latest.version, data: DIRS.data, current: APP_VERSION, baseVersion, previous: fromUpdate ? APP_VERSION : '', keys: KEYS });
  installing = m.version;
  return m.version;
}

/** On start: tell the starter Hearth is up (so it knows the update works), and clear old updates away. */
export function startedUp() {
  if (canRestart) {
    process.send({ hearth: 'ready', version: APP_VERSION });
  }
  // Only the installed Hearth clears updates away: one started from source may share its data folder.
  try {
    if (packaged) cleanUpdates({ data: DIRS.data, running: APP_VERSION, baseVersion, fromUpdate });
  } catch {}
}
