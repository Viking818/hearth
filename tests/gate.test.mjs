// Two long conversations sent at once to an engine with two slots (tests/pool.test.mjs has the rule itself; this is
// Hearth using it). A stand-in engine plays llama-server started with --kv-unified: it holds each answer for a moment
// and, like the real one, fails a conversation that does not fit beside the one already running. Requests go the way
// an app's do (the API), and the way a bot's do. No model or network needed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-gate-'));
process.env.HEARTH_DATA_DIR = path.join(tmp, 'data');
process.env.HEARTH_ENGINE_PORT = '17600'; // its own ports, apart from the other test files that start an engine
process.env.HEARTH_BOTS_DIR = path.join(tmp, 'Hearth Bots');
const { updateSettings, DIRS } = await import('../server/settings.mjs');
const engine = await import('../server/engine.mjs');
const { handleApi } = await import('../server/api.mjs');
const bots = await import('../server/bots.mjs');
const agent = await import('../server/agent.mjs');

const skip = process.platform === 'win32' && 'the stand-in engine is a shell script';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOLD = 250; // how long the stand-in engine takes over one answer

// The stand-in engine. A token is a word of the request. /seen says what it got.
const FAKE = String.raw`
const http = require('http');
const args = process.argv.slice(2);
const arg = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
if (args[0] === '--version') { console.log('version: 0.9.0 (build 12823, commit abc)'); process.exit(0); }
if (args.includes('--help')) { console.log('--kv-unified'); process.exit(0); }
if (args[0] === '--list-devices') { console.log('Available devices:'); process.exit(0); }
const ctx = Number(arg('-c', 4096));
const np = Number(arg('-np', 1));
const key = process.env.LLAMA_API_KEY;
const active = new Map();
let seq = 0;
let seen = { requests: 0, together: 0, refused: 0 };
http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.url === '/health') return json(200, { status: 'ok' });
  if (req.headers.authorization !== 'Bearer ' + key) return json(401, { error: { message: 'no key' } });
  if (req.url === '/slots') return json(200, Array.from({ length: np }, (_, id) => ({ id, n_ctx: ctx, is_processing: false })));
  if (req.url === '/seen') return json(200, seen);
  if (req.url === '/reset') { seen = { requests: 0, together: 0, refused: 0 }; return json(200, {}); }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const size = raw.split(/\s+/).length;
    const used = [...active.values()].reduce((a, b) => a + b, 0);
    seen.requests++;
    if (active.size && (used + size > ctx || !args.includes('--kv-unified'))) {
      seen.refused++;
      return json(500, { error: { code: 500, message: 'Context size has been exceeded.', type: 'server_error' } });
    }
    const id = ++seq;
    active.set(id, size);
    seen.together = Math.max(seen.together, active.size);
    const timings = { prompt_n: size, predicted_n: 1, predicted_per_second: 10 };
    setTimeout(() => {
      active.delete(id);
      if (!JSON.parse(raw).stream) return json(200, { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: size, completion_tokens: 1 }, timings });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], timings }) + '\n\n');
      res.end('data: [DONE]\n\n');
    }, ${HOLD});
  });
}).listen(Number(arg('--port')), '127.0.0.1');
`;

