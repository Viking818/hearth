// A model whose experts do not all fit on a separate graphics card must not fill that card to the brim. Measured on a
// Radeon RX 7900 XTX (Windows, AMD's ROCm engine b12973) with Qwen4-35B-A3B UD-Q4_K_XL at a 96K context: the engine
// took about 2.1 GB more on the card than llama.cpp's fit step counts, so with the default 1 GB left free the card
// overflowed into Windows' shared memory. The same three requests, tokens a second for reading / writing:
//   1 GB left free by the fit step     312 / 38 at 5K tokens, 318 / 16 at 25K, 319 / 6 at 50K
//   4.8 GB left free                   1102 / 34,             1683 / 34,       1401 / 33
// These tests need no model and no card: the numbers are the ones that computer reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HEARTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-headroom-'));
const { planModel, cardHeadroom, FIT_MARGIN } = await import('../server/plan.mjs');
const { fitFor } = await import('../server/catalog.mjs');
const { checkCard } = await import('../server/cardroom.mjs');
const { runningLabel } = await import('../server/hardware.mjs');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const pc = { os: 'win32', unified: false, gpuBudget: 25753026560, ram: 68304846848, gpus: [{ name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vram: 25753026560 }] };
const meta = { layers: 41, headKv: 2, keyLength: 256, valueLength: 256, fullAttentionInterval: 4 };
const TABLE = 11520258048;
const MMPROJ = 899283200;
// One size of Qwen4-35B-A3B by the bytes of its weights (the file without the lookup table).
const qwen4 = (weights) => ({ size: weights + TABLE, moe: true, mmprojSize: MMPROJ, meta, layout: { total: weights + TABLE, experts: weights - 2763501056, table: TABLE, dense: 2763501056, expertLayers: 41 } });
const opts = { ctx: 98304, vision: true, kv: 'q8_0' };
const fitTarget = (plan) => Number(plan.args[plan.args.indexOf('--fit-target') + 1]);

test('a model whose experts spill leaves the graphics card real room, not llama.cpp’s 1 GB', () => {
  const plan = planModel(pc, qwen4(24708099584), opts); // UD-Q4_K_XL: needs 28 GB, the card has 24
  assert.equal(plan.mode, 'moe-cpu');
  const room = cardHeadroom(pc.gpuBudget);
  assert.ok(room >= 2.5 * GiB && room <= 3.5 * GiB, 'about 3 GB on a 24 GB card: 2.1 GB the fit step does not count, and room to work');
  assert.equal(fitTarget(plan), Math.ceil((FIT_MARGIN + room + MMPROJ) / MiB));
  assert.ok(fitTarget(plan) > 1882 + 2048, 'the load that was measured slow asked for 1882');
  assert.match(plan.detail, /21 GB graphics memory \+ 5 GB RAM/, plan.detail); // 26.2 GB needed, 21 GB of the card for the model
});

test('a size that only just fits by the count is no longer called "fully on the graphics card"', () => {
  // UD-IQ4_XS: 22.3 GB by Hearth's count, 24.4 GB with what the engine really takes: a little goes to the processor.
  const tight = planModel(pc, qwen4(20516282656), opts);
  assert.equal(tight.mode, 'moe-cpu');
  // UD-IQ3_XXS: 19.3 GB by the count. It fits with room, and the fit step is still told to keep that room.
  const roomy = planModel(pc, qwen4(17214963808), opts);
  assert.equal(roomy.mode, 'gpu');
  assert.equal(roomy.level, 'great');
  assert.equal(fitTarget(roomy), Math.ceil((FIT_MARGIN + cardHeadroom(pc.gpuBudget) + MMPROJ) / MiB));
});

test('"leave 20%" still leaves its fifth on top of that room', () => {
  const margin = pc.gpuBudget * 0.2;
  const plan = planModel(pc, qwen4(24708099584), { ...opts, margin });
  assert.equal(fitTarget(plan), Math.ceil((margin + cardHeadroom(pc.gpuBudget) + MMPROJ) / MiB));
});

