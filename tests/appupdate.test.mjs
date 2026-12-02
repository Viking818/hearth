// Hearth updating itself from its GitHub releases.
//   - An update is one signed file. Hearth takes it only when the signature is made with the release key and every
//     file in it matches the signed list: a changed byte, an added file or another key and it is refused.
//   - The update is put beside the user's data, never over the installed program. A small starter (server/index.mjs)
//     picks which copy runs, checks the update again on every start, and goes back to the installed program when the
//     update does not start.
// No network and no model needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.HEARTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-test-'));
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const boot = await import('../server/boot.mjs');
const upd = await import('../server/app-update.mjs');
const make = await import('../scripts/make-update.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `hearth-${name}-`));

// A release key of the test's own: the real one never leaves its owner's computer.
function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}
const KEY = newKey();
const KEYS = [KEY.pub];

// A tiny program in the shape of Hearth: it writes down which copy ran, and does what a plan file tells it.
const FAKE_MAIN = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const data = process.env.HEARTH_DATA_DIR;
const log = (line) => fs.appendFileSync(path.join(data, 'runs.log'), line + '\\n');
let plan = {};
try { plan = JSON.parse(fs.readFileSync(path.join(data, 'plan-' + version + '.json'), 'utf8')); } catch {}
log(['run', version, 'base=' + process.env.HEARTH_BASE_VERSION, ...process.argv.slice(2)].join(' '));
fs.writeFileSync(path.join(data, 'pid-' + version), String(process.pid));
if (plan.crash) process.exit(3);
if (plan.hang) { setInterval(() => {}, 1000); await new Promise(() => {}); }
process.send?.({ hearth: 'ready', version });
process.on('message', (m) => { if (m?.hearth === 'stop') { log('stop ' + version); process.exit(0); } });
process.on('disconnect', () => { log('alone ' + version); process.exit(0); });
const once = path.join(data, 'restarted');
if (plan.restart && !fs.existsSync(once)) {
  fs.writeFileSync(once, '1');
  if (plan.current) fs.writeFileSync(path.join(data, 'updates', 'current.json'), JSON.stringify({ version: plan.current }));
  setTimeout(() => process.exit(75), 50);
}
setInterval(() => {}, 1000);
`;

const fakeFiles = (version, extra = {}) =>
  new Map(Object.entries({ 'package.json': JSON.stringify({ name: 'hearth', version }), 'server/main.mjs': FAKE_MAIN, 'public/index.html': `<h1>${version}</h1>`, ...extra }).map(([k, v]) => [k, Buffer.from(v)]));

const pack = (version, { base = '1.0.0', key = KEY, extra, notes } = {}) =>
  make.makePackage({ files: fakeFiles(version, extra), version, base, notes: notes || { en: [`News of ${version}`], ru: [`Новости ${version}`] }, privateKey: key.privateKey });

// An installed Hearth as the Mac app and the Windows package have it: the program in one folder, and next to it the
// Node.js it came with. The starter and the checker are the real ones, trusting the test's key.
function fakeInstall(version = '1.0.0') {
  const dir = tmp('inst');
  const root = path.join(dir, 'hearth');
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  for (const [rel, buf] of fakeFiles(version)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), buf);
  }
  fs.copyFileSync(path.join(ROOT, 'server', 'index.mjs'), path.join(root, 'server', 'index.mjs'));
  const src = fs.readFileSync(path.join(ROOT, 'server', 'boot.mjs'), 'utf8');
  const mine = src.replace(/export const UPDATE_KEYS = \[[^\]]*\];/, `export const UPDATE_KEYS = ['${KEY.pub}'];`);
  assert.notEqual(mine, src, 'the key list in boot.mjs is where the test expects it');
  fs.writeFileSync(path.join(root, 'server', 'boot.mjs'), mine);
  const node = path.join(dir, process.platform === 'win32' ? path.join('node', 'node.exe') : 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.symlinkSync(process.execPath, node);
  return { dir, root, node, data: tmp('data') };
}

function start(inst, args = [], env = {}) {
  const p = spawn(inst.node, [path.join(inst.root, 'server', 'index.mjs'), ...args], { env: { ...process.env, HEARTH_DATA_DIR: inst.data, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', (d) => (p.out += d));
  p.stderr.on('data', (d) => (p.out += d));
  p.done = new Promise((r) => p.once('exit', (code) => r(code)));
  return p;
}

const runs = (inst) => {
  try {
    return fs.readFileSync(path.join(inst.data, 'runs.log'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
};

async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(50);
  }
  return null;
}

test('versions are compared as numbers, part by part', () => {
  assert.ok(boot.cmpVersion('0.2.10', '0.2.9') > 0);
  assert.ok(boot.cmpVersion('0.2.36', '0.2.37') < 0);
  assert.equal(boot.cmpVersion('1.0', '1.0.0'), 0);
  assert.ok(boot.cmpVersion('1.0.0', '0.99.99') > 0);
  for (const ok of ['0.2.37', '1.0', '12.0.1.4']) assert.ok(boot.isVersion(ok), ok);
  for (const bad of ['', 'v0.2.37', '0.2.37-beta', '../0.2.37', '1', '1..2', '1.2.3.4.5', 37, null]) assert.ok(!boot.isVersion(bad), String(bad));
});

test('an update is read only when the release key signed it and every file matches', () => {
  const pkg = boot.readPackage(pack('1.1.0'), { keys: KEYS });
  assert.equal(pkg.manifest.version, '1.1.0');
  assert.equal(pkg.manifest.base, '1.0.0');
  assert.deepEqual(pkg.manifest.notes.ru, ['Новости 1.1.0']);
  assert.deepEqual([...pkg.files.keys()].sort(), ['package.json', 'public/index.html', 'server/main.mjs']);
  assert.match(pkg.files.get('public/index.html').toString(), /1\.1\.0/);

  // Signed by somebody else.
  assert.throws(() => boot.readPackage(pack('1.1.0', { key: newKey() }), { keys: KEYS }), /signature/i);
  // The real key list of this Hearth does not know the test's key either.
  assert.throws(() => boot.readPackage(pack('1.1.0')), /signature/i);

  const open = (buf) => JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
  const shut = (obj) => zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
  // One file changed after signing.
  const changed = open(pack('1.1.0'));
  changed.files['server/main.mjs'] = Buffer.from('process.exit(0)').toString('base64');
  assert.throws(() => boot.readPackage(shut(changed), { keys: KEYS }), /server\/main\.mjs/);
  // A file slipped in that the signed list does not name.
  const added = open(pack('1.1.0'));
  added.files['server/extra.mjs'] = Buffer.from('1').toString('base64');
  assert.throws(() => boot.readPackage(shut(added), { keys: KEYS }), /server\/extra\.mjs/);
  // A file from the list is missing.
  const missing = open(pack('1.1.0'));
  delete missing.files['public/index.html'];
  assert.throws(() => boot.readPackage(shut(missing), { keys: KEYS }), /public\/index\.html/);
  // The signed list itself edited (a higher version number).
  const edited = open(pack('1.1.0'));
  edited.manifest = edited.manifest.replace('"1.1.0"', '"9.9.9"');
  assert.throws(() => boot.readPackage(shut(edited), { keys: KEYS }), /signature/i);
  // Not an update at all.
  assert.throws(() => boot.readPackage(Buffer.from('hello'), { keys: KEYS }));
  assert.throws(() => boot.readPackage(shut({ files: {} }), { keys: KEYS }));
});

test('a signed update still cannot write outside the program’s own folders', () => {
  for (const bad of ['../evil.mjs', 'server/../../evil.mjs', '/etc/passwd', 'C:/evil.mjs', 'server\\evil.mjs', 'settings.json', 'server/', 'server//x.mjs', 'server/./x.mjs', 'public/con.js', 'server/a\u0000.mjs', 'updates/current.json']) {
    assert.ok(!boot.safePath(bad), bad);
    assert.throws(() => boot.readPackage(pack('1.1.0', { extra: { [bad]: 'x' } }), { keys: KEYS }), /path|file/i, bad);
  }
  for (const ok of ['package.json', 'server/main.mjs', 'server/vendor/opusscript/index.js', 'public/js/lang/ru.js', 'public/vendor/a b+c@2.min.js']) assert.ok(boot.safePath(ok), ok);
  // Every real file of Hearth passes.
  for (const rel of make.collectFiles(ROOT).keys()) assert.ok(boot.safePath(rel), rel);
});

test('the whole of Hearth packs into an update that reads back the same', () => {
  const files = make.collectFiles(ROOT);
  assert.ok(files.has('package.json') && files.has('server/main.mjs') && files.has('server/index.mjs') && files.has('public/index.html'));
  assert.ok(![...files.keys()].some((f) => /\.DS_Store|^tests\/|^dist\/|^mac\/|^scripts\//.test(f)), 'only the program itself');
  const version = JSON.parse(files.get('package.json')).version;
  const buf = make.makePackage({ files, version, base: version, notes: { en: ['x'], ru: ['x'] }, privateKey: KEY.privateKey });
  const pkg = boot.readPackage(buf, { keys: KEYS });
  assert.equal(pkg.files.size, files.size);
  for (const [rel, data] of files) assert.ok(pkg.files.get(rel).equals(data), rel);
  assert.ok(buf.length < 20 << 20, `a small download (${buf.length} bytes)`);
  // The version in the signed list must be the one the program itself reports.
  assert.throws(() => make.makePackage({ files, version: '9.9.9', base: version, notes: { en: [], ru: [] }, privateKey: KEY.privateKey }), /version/i);
});

test('on start the update runs only while it is intact, newer and was not given up on', () => {
  const inst = fakeInstall('1.0.0');
  const pick = (over = {}) => boot.pickProgram({ baseRoot: inst.root, data: inst.data, keys: KEYS, packaged: true, ...over });
  assert.deepEqual(pick(), { root: inst.root, version: '1.0.0', baseVersion: '1.0.0', update: false, skipped: '' });

  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  const dir = path.join(inst.data, 'updates', '1.1.0');
  assert.deepEqual(pick(), { root: dir, version: '1.1.0', baseVersion: '1.0.0', update: true, skipped: '' });
  assert.equal(fs.readFileSync(path.join(dir, 'public', 'index.html'), 'utf8'), '<h1>1.1.0</h1>');

  // Started from source (git, npm start): updates are not for it.
  assert.equal(pick({ packaged: false }).update, false);
  // The installed program is as new or newer (a full setup ran since): it wins.
  fs.writeFileSync(path.join(inst.root, 'package.json'), JSON.stringify({ version: '1.1.0' }));
  assert.equal(pick().skipped, 'older');
  fs.writeFileSync(path.join(inst.root, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  assert.equal(pick().update, true);

  // A file changed after it was installed.
  const main = path.join(dir, 'server', 'main.mjs');
  const good = fs.readFileSync(main);
  fs.writeFileSync(main, 'process.exit(0)');
  assert.equal(pick().skipped, 'invalid');
  assert.equal(pick().root, inst.root);
  fs.writeFileSync(main, good);
  assert.equal(pick().update, true);
  // A file added beside the signed ones.
  fs.writeFileSync(path.join(dir, 'server', 'extra.mjs'), '1');
  assert.equal(pick().skipped, 'invalid');
  fs.rmSync(path.join(dir, 'server', 'extra.mjs'));
  // A link in place of a file.
  fs.rmSync(main);
  fs.symlinkSync(path.join(inst.root, 'server', 'main.mjs'), main);
  assert.equal(pick().skipped, 'invalid');
  fs.rmSync(main);
  fs.writeFileSync(main, good);
  assert.equal(pick().update, true);
  // Another key is trusted now.
  assert.equal(pick({ keys: [newKey().pub] }).skipped, 'invalid');

  // It did not start once: Hearth stays on the installed program until the update is installed again.
  boot.markFailed(inst.data, '1.1.0');
  assert.equal(pick().skipped, 'failed');
  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  assert.equal(pick().update, true);
});

test('an update is not installed over the same or a newer Hearth, nor on a starter too old for it', () => {
  const data = tmp('data');
  const opts = { data, keys: KEYS };
  assert.throws(() => upd.installPackage(pack('1.1.0'), { ...opts, current: '1.1.0', baseVersion: '1.0.0' }), /newer|already/i);
  assert.throws(() => upd.installPackage(pack('1.1.0'), { ...opts, current: '1.2.0', baseVersion: '1.0.0' }), /newer|already/i);
  assert.throws(() => upd.installPackage(pack('1.1.0', { base: '1.0.5' }), { ...opts, current: '1.0.0', baseVersion: '1.0.0' }), /setup|install/i);
  assert.ok(!fs.existsSync(path.join(data, 'updates', 'current.json')));
  // Installing twice is harmless. The version that is running stays until the newer one has started.
  upd.installPackage(pack('1.1.0'), { ...opts, current: '1.0.0', baseVersion: '1.0.0' });
  upd.installPackage(pack('1.1.0'), { ...opts, current: '1.0.0', baseVersion: '1.0.0' });
  upd.installPackage(pack('1.2.0'), { ...opts, current: '1.1.0', baseVersion: '1.0.0' });
  const dirs = () => fs.readdirSync(path.join(data, 'updates')).filter((f) => f !== 'download').sort();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'updates', 'current.json'), 'utf8')), { version: '1.2.0' });
  assert.deepEqual(dirs(), ['1.1.0', '1.2.0', 'current.json']);
  fs.mkdirSync(path.join(data, 'updates', '1.3.0.new-123')); // left by an install that was cut off
  upd.cleanUpdates({ data, running: '1.1.0', baseVersion: '1.0.0', fromUpdate: true });
  assert.deepEqual(dirs(), ['1.1.0', '1.2.0', 'current.json'], '1.1.0 still runs');
  upd.cleanUpdates({ data, running: '1.2.0', baseVersion: '1.0.0', fromUpdate: true });
  assert.deepEqual(dirs(), ['1.2.0', 'current.json']);
  // A setup brought the installed program up to the update: the update is of no use any more.
  upd.cleanUpdates({ data, running: '1.2.0', baseVersion: '1.2.0' });
  assert.deepEqual(dirs(), []);
});

// GitHub as Hearth sees it: the latest release, and its files.
function fakeGitHub({ tag, assets = {}, fail = false } = {}) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    if (fail) throw new Error('offline');
    if (String(url) === 'https://api.test/repos/Viking818/hearth/releases/latest') {
      return new Response(JSON.stringify({ tag_name: tag, html_url: 'https://evil.test/x', assets: Object.keys(assets).map((name) => ({ name, size: assets[name].length, browser_download_url: 'https://evil.test/file' })) }), { status: 200 });
    }
    const name = String(url).split('/').pop();
    if (String(url).startsWith(`https://dl.test/Viking818/hearth/releases/download/${tag}/`) && assets[name]) return new Response(assets[name], { status: 200 });
    return new Response('no', { status: 404 });
  };
  return { fetch, calls, api: 'https://api.test', download: 'https://dl.test' };
}