let base = '';
let hearth = null;
async function setUp() {
  if (base) return;
  const dir = path.join(DIRS.engines, 'b12823-standin-cpu');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ backend: 'cpu' }));
  fs.writeFileSync(path.join(dir, 'standin.cjs'), FAKE);
  const bin = path.join(dir, 'llama-server');
  fs.writeFileSync(bin, `#!/bin/bash\nexec "${process.execPath}" "$(dirname "$0")/standin.cjs" "$@"\n`, { mode: 0o755 });
  updateSettings({ language: 'en', autoLoad: false, parallel: 2, contextSize: 8192, vision: false, speculative: 'off', enginePath: bin });
  const gguf = path.join(tmp, 'Standin-Q4_K_M.gguf');
  fs.writeFileSync(gguf, 'GGUF');
  const model = { id: 'standin', name: 'Standin', quant: 'Q4_K_M', path: gguf, arch: 'standin', size: 4, ctxTrain: 8192 };
  let st = await engine.startEngine(model);
  // Other test files start engines at the same moment, and two can pick the same free port: the one that lost tries again.
  for (let i = 0; i < 3 && st.status !== 'ready'; i++) st = await engine.startEngine(model);
  assert.equal(st.status, 'ready', st.error);
  assert.equal(st.ctx, 8192);
  assert.equal(st.parallel, 2);
  hearth = http.createServer((req, res) => handleApi(req, res, new URL(req.url, 'http://127.0.0.1')));
  await new Promise((r) => hearth.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${hearth.address().port}`;
}
after(async () => {
  await engine.stopEngine();
  hearth?.close();
  hearth?.closeAllConnections?.();
});

// What the stand-in engine got since the last reset.
async function standin(what = 'seen') {
  const target = await engine.resolveEngine('');
  return (await fetch(`${target.url}/${what}`, { headers: target.headers() })).json();
}
const ask = (content, signal) =>
  fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content }], max_tokens: 256 }), signal });
// 5,000 of the stand-in's tokens: one fits its 8,192, two at once do not.
const LONG = 'stone '.repeat(5000);

test('two long conversations at once: the second waits for the first, and both get their answer', { skip }, async () => {
  await setUp();
  await standin('reset');
  const [a, b] = await Promise.all([ask(`${LONG} one`), ask(`${LONG} two`)]);
  assert.deepEqual([a.status, b.status], [200, 200], 'neither is failed with "Context size has been exceeded"');
  assert.equal((await a.json()).choices[0].message.content, 'ok');
  assert.deepEqual(await standin(), { requests: 2, together: 1, refused: 0 }, 'the engine got them one after the other');
});

test('two short questions at once still run side by side', { skip }, async () => {
  await setUp();
  await standin('reset');
  const [a, b] = await Promise.all([ask('Hi'), ask('Hello')]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(await standin(), { requests: 2, together: 2, refused: 0 });
});

test('an app that hangs up while its request waits leaves the line: the engine never gets that request', { skip }, async () => {
  await setUp();
  await standin('reset');
  const first = ask(`${LONG} one`);
  await sleep(40);
  const stop = new AbortController();
  const second = ask(`${LONG} two`, stop.signal);
  await sleep(40);
  stop.abort();
  await assert.rejects(second);
  assert.equal((await first).status, 200);
  await sleep(HOLD);
  assert.deepEqual(await standin(), { requests: 1, together: 1, refused: 0 });
  // And the line is free again for the next one.
  assert.equal((await ask(`${LONG} three`)).status, 200);
});

test('a bot with a long task waits for an app’s long conversation, and gives the turn back when it is done', { skip }, async () => {
  await setUp();
  await standin('reset');
  const bot = await bots.createBot({ template: 'blank' });
  const app = ask(`${LONG} one`);
  await sleep(40);
  const k = agent.startTask(bot.id, { text: `${LONG} Say ok.` });
  for (let i = 0; ; i++) {
    const now = bots.getTask(bot.id, k.id);
    if (now && ['done', 'error', 'stopped'].includes(now.status) && !agent.taskState(bot.id, k.id)) break;
    assert.ok(i < 400, 'the bot’s task did not finish');
    await sleep(25);
  }
  const done = bots.getTask(bot.id, k.id);
  assert.equal(done.status, 'done', JSON.stringify(done.messages.at(-1)));
  assert.equal(done.messages.at(-1).content, 'ok');
  assert.equal((await app).status, 200);
  assert.equal((await standin()).refused, 0);
  // The bot left the line when its answer was read: the next long conversation is not left waiting.
  const next = await Promise.race([ask(`${LONG} three`), sleep(5000).then(() => null)]);
  assert.equal(next?.status, 200);
});

test('a request that waits its turn is marked so, for the Monitor page', { skip }, async () => {
  await setUp();
  const target = await engine.resolveEngine('');
  const body = { messages: [{ role: 'user', content: LONG }], max_tokens: 256 };
  const a = {};
  const b = {};
  const leaveA = await target.enter(body, undefined, a);
  assert.equal(a.waiting, false, 'the first one runs');
  const second = target.enter(body, undefined, b);
  await sleep(10);
  assert.equal(b.waiting, true, 'the second one waits');
  leaveA();
  const leaveB = await second;
  assert.equal(b.waiting, false);
  leaveB();
});
