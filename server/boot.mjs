// Which copy of Hearth runs: the installed program, or an update that was put beside the user's data.
//
// Hearth updates itself from its GitHub releases (app-update.mjs). An update is never written over the installed
// program: it goes to <data>/updates/<version>, and the starter (index.mjs) picks it on the next start. So nothing
// in the Mac app or in Program Files changes, its signature stays whole, and going back is always possible.
//
// An update is the one way code reaches every computer Hearth is installed on, so it is trusted only when it is
// signed with the release key (Ed25519; the private half never leaves its owner's computer) and every file matches
// the signed list. That is checked when the update is downloaded and again on every start: a file changed or added
// in the data folder afterwards, by anything, and Hearth runs the installed program instead.
//
// This file and index.mjs use nothing but Node.js itself, and nothing in them is taken from an update.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// The release keys Hearth trusts (public halves). A new key is added here before the old one is retired.
export const UPDATE_KEYS = ['MCowBQYDK2VwAyEAVhdcSXnkMrhgKnXD5vXH+8ASC6GQCsE/YhiKExK9q3M='];

export const RESTART = 75; // the program's exit code for "start me again" (after an update)
const SIGNED_AS = 'hearth-update-v1\n'; // what a signature covers: this line, then the list of files
const MAX_PACKAGE = 200 << 20;

/** Where Hearth keeps its data (settings.mjs uses this too). */
export function dataDir(env = process.env, platform = process.platform) {
  if (env.HEARTH_DATA_DIR) return path.resolve(env.HEARTH_DATA_DIR);
  const home = os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Hearth');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Hearth');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'hearth');
}

export const updatesDir = (data) => path.join(data, 'updates');

export const isVersion = (v) => typeof v === 'string' && /^\d{1,6}(\.\d{1,6}){1,3}$/.test(v);