test('a newer release is fetched, checked and offered with its signed notes', async () => {
  const data = tmp('data');
  const gh = fakeGitHub({ tag: 'v1.1.0', assets: { 'Hearth-update-1.1.0.json.gz': pack('1.1.0'), 'Hearth-Setup-1.1.0.exe': Buffer.from('x') } });
  const r = await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...gh });
  assert.deepEqual(r, { version: '1.1.0', ready: true, installer: false, refused: false, notes: { en: ['News of 1.1.0'], ru: ['Новости 1.1.0'] }, page: 'https://github.com/Viking818/hearth/releases/tag/v1.1.0', error: '' });
  assert.ok(!gh.calls.some((u) => u.includes('evil.test')), 'addresses come from Hearth, not from the answer');
  // The checked file waits in the data folder; the next look does not download it again.
  const again = fakeGitHub({ tag: 'v1.1.0', assets: { 'Hearth-update-1.1.0.json.gz': pack('1.1.0') } });
  assert.equal((await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...again })).ready, true);
  assert.equal(again.calls.length, 1);
  // And it installs from there.
  assert.equal(upd.installDownloaded({ version: '1.1.0', data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS }).version, '1.1.0');
  assert.equal(boot.pickProgram({ baseRoot: fakeInstall('1.0.0').root, data, keys: KEYS, packaged: true }).version, '1.1.0');
});

