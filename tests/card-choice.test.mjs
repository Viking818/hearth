// The card the user chose for the model (Models page) reaches the engine: llama-server is started with --device and
// the card's id in that engine's own list. A stand-in engine plays llama-server on a PC with two cards and says what
// it was started with. No model, graphics card or network needed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-card-'));
process.env.HEARTH_DATA_DIR = path.join(tmp, 'data');
process.env.HEARTH_ENGINE_PORT = '17500'; // its own ports, apart from the other test files that start an engine
const { updateSettings, getSettings, DIRS } = await import('../server/settings.mjs');
const engine = await import('../server/engine.mjs');

const skip = process.platform === 'win32' && 'the stand-in engine is a shell script';

const FAKE = String.raw`
const http = require('http');
const args = process.argv.slice(2);
const arg = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
if (args[0] === '--version') { console.log('version: 0.9.0 (build 12823, commit abc)'); process.exit(0); }
if (args.includes('--help')) { console.log('--kv-unified\n-dev,  --device <dev1,dev2,..>   comma-separated list of devices to use'); process.exit(0); }
if (args[0] === '--list-devices') {
  console.log('Available devices:');
  console.log('  Vulkan0: NVIDIA GeForce RTX 3060 (12288 MiB, 2048 MiB free)');
  console.log('  Vulkan1: AMD Radeon RX 7900 XTX (24560 MiB, 23000 MiB free)');
  process.exit(0);
}
http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.url === '/health') return json(200, { status: 'ok' });
  if (req.url === '/slots') return json(200, [{ id: 0, n_ctx: Number(arg('-c', 4096)), is_processing: false }]);
  return json(404, {});
}).listen(Number(arg('--port')), '127.0.0.1');
`;

const gguf = path.join(tmp, 'Standin-Q4_K_M.gguf');
const model = { id: 'standin', name: 'Standin', quant: 'Q4_K_M', path: gguf, arch: 'standin', size: 4, ctxTrain: 8192 };
let ready = false;
function setUp() {
  if (ready) return;
  ready = true;
  const dir = path.join(DIRS.engines, 'b12823-standin-vulkan');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ backend: 'vulkan' }));
  fs.writeFileSync(path.join(dir, 'standin.cjs'), FAKE);
  const bin = path.join(dir, 'llama-server');
  fs.writeFileSync(bin, `#!/bin/bash\nexec "${process.execPath}" "$(dirname "$0")/standin.cjs" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(gguf, 'GGUF');
  updateSettings({ language: 'en', autoLoad: false, parallel: 1, contextSize: 8192, vision: false, speculative: 'off', enginePath: bin });
}
async function load() {
  let st = await engine.startEngine(model);
  // Other test files start engines at the same moment, and two can pick the same free port: the one that lost tries again.
  for (let i = 0; i < 3 && st.status !== 'ready'; i++) st = await engine.startEngine(model);
  assert.equal(st.status, 'ready', st.error);
  // The line Hearth writes to the engine log: the program and what it was started with.
  const line = engine.engineLogs(50).map((l) => l.text).filter((x) => / -m /.test(x)).pop();
  return { st, line };
}
after(() => engine.stopEngine());

test('the chosen card is the one the engine is started on', { skip }, async () => {
  setUp();
  updateSettings({ gpuCard: 'AMD Radeon RX 7900 XTX' });
  const { st, line } = await load();
  assert.match(line, /--device Vulkan1( |$)/, line);
  assert.deepEqual(st.cards, ['AMD Radeon RX 7900 XTX'], 'and the Monitor is told which card the model is on');
  assert.equal(st.card, 'AMD Radeon RX 7900 XTX', 'the choice it was loaded with, so the page can tell when it changed');
  assert.equal(engine.loadedWithSettings(model), true);

  // Another card chosen: the model no longer runs with what is saved, so the page offers to load it again.
  updateSettings({ gpuCard: 'NVIDIA GeForce RTX 3060' });
  assert.equal(engine.loadedWithSettings(model), false);
  assert.match((await load()).line, /--device Vulkan0( |$)/);
});

test('no card chosen: the engine decides, as before', { skip }, async () => {
  setUp();
  updateSettings({ gpuCard: '' });
  assert.equal(getSettings().gpuCard, '');
  const { st, line } = await load();
  assert.doesNotMatch(line, /--device/);
  assert.deepEqual(st.cards, ['NVIDIA GeForce RTX 3060', 'AMD Radeon RX 7900 XTX']);
});

test('a chosen card this engine does not list is not passed on, and the page is told', { skip }, async () => {
  setUp();
  updateSettings({ gpuCard: 'Intel Arc A770' });
  const { st, line } = await load();
  assert.doesNotMatch(line, /--device/);
  assert.equal(st.engineNote?.reason, 'card-unseen');
  assert.equal(st.engineNote?.card, 'Intel Arc A770');
});