export function cmpVersion(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * True when Hearth runs on the Node.js that came with it (the Mac app, the Windows package). Started from source
 * (git, npm start) it is not updated this way: there the source is the program.
 */
export function packagedNode(root, execPath = process.execPath, platform = process.platform) {
  const own = platform === 'win32' ? path.join(root, '..', 'node', 'node.exe') : path.join(root, '..', 'node');
  try {
    const a = fs.realpathSync(own);
    const b = fs.realpathSync(execPath);
    return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i; // names Windows keeps for devices

/** A file an update may hold: package.json, or something inside server/ or public/. */
export function safePath(rel) {
  if (typeof rel !== 'string' || rel.length > 240) return false;
  if (rel === 'package.json') return true;
  if (!/^(server|public)\/[A-Za-z0-9._@+ \-/]+$/.test(rel)) return false;
  return rel.split('/').every((part) => part && part !== '.' && part !== '..' && !part.endsWith('.') && !part.endsWith(' ') && !RESERVED.test(part));
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** The signed list of an update, checked: { app, version, base, at, notes, files: { path: { size, sha256 } } }. */
export function verifyManifest(text, signature, keys = UPDATE_KEYS) {
  if (typeof text !== 'string' || typeof signature !== 'string') throw new Error('This is not a Hearth update.');
  const sig = Buffer.from(signature, 'base64');
  const signed = Buffer.from(SIGNED_AS + text, 'utf8');
  const ok = keys.some((k) => {
    try {
      return crypto.verify(null, signed, crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }), sig);
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error('The update’s signature is not Hearth’s.');
  const m = JSON.parse(text);
  if (m?.app !== 'hearth' || !isVersion(m.version) || !isVersion(m.base) || !m.files || typeof m.files !== 'object') throw new Error('The update’s list of files is not readable.');
  for (const [rel, f] of Object.entries(m.files)) {
    if (!safePath(rel)) throw new Error(`The update names a file outside the program: ${rel}`);
    if (!Number.isInteger(f?.size) || f.size < 0 || !/^[0-9a-f]{64}$/.test(f?.sha256 || '')) throw new Error(`The update’s list is wrong about the file ${rel}`);
  }
  for (const need of ['package.json', 'server/main.mjs']) if (!Object.hasOwn(m.files, need)) throw new Error(`The update lacks the file ${need}`);
  const notes = (l) => (Array.isArray(m.notes?.[l]) ? m.notes[l].filter((x) => typeof x === 'string').slice(0, 30).map((x) => x.slice(0, 500)) : []);
  return { app: m.app, version: m.version, base: m.base, at: Number(m.at) || 0, notes: { en: notes('en'), ru: notes('ru') }, files: m.files };
}

/**
 * A downloaded update, checked in full: { manifest, text, signature, files: Map(path -> Buffer) }.
 * Throws when the signature is not from a trusted key, or when the files are not exactly the signed ones.
 */
export function readPackage(buf, { keys = UPDATE_KEYS } = {}) {
  let p;
  try {
    p = JSON.parse(zlib.gunzipSync(buf, { maxOutputLength: MAX_PACKAGE }).toString('utf8'));
  } catch {
    throw new Error('This is not a Hearth update.');
  }
  if (p?.hearthUpdate !== 1 || !p.files || typeof p.files !== 'object') throw new Error('This is not a Hearth update.');
  const manifest = verifyManifest(p.manifest, p.signature, keys);
  for (const rel of Object.keys(p.files)) if (!Object.hasOwn(manifest.files, rel)) throw new Error(`The update holds a file its signed list does not name: ${rel}`);
  const files = new Map();
  for (const [rel, want] of Object.entries(manifest.files)) {
    if (typeof p.files[rel] !== 'string') throw new Error(`The update lacks the file ${rel}`);
    const data = Buffer.from(p.files[rel], 'base64');
    if (data.length !== want.size || sha256(data) !== want.sha256) throw new Error(`The file ${rel} in the update is not the signed one.`);
    files.set(rel, data);
  }
  if (readJsonText(files.get('package.json'))?.version !== manifest.version) throw new Error('The update’s version does not match the program in it.');
  return { manifest, text: p.manifest, signature: p.signature, files };
}

function readJsonText(buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']); // what a file manager leaves in a folder it showed

function walk(dir, rel = '', out = []) {
  const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  if (!entries.length && rel) out.push({ rel, file: false }); // an empty folder is not in the signed list either
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(dir, r, out);
    else out.push({ rel: r, file: e.isFile(), junk: e.isFile() && JUNK.has(e.name) }); // a link, a pipe or a device is not a file
  }
  return out;
}

/**
 * An installed update, checked again: its signed list, when every file is still the signed one and nothing was added.
 * tidy: first remove what a file manager left behind (.DS_Store and the like), so looking into the folder with
 * Finder or Explorer does not spoil the update. They are removed, not passed over: nothing unsigned stays.
 */
export function verifyInstalled(dir, { keys = UPDATE_KEYS, tidy = false } = {}) {
  const manifest = verifyManifest(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), fs.readFileSync(path.join(dir, 'manifest.sig'), 'utf8').trim(), keys);
  let found = walk(dir);
  if (tidy && found.some((f) => f.junk)) {
    for (const f of found.filter((x) => x.junk)) fs.rmSync(path.join(dir, ...f.rel.split('/')), { force: true });
    found = walk(dir);
  }
  for (const f of found) {
    if (!f.file) throw new Error(`Not a plain file: ${f.rel}`);
    if (f.rel !== 'manifest.json' && f.rel !== 'manifest.sig' && !Object.hasOwn(manifest.files, f.rel)) throw new Error(`A file was added: ${f.rel}`);
  }
  for (const [rel, want] of Object.entries(manifest.files)) {
    const data = fs.readFileSync(path.join(dir, ...rel.split('/')));
    if (data.length !== want.size || sha256(data) !== want.sha256) throw new Error(`A file was changed: ${rel}`);
  }
  return manifest;
}

const failedFile = (data) => path.join(updatesDir(data), 'failed.json');

/** The versions of the updates that did not start, oldest first. */
export function failedVersions(data) {
  const f = readJson(failedFile(data));
  const list = Array.isArray(f?.versions) ? f.versions : [f?.version]; // (one version: the file's first shape)
  return [...new Set(list.filter(isVersion))];
}

export function markFailed(data, version) {
  try {
    fs.mkdirSync(updatesDir(data), { recursive: true });
    fs.writeFileSync(failedFile(data), JSON.stringify({ versions: [...failedVersions(data).filter((v) => v !== version), version].slice(-20), at: Date.now() }));
  } catch {}
}

/** Gives a version another try (it is being installed again). */
export function clearFailed(data, version) {
  const rest = failedVersions(data).filter((v) => v !== version);
  try {
    if (rest.length) fs.writeFileSync(failedFile(data), JSON.stringify({ versions: rest, at: Date.now() }));
    else fs.rmSync(failedFile(data), { force: true });
  } catch {}
}

/**
 * The copy of Hearth to start: { root, version, baseVersion, update, skipped }.
 * update is true when root is an update from the data folder. skipped says why an update there was passed over:
 * 'older' (the installed program is as new), 'failed' (it did not start last time), 'invalid' (it is not the signed
 * one any more, or needs a newer installed program). When the newest update is passed over, the update before it
 * runs if it is still good (current.json names both), so one bad update never throws Hearth back by many versions.
 * skip: versions not to start whatever the files say (the starter's own list of what failed since it began, so a
 * failure it could not write down still never comes round again).
 */
export function pickProgram({ baseRoot, data = dataDir(), keys = UPDATE_KEYS, packaged = packagedNode(baseRoot), skip = [] }) {
  const baseVersion = readJson(path.join(baseRoot, 'package.json'))?.version || '0.0.0';
  const base = { root: baseRoot, version: baseVersion, baseVersion, update: false, skipped: '' };
  if (!packaged) return base;
  const cur = readJson(path.join(updatesDir(data), 'current.json'));
  const failed = new Set([...failedVersions(data), ...skip]);
  let skipped = '';
  for (const version of [cur?.version, cur?.previous]) {
    if (!isVersion(version)) continue;
    if (cmpVersion(version, baseVersion) <= 0) {
      skipped ||= 'older';
      continue;
    }
    if (failed.has(version)) {
      skipped ||= 'failed';
      continue;
    }
    const dir = path.join(updatesDir(data), version);
    try {
      const m = verifyInstalled(dir, { keys, tidy: true });
      if (m.version !== version || cmpVersion(m.base, baseVersion) > 0) throw new Error('Not for this program.');
      return { root: dir, version, baseVersion, update: true, skipped };
    } catch {
      skipped ||= 'invalid';
    }
  }
  return { ...base, skipped };
}
