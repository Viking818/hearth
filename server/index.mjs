#!/usr/bin/env node
// Hearth starts here. This small starter picks which copy of the program runs (the installed one, or an update
// from the data folder: see boot.mjs), runs it as a process of its own, and stays for three things:
//   - after an update the program asks to be started again (exit code 75), and the newer copy starts;
//   - an update that does not come up is given up on, and the installed program starts instead;
//   - whatever launched Hearth (the Mac app, the Windows shortcut, a terminal) keeps seeing one running process.
// It uses nothing but boot.mjs and Node.js itself, and an update never replaces it. The program is main.mjs.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickProgram, markFailed, dataDir, RESTART } from './boot.mjs';

const BASE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// How long an update may take to come up. Hearth answers within seconds; a second copy waiting for the first one
// to answer takes up to two minutes. An update still silent after this is ended, and the version before it starts.
const START_WAIT = Number(process.env.HEARTH_START_WAIT_MS) || 5 * 60e3;
const gaveUp = new Set(); // updates that did not start since this starter began: never tried twice
let args = process.argv.slice(2);
let child = null;
let stopping = false;

// Asked to stop (Ctrl+C, the Mac app quitting, the computer shutting down): the program is asked in words, so it
// unloads the model and saves its work on every system, Windows included, where a signal just ends a process.
function stop(signal) {
  stopping = true;
  if (!child) return process.exit(0);
  try {
    if (child.connected) child.send({ hearth: 'stop' });
    else child.kill(signal);
  } catch {
    child.kill(signal);
  }
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stop(s));

function run() {
  const pick = pickProgram({ baseRoot: BASE, skip: [...gaveUp] });
  if (pick.skipped === 'invalid') console.log(`The update in the data folder is not the signed one any more: starting Hearth ${pick.version}.`);
  if (pick.skipped === 'failed') console.log(`The last update did not start: starting Hearth ${pick.version}.`);
  let ready = false;
  let late = false;
  const me = spawn(process.execPath, [...process.execArgv, path.join(pick.root, 'server', 'main.mjs'), ...args], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
    env: { ...process.env, HEARTH_STARTER: '1', HEARTH_BASE_ROOT: BASE, HEARTH_BASE_VERSION: pick.baseVersion, HEARTH_UPDATE_SKIPPED: pick.skipped },
  });
  child = me;
  const wait = pick.update
    ? setTimeout(() => {
        if (ready || stopping) return;
        late = true;
        me.kill('SIGKILL');
      }, START_WAIT)
    : null;
  me.on('message', (m) => {
    if (m?.hearth === 'ready') ready = true;
  });
  me.once('error', (err) => {
    console.error(err);
    process.exit(1);
  });
  me.once('exit', (code, signal) => {
    clearTimeout(wait);
    child = null;
    if (stopping) return process.exit(code ?? 0);
    if (code === RESTART) {
      args = args.filter((a) => a !== '--open'); // the window is already open
      return run();
    }
    // An update that ended with an error before it was up, or never came up: the version before it starts, and
    // this one is not tried again until it is installed anew. Ended from outside (a signal) says nothing about it.
    if (pick.update && !ready && (late || (signal == null && code !== 0))) {
      console.log(`Hearth ${pick.version} did not start: going back to the version before it.`);
      gaveUp.add(pick.version);
      markFailed(dataDir(), pick.version);
      return run();
    }
    process.exit(code ?? 1);
  });
}

run();