test('the room is for models with experts on a separate card: others load as before', () => {
  // A dense model has no experts to move: more room would push whole layers to the processor.
  const dense = { size: 17e9, moe: false, mmprojSize: 0 };
  assert.ok(!planModel(pc, dense, { ctx: 32768, vision: false }).args.includes('--fit-target'));
  assert.equal(planModel(pc, dense, { ctx: 32768, vision: false }).level, 'great');
  // A Mac shares one memory: nothing overflows into a slower one.
  const mac = { os: 'darwin', unified: true, gpuBudget: 38338 * MiB, ram: 48 * GiB };
  assert.ok(!planModel(mac, qwen4(17214963808), { ctx: 32768, vision: false }).args.includes('--fit-target'));
  // Least-memory mode keeps the experts in the file and only a small cache on the card.
  const low = planModel(pc, qwen4(24708099584), { ...opts, lowRam: true });
  assert.equal(fitTarget(low), Math.ceil((FIT_MARGIN + MMPROJ) / MiB));
  // A smaller card gets a smaller room (not measured there: an eighth of the card).
  assert.equal(cardHeadroom(12 * GiB), 1.5 * GiB);
  assert.equal(cardHeadroom(8 * GiB), 1 * GiB);
  assert.equal(cardHeadroom(48 * GiB), cardHeadroom(24 * GiB), 'no more than on the card it was measured on');
});

test('before a download the estimate uses the context memory the model will be loaded with, and not the lookup table', () => {
  // Get models, 96K context: Hearth loads with INT8 context memory from 64K up. The estimate counted full precision
  // and the 11.5 GB table as weights: 31.6 GB for a size that needs 28.2 GB by its real layout.
  const size = 36239364384; // UD-Q4_K_XL, both files
  const rest = size - 11520258240;
  const layout = { table: 11520258240, experts: rest * 0.9, dense: rest * 0.1, expertLayers: 48, total: size };
  const fit = fitFor(pc, size, { ctx: 98304, moe: true, mmproj: MMPROJ, layout });
  assert.ok(fit.need > 27.5e9 && fit.need < 29.2e9, `about 28.2 GB, got ${(fit.need / 1e9).toFixed(1)}`);
  assert.ok(fit.args.includes('q8_0'), 'the plan is made with INT8 context memory, as the load will be');
  assert.ok(!fitFor(pc, size, { ctx: 32768, moe: true, mmproj: MMPROJ, layout }).args.includes('q8_0'), 'a small context keeps full precision');
});

test('a reading of a nearly full card says whether lowering the context can help', async () => {
  const kept = [];
  const state = (plan) => () => ({ status: 'ready', primary: 'm1', pid: 7, cardNow: null, loaded: [], plan });
  const deps = { hardware: async () => pc, read: async () => ({ used: 24485838848, total: 25707741184 }), keep: (id, v) => kept.push(v) };
  await checkCard(50343, { ...deps, state: state({ mode: 'moe-cpu' }) });
  await checkCard(50343, { ...deps, state: state({ mode: 'gpu' }) });
  await checkCard(50343, { ...deps, state: state(null) });
  // Experts on the processor: the fit step fills the card again whatever the context, so only more room helps.
  assert.deepEqual(kept.map((k) => [k.tight, k.spills]), [[true, true], [true, false], [true, false]]);
});

test('the line under the model names the engine that is running, not the computer’s default', () => {
  const hw = { backend: 'cuda' }; // an NVIDIA card is in the computer too
  assert.equal(runningLabel({ status: 'ready', engine: { backend: 'rocm' } }, hw), 'AMD ROCm (HIP)');
  assert.equal(runningLabel({ status: 'ready', engine: { backend: '' } }, hw), 'NVIDIA CUDA', 'an engine that does not say its type');
  assert.equal(runningLabel({ status: 'stopped', engine: null }, hw), 'NVIDIA CUDA');
});