test('nothing is offered for the same version, and a release without an update file points to the download page', async () => {
  const data = tmp('data');
  const same = fakeGitHub({ tag: 'v1.0.0', assets: { 'Hearth-update-1.0.0.json.gz': pack('1.0.0') } });
  assert.equal(await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...same }), null);
  assert.equal(same.calls.length, 1, 'nothing downloaded');
  const older = fakeGitHub({ tag: 'v0.9.0' });
  assert.equal(await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...older }), null);

  const bare = fakeGitHub({ tag: 'v1.1.0', assets: { 'Hearth-Setup-1.1.0.exe': Buffer.from('x') } });
  const r = await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...bare });
  assert.equal(r.ready, false);
  assert.equal(r.installer, true);
  assert.equal(r.page, 'https://github.com/Viking818/hearth/releases/tag/v1.1.0');
  // The update needs a newer starter than this Hearth was installed with: the setup has to run once.
  const needs = fakeGitHub({ tag: 'v1.2.0', assets: { 'Hearth-update-1.2.0.json.gz': pack('1.2.0', { base: '1.1.0' }) } });
  const n = await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...needs });
  assert.equal(n.ready, false);
  assert.equal(n.installer, true);
  assert.deepEqual(n.notes.en, ['News of 1.2.0']);
});

