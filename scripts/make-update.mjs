#!/usr/bin/env node
// Builds the update file of a release: dist/Hearth-update-<version>.json.gz, the program itself (server, public,
// package.json) with a signed list of its files. A Hearth that is already installed downloads it from the GitHub
// release, checks the signature and runs the new version (server/boot.mjs, server/app-update.mjs).
//
//   node scripts/make-update.mjs            build and sign the update for the version in package.json
//   node scripts/make-update.mjs --new-key  make the release key (once), and print its public half
//
// The release key (Ed25519) signs every update. Its private half is a file on the releaser's own computer,
// ~/.hearth-release/update-key.pem (or the file named in HEARTH_UPDATE_KEY). It is never put in this folder, in git
// or in a release. Whoever has it can update every installed Hearth, and without it no update can be made: keep a
// copy somewhere safe. Its public half is in server/boot.mjs (UPDATE_KEYS).
//
// What an update needs from the installed program is in scripts/update-base.json: "base" is the oldest installed
// version this update runs on. Raise it to the version being released when the starter, the launchers or the Node.js
// inside the packages change (a test in tests/appupdate.test.mjs says when): such a release needs the setup once.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { UPDATE_KEYS, readPackage, safePath, isVersion } from '../server/boot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['.DS_Store', 'Thumbs.db']);

/** The program's files: Map(path -> Buffer) of package.json and everything in server/ and public/. */
export function collectFiles(root) {
  const files = new Map([['package.json', fs.readFileSync(path.join(root, 'package.json'))]]);
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (SKIP.has(e.name)) continue;
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) files.set(r, fs.readFileSync(path.join(root, r)));
    }
  };
  walk('server');
  walk('public');
  return files;
}

/** The update file (gzip): the files, the list of them with sizes and SHA-256, and the signature over that list. */
export function makePackage({ files, version, base, notes = {}, privateKey, at = Date.now() }) {
  if (!isVersion(version) || !isVersion(base)) throw new Error('The version and the base version must look like 1.2.3');
  const own = JSON.parse(files.get('package.json').toString('utf8')).version;
  if (own !== version) throw new Error(`The version asked for (${version}) is not the one in package.json (${own}).`);
  // The program reports the version in server/settings.mjs; an update that said one number and reported another
  // would be offered again and again.
  const told = /APP_VERSION = '([^']+)'/.exec(files.get('server/settings.mjs')?.toString('utf8') || `APP_VERSION = '${version}'`)?.[1];
  if (told !== version) throw new Error(`APP_VERSION in server/settings.mjs (${told}) is not the version being released (${version}).`);
  const list = {};
  const body = {};
  for (const [rel, data] of files) {
    list[rel] = { size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
    body[rel] = data.toString('base64');
  }
  const manifest = JSON.stringify({ app: 'hearth', version, base, at, notes: { en: notes.en || [], ru: notes.ru || [] }, files: list });
  const signature = crypto.sign(null, Buffer.from(`hearth-update-v1\n${manifest}`, 'utf8'), privateKey).toString('base64');
  return zlib.gzipSync(Buffer.from(JSON.stringify({ hearthUpdate: 1, manifest, signature, files: body })), { level: 9 });
}

// What an update cannot change: the starter, the launchers and the Node.js version. One number for all of them.
const LAUNCHER = ['server/index.mjs', 'server/boot.mjs', 'scripts/node-version.txt', 'mac/HearthApp.swift', 'mac/Info.plist', 'windows/Hearth.vbs', 'windows/Stop-Hearth.vbs', 'windows/installer.nsi'];
export function launcherPrint(root = ROOT) {
  const h = crypto.createHash('sha256');
  // The key list is part of it: a new release key is trusted by an installed Hearth only after a setup brought it.
  for (const rel of LAUNCHER) h.update(`${rel}\n`).update(fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n'));
  return h.digest('hex');
}

const keyFile = () => process.env.HEARTH_UPDATE_KEY || path.join(os.homedir(), '.hearth-release', 'update-key.pem');
const publicHalf = (privateKey) => crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');

function newKey() {
  const file = keyFile();
  if (fs.existsSync(file)) {
    console.log(`The release key is already there: ${file}`);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log(`Made the release key: ${file}\nKeep a copy of this file somewhere safe, and never share it.`);
  }
  console.log(`Its public half, for UPDATE_KEYS in server/boot.mjs:\n${publicHalf(crypto.createPrivateKey(fs.readFileSync(file)))}`);
}

function build() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const { base } = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'update-base.json'), 'utf8'));
  const notes = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'update-notes.json'), 'utf8'))[version];
  if (!notes?.en?.length || !notes?.ru?.length) throw new Error(`Write what is new in ${version} into scripts/update-notes.json first (en and ru).`);
  if (!fs.existsSync(keyFile())) throw new Error(`No release key at ${keyFile()}. Make one with: node scripts/make-update.mjs --new-key`);
  const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile()));
  if (!UPDATE_KEYS.includes(publicHalf(privateKey))) throw new Error('This release key is not in UPDATE_KEYS (server/boot.mjs): no installed Hearth would take the update.');
  const files = collectFiles(ROOT);
  for (const rel of files.keys()) if (!safePath(rel)) throw new Error(`A file name an update may not hold: ${rel}`);
  const buf = makePackage({ files, version, base, notes, privateKey });
  readPackage(buf); // as an installed Hearth will read it
  const out = path.join(ROOT, 'dist', `Hearth-update-${version}.json.gz`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  console.log(`Built dist/${path.basename(out)} (${(buf.length / 1048576).toFixed(1)} MB, ${files.size} files, runs on Hearth ${base} and newer)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes('--new-key')) newKey();
    else build();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