test('a release that fails the check is never made ready', async () => {
  const data = tmp('data');
  // Signed with another key (a stolen GitHub account, say).
  const forged = fakeGitHub({ tag: 'v1.1.0', assets: { 'Hearth-update-1.1.0.json.gz': pack('1.1.0', { key: newKey() }) } });
  const r = await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...forged });
  assert.equal(r.ready, false);
  assert.equal(r.installer, false);
  assert.equal(r.refused, true, 'refused by the check, which is not the same as a download that broke');
  assert.match(r.error, /signature/i);
  assert.deepEqual(r.notes, { en: [], ru: [] }, 'unsigned words are not shown');
  assert.throws(() => upd.installDownloaded({ version: '1.1.0', data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS }));
  // A real, signed, but older update put under a newer release's name.
  const replay = fakeGitHub({ tag: 'v1.3.0', assets: { 'Hearth-update-1.3.0.json.gz': pack('1.1.0') } });
  const p = await upd.checkRelease({ current: '1.2.0', baseVersion: '1.0.0', data, keys: KEYS, ...replay });
  assert.equal(p.ready, false);
  assert.equal(p.refused, true);
  assert.match(p.error, /version/i);
  // The file did not come down (the release lists it, the download fails): not ready, not refused, tried again later.
  const gone = fakeGitHub({ tag: 'v1.4.0', assets: { 'Hearth-update-1.4.0.json.gz': pack('1.4.0') } });
  const lost = await upd.checkRelease({ current: '1.2.0', baseVersion: '1.0.0', data, keys: KEYS, ...gone, download: 'https://elsewhere.test' });
  assert.deepEqual({ ready: lost.ready, refused: lost.refused, installer: lost.installer }, { ready: false, refused: false, installer: false });
  assert.match(lost.error, /404/);
  // A tag that is not a version, and no network at all: nothing to offer, and no error thrown at the user.
  assert.equal(await upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...fakeGitHub({ tag: 'nightly' }) }), null);
  await assert.rejects(() => upd.checkRelease({ current: '1.0.0', baseVersion: '1.0.0', data, keys: KEYS, ...fakeGitHub({ fail: true }) }), /offline/);
});

test('the starter runs the installed program, and the update once one is there', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  let p = start(inst, ['--open', '--port', '7999']);
  assert.ok(await until(() => runs(inst).length === 1), p.out);
  assert.deepEqual(runs(inst), ['run 1.0.0 base=1.0.0 --open --port 7999']);
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
  assert.deepEqual(runs(inst).slice(1), ['stop 1.0.0'], 'it was asked to stop, not cut off');

  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  p = start(inst);
  assert.ok(await until(() => runs(inst).length === 3), p.out);
  assert.equal(runs(inst)[2], 'run 1.1.0 base=1.0.0');
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
});

test('an update that does not start: the starter goes back to the installed program and remembers', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  fs.writeFileSync(path.join(inst.data, 'plan-1.1.0.json'), JSON.stringify({ crash: true }));
  let p = start(inst);
  assert.ok(await until(() => runs(inst).length === 2), p.out);
  assert.deepEqual(runs(inst), ['run 1.1.0 base=1.0.0', 'run 1.0.0 base=1.0.0']);
  assert.deepEqual(boot.failedVersions(inst.data), ['1.1.0']);
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
  // The next start does not try it again.
  p = start(inst);
  assert.ok(await until(() => runs(inst).filter((l) => l.startsWith('run')).length === 3), p.out);
  assert.equal(runs(inst).filter((l) => l.startsWith('run'))[2], 'run 1.0.0 base=1.0.0');
  p.kill('SIGTERM');
  await p.done;
});

test('after an update Hearth restarts itself into it, without opening a second window', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  // As if 1.1.0 was installed while 1.0.0 runs: the running one asks for a restart (exit code 75).
  fs.rmSync(path.join(inst.data, 'updates', 'current.json'));
  fs.writeFileSync(path.join(inst.data, 'plan-1.0.0.json'), JSON.stringify({ restart: true, current: '1.1.0' }));
  const p = start(inst, ['--open']);
  assert.ok(await until(() => runs(inst).length === 2), p.out);
  assert.deepEqual(runs(inst), ['run 1.0.0 base=1.0.0 --open', 'run 1.1.0 base=1.0.0']);
  assert.equal(p.exitCode, null, 'the starter itself kept running, so the app that launched it noticed nothing');
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
});

test('the starter cut off: the program it started stops too', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  const p = start(inst);
  assert.ok(await until(() => runs(inst).length === 1), p.out);
  p.kill('SIGKILL');
  await p.done;
  assert.ok(await until(() => runs(inst).includes('alone 1.0.0')), 'the program noticed and stopped');
});

test('the starter needs nothing but the checker, so an update can never break it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.mjs'), 'utf8');
  const from = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(from.filter((f) => !f.startsWith('node:')), ['./boot.mjs']);
  const bootSrc = fs.readFileSync(path.join(ROOT, 'server', 'boot.mjs'), 'utf8');
  assert.deepEqual([...bootSrc.matchAll(/from '([^']+)'/g)].map((m) => m[1]).filter((f) => !f.startsWith('node:')), []);
  assert.ok(src.length < 6000, 'and it stays small');
});

test('the real Hearth tells its starter when it is up, and stops when the starter is cut off', { timeout: 60000 }, async () => {
  const data = tmp('data');
  const PORT = 7534;
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ port: PORT, language: 'en', autoLoad: false, checkUpdates: false }));
  const p = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], { cwd: ROOT, env: { ...process.env, HEARTH_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  const ping = async () => {
    try {
      return await (await fetch(`http://127.0.0.1:${PORT}/api/ping`, { signal: AbortSignal.timeout(1000) })).json();
    } catch {
      return null;
    }
  };
  try {
    assert.ok(await until(ping, 20000), out);
    const state = await (await fetch(`http://127.0.0.1:${PORT}/api/updates`)).json();
    assert.equal(state.app.packaged, false, 'started from source: updates come with the source');
    assert.equal(state.app.canRestart, true);
    const run = JSON.parse(fs.readFileSync(path.join(data, 'run.json'), 'utf8'));
    assert.notEqual(run.pid, p.pid, 'the program is its own process under the starter');
    p.kill('SIGKILL');
    assert.ok(await until(async () => !(await ping()), 20000), 'Hearth stopped with its starter');
  } finally {
    p.kill('SIGKILL');
  }
});

test('the page says the right thing about Hearth’s own version', async () => {
  const { updateView, notesOf } = await import('../public/js/update-view.js');
  const app = (over = {}) => ({ current: '1.0.0', packaged: true, canRestart: true, latest: null, failed: '', ...over });
  const rel = (over = {}) => ({ version: '1.1.0', ready: false, installer: false, notes: { en: ['A'], ru: [] }, page: 'p', error: '', ...over });
  assert.deepEqual(updateView(undefined), { kind: '', version: '' });
  assert.deepEqual(updateView(app()), { kind: '', version: '' }, 'up to date: nothing shown');
  assert.deepEqual(updateView(app({ latest: rel({ ready: true }) })), { kind: 'ready', version: '1.1.0' });
  assert.equal(updateView(app({ latest: rel({ installer: true }) })).kind, 'setup');
  // Checked and ready, but this Hearth was started without its starter: it cannot restart itself.
  assert.equal(updateView(app({ canRestart: false, latest: rel({ ready: true }) })).kind, 'setup');
  assert.equal(updateView(app({ latest: rel({ refused: true, error: 'The update’s signature is not Hearth’s.' }) })).kind, 'unchecked');
  // A download that broke is tried again at the next look: no card for it, only a line in Settings.
  assert.equal(updateView(app({ latest: rel({ error: 'The download answered 502' }) })).kind, 'later');
  // Installed but it did not start; a still newer release takes over the card.
  assert.deepEqual(updateView(app({ failed: '1.1.0', latest: rel({ ready: true }) })), { kind: 'failed', version: '1.1.0' });
  assert.deepEqual(updateView(app({ failed: '1.1.0' })), { kind: 'failed', version: '1.1.0' });
  assert.deepEqual(updateView(app({ failed: '1.1.0', latest: rel({ version: '1.2.0', ready: true }) })), { kind: 'ready', version: '1.2.0' });
  // From source: never.
  assert.equal(updateView(app({ packaged: false, latest: rel({ ready: true }) })).kind, '');
  // The notes in the page's language, English when that one has none.
  assert.deepEqual(notesOf(rel({ notes: { en: ['A'], ru: ['Б'] } }), 'ru'), ['Б']);
  assert.deepEqual(notesOf(rel(), 'ru'), ['A']);
  assert.deepEqual(notesOf(null, 'ru'), []);
});

test('this release is ready to be made into an update', () => {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.ok(boot.UPDATE_KEYS.length > 0, 'a release key is trusted');
  const rec = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'update-base.json'), 'utf8'));
  assert.ok(boot.isVersion(rec.base) && boot.cmpVersion(rec.base, version) <= 0, 'the base version is this one or older');
  // What an update cannot change: the starter, the launchers, the Node.js inside the packages.
  const print = make.launcherPrint(ROOT);
  assert.equal(print, rec.launcher, `The starter, a launcher or the Node.js version changed. An installed Hearth gets such a change only from the setup program. If this version cannot run without it, set "base" in scripts/update-base.json to ${version} (the release then asks for the setup once). Either way, put this there as "launcher": ${print}`);
  const notes = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'update-notes.json'), 'utf8'))[version];
  assert.ok(notes?.en?.length && notes?.ru?.length, `scripts/update-notes.json says what is new in ${version}, in English and Russian`);
});

test('an update that does not start goes back to the update before it, not all the way to the installed program', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  const opts = { data: inst.data, baseVersion: '1.0.0', keys: KEYS };
  upd.installPackage(pack('1.1.0'), { ...opts, current: '1.0.0' });
  // 1.2.0 is installed while 1.1.0 (an update itself) runs.
  upd.installPackage(pack('1.2.0'), { ...opts, current: '1.1.0', previous: '1.1.0' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(inst.data, 'updates', 'current.json'), 'utf8')), { version: '1.2.0', previous: '1.1.0' });
  const pick = () => boot.pickProgram({ baseRoot: inst.root, data: inst.data, keys: KEYS, packaged: true });
  assert.equal(pick().version, '1.2.0');

  fs.writeFileSync(path.join(inst.data, 'plan-1.2.0.json'), JSON.stringify({ crash: true }));
  const p = start(inst);
  assert.ok(await until(() => runs(inst).length === 2), p.out);
  assert.deepEqual(runs(inst), ['run 1.2.0 base=1.0.0', 'run 1.1.0 base=1.0.0']);
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
  assert.deepEqual({ version: pick().version, update: pick().update, skipped: pick().skipped }, { version: '1.1.0', update: true, skipped: 'failed' });
  // Clearing up while 1.1.0 runs keeps it, and the one that failed stays for another try.
  upd.cleanUpdates({ data: inst.data, running: '1.1.0', baseVersion: '1.0.0', fromUpdate: true });
  assert.equal(pick().version, '1.1.0');
  // The update before it is broken too: the installed program.
  fs.writeFileSync(path.join(inst.data, 'updates', '1.1.0', 'server', 'main.mjs'), 'process.exit(0)');
  assert.deepEqual({ version: pick().version, update: pick().update }, { version: '1.0.0', update: false });
});

test('two updates in a row that do not start: the installed program runs, and the starter does not go round in circles', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  const opts = { data: inst.data, baseVersion: '1.0.0', keys: KEYS };
  upd.installPackage(pack('1.1.0'), { ...opts, current: '1.0.0' });
  upd.installPackage(pack('1.2.0'), { ...opts, current: '1.1.0', previous: '1.1.0' });
  fs.writeFileSync(path.join(inst.data, 'plan-1.1.0.json'), JSON.stringify({ crash: true }));
  fs.writeFileSync(path.join(inst.data, 'plan-1.2.0.json'), JSON.stringify({ crash: true }));
  const p = start(inst);
  assert.ok(await until(() => runs(inst).length >= 3), p.out);
  await sleep(500);
  assert.deepEqual(runs(inst), ['run 1.2.0 base=1.0.0', 'run 1.1.0 base=1.0.0', 'run 1.0.0 base=1.0.0']);
  assert.deepEqual(boot.failedVersions(inst.data).sort(), ['1.1.0', '1.2.0'], 'both are remembered');
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
  // Installing one of them again gives that one, and only that one, another try.
  upd.installPackage(pack('1.2.0'), { ...opts, current: '1.0.0' });
  assert.deepEqual(boot.failedVersions(inst.data), ['1.1.0']);
});

test('an update cut off from outside is not blamed, and one that hangs is given up on after a while', { timeout: 60000 }, async () => {
  const inst = fakeInstall('1.0.0');
  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  fs.writeFileSync(path.join(inst.data, 'plan-1.1.0.json'), JSON.stringify({ hang: true }));
  // Ended by something else (the system, a task manager) before it was up: that says nothing about the update.
  let p = start(inst);
  const pid = await until(() => {
    try {
      return Number(fs.readFileSync(path.join(inst.data, 'pid-1.1.0'), 'utf8'));
    } catch {
      return 0;
    }
  });
  assert.ok(pid, p.out);
  process.kill(pid, 'SIGKILL');
  assert.notEqual(await p.done, 0);
  assert.deepEqual(boot.failedVersions(inst.data), []);
  assert.deepEqual(runs(inst), ['run 1.1.0 base=1.0.0'], 'and nothing else was started in its place');
  // It never comes up and never exits: after the wait the starter ends it and starts the installed program.
  p = start(inst, [], { HEARTH_START_WAIT_MS: '1500' });
  assert.ok(await until(() => runs(inst).length === 3), p.out);
  assert.deepEqual(runs(inst).slice(1), ['run 1.1.0 base=1.0.0', 'run 1.0.0 base=1.0.0']);
  assert.deepEqual(boot.failedVersions(inst.data), ['1.1.0']);
  p.kill('SIGTERM');
  assert.equal(await p.done, 0);
});

test('files a file manager leaves behind do not spoil an update; anything else added does', () => {
  const inst = fakeInstall('1.0.0');
  upd.installPackage(pack('1.1.0'), { data: inst.data, current: '1.0.0', baseVersion: '1.0.0', keys: KEYS });
  const dir = path.join(inst.data, 'updates', '1.1.0');
  const pick = () => boot.pickProgram({ baseRoot: inst.root, data: inst.data, keys: KEYS, packaged: true });
  for (const junk of ['.DS_Store', path.join('public', '.DS_Store'), path.join('server', 'Thumbs.db'), 'desktop.ini']) fs.writeFileSync(path.join(dir, junk), 'x');
  assert.equal(pick().update, true);
  assert.ok(!fs.existsSync(path.join(dir, 'public', '.DS_Store')), 'they are removed, not left to pile up');
  // Names every object already has must not pass for listed files.
  for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    fs.writeFileSync(path.join(dir, name), 'x');
    assert.equal(pick().skipped, 'invalid', name);
    fs.rmSync(path.join(dir, name));
  }
  fs.mkdirSync(path.join(dir, 'server', 'empty'));
  assert.equal(pick().skipped, 'invalid', 'an added folder');
  fs.rmdirSync(path.join(dir, 'server', 'empty'));
  assert.equal(pick().update, true);
});

test('an update is not built when the program in it would report another version', () => {
  const files = fakeFiles('1.1.0', { 'server/settings.mjs': "export const APP_VERSION = '1.0.9';\n" });
  assert.throws(() => make.makePackage({ files, version: '1.1.0', base: '1.0.0', notes: { en: [], ru: [] }, privateKey: KEY.privateKey }), /APP_VERSION|settings/);
  const ok = fakeFiles('1.1.0', { 'server/settings.mjs': "export const APP_VERSION = '1.1.0';\n" });
  assert.doesNotThrow(() => make.makePackage({ files: ok, version: '1.1.0', base: '1.0.0', notes: { en: [], ru: [] }, privateKey: KEY.privateKey }));
  // And the real program agrees with itself.
  const real = make.collectFiles(ROOT);
  assert.match(real.get('server/settings.mjs').toString(), new RegExp(`APP_VERSION = '${JSON.parse(real.get('package.json')).version.replace(/\./g, '\\.')}'`));
});
