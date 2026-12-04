// A graphics card that is nearly full reads long requests slower, and the memory plan's estimate cannot tell that in
// advance: Hearth reads the card once the model has worked. These tests need no model and no card: the readings are
// the ones taken on a Radeon RX 7900 XTX with Qwen3.8-27B Q4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HEARTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-cardroom-'));
const { cardRoom, cardDue, roomFor, helperFits, measuredFor, cardOf, checkCard, CARD_ROOM } = await import('../server/cardroom.mjs');
const { OWN_DRAFT_BYTES } = await import('../server/speed.mjs');
const engine = await import('../server/engine.mjs');

const GiB = 1024 ** 3;
const TOTAL = 25707741184; // what the card reports: 23.94 GiB
const pc = { unified: false, gpus: [{ name: 'AMD Radeon RX 7900 XTX', vram: 24 * GiB }] };

test('a card with about 1 GB left counts as nearly full, one with 1.5 GB left does not', () => {
  const slow = cardRoom(24558452736, TOTAL); // 22.87 GiB taken: read 330-640 tok/s
  assert.equal(slow.tight, true);
  assert.equal(slow.free, TOTAL - 24558452736);
  assert.deepEqual([slow.used, slow.total], [24558452736, TOTAL]);
  assert.equal(cardRoom(22.47 * GiB, TOTAL).tight, false, '64K context: read 730-790 tok/s');
  assert.equal(cardRoom(22.32 * GiB, TOTAL).tight, false, '96K with 4-bit context memory: read 690-830 tok/s');
  assert.ok(CARD_ROOM > 1.07 * GiB && CARD_ROOM < 1.47 * GiB, 'between the slow reading and the fast one');
});

test('the card is read after the first answer and once more after the first long request', () => {
  assert.equal(cardDue(null, 3172), true, 'nothing read yet');
  assert.equal(cardDue({ tokens: 3172 }, 5000), false, 'a second short request: not again');
  assert.equal(cardDue({ tokens: 3172 }, 40000), true, 'the first long one');
  assert.equal(cardDue({ tokens: 40000 }, 90000), false, 'long ones after it: not again');
});

test('room for a helper: its memory and still no nearly full card', () => {
  const room = cardRoom(21.4 * GiB, TOTAL); // 2.54 GiB free
  assert.equal(roomFor(room, OWN_DRAFT_BYTES), true, 'the own layer: 0.5 GB and its small context');
  assert.equal(roomFor(room, 1143006816), false, 'the 1.1 GB drafter would leave about 1.2 GB');
  assert.equal(roomFor(cardRoom(22.32 * GiB, TOTAL), OWN_DRAFT_BYTES), false);
  assert.equal(roomFor(null, OWN_DRAFT_BYTES), false, 'nothing measured: nothing promised');
});

test('a reading taken with a helper already running counts that helper', () => {
  const roomy = cardRoom(22.32 * GiB, TOTAL); // 1.62 GiB free, the own layer running
  assert.equal(helperFits(roomy, 'own', 'own', OWN_DRAFT_BYTES), true, 'it is in the reading already, and the card is not nearly full');
  assert.equal(helperFits(roomy, 'ngram', 'own', OWN_DRAFT_BYTES), false, 'without it running, 1.62 GiB is too little to add it');
  assert.equal(helperFits(cardRoom(22.9 * GiB, TOTAL), 'own', 'own', OWN_DRAFT_BYTES), false, 'running, and the card nearly full');
  assert.equal(helperFits(cardRoom(21 * GiB, TOTAL), '', 'own', OWN_DRAFT_BYTES), true, 'no drafting at all running: room to add it');
  assert.equal(helperFits(cardRoom(21 * GiB, TOTAL), 'dflash2', 'own', OWN_DRAFT_BYTES), false, 'another helper running: not known');
  assert.equal(helperFits(null, 'ngram', 'own', OWN_DRAFT_BYTES), false);
});

test('the reading is taken from the card the model is on', () => {
  const two = { unified: false, gpus: [{ name: 'NVIDIA GeForce RTX 3060', vram: 12 * GiB }, { name: 'AMD Radeon RX 7900 XTX', vram: 24 * GiB }] };
  const nvidia = { name: 'NVIDIA GeForce RTX 3060', memUsed: 9.2 * GiB, memTotal: 12 * GiB, model: false };
  const radeon = { name: 'AMD Radeon RX 7900 XTX', memUsed: 22.9 * GiB, memTotal: TOTAL, model: true };
  assert.deepEqual(cardOf({ gpus: [nvidia, radeon] }, two), { used: 22.9 * GiB, total: TOTAL });
  // Windows before its first sample: only the NVIDIA card is listed. That is not the model's card: no reading yet.
  assert.equal(cardOf({ gpus: [nvidia] }, two), null);
  // An engine whose card names say nothing (Vulkan): the card the user chose, or the only real card there is.
  const unmarked = { ...radeon, model: false };
  assert.equal(cardOf({ gpus: [nvidia, unmarked] }, two), null, 'two cards and no sign which: not known');
  assert.deepEqual(cardOf({ gpus: [nvidia, unmarked] }, two, 'AMD Radeon RX 7900 XTX'), { used: 22.9 * GiB, total: TOTAL });
  assert.deepEqual(cardOf({ gpus: [unmarked] }, pc), { used: 22.9 * GiB, total: TOTAL });
  assert.equal(cardOf({ gpus: [{ ...unmarked, memUsed: null }] }, pc), null, 'a card without a reading');
  assert.equal(cardOf({ gpus: [] }, pc), null);
});

test('after an answer the card of the loaded model is read and kept with that model', async () => {
  const kept = [];
  let reads = 0;
  let state = { status: 'ready', primary: 'm1', pid: 7, cardNow: null, loaded: [{ status: 'ready', cards: ['ROCm0'], engine: { backend: 'rocm' } }] };
  const deps = {
    state: () => state,
    hardware: async () => pc,
    read: async () => (reads++, { used: 24558452736, total: TOTAL }),
    keep: (id, v) => (kept.push([id, v]), (state = { ...state, cardNow: v })),
  };
  await checkCard(2916 + 256, deps);
  assert.deepEqual(kept, [['m1', { used: 24558452736, free: TOTAL - 24558452736, total: TOTAL, tight: true, tokens: 3172, spills: false }]]);
  await checkCard(4000, deps);
  assert.equal(reads, 1, 'a short request after it costs no second reading');
  await checkCard(62800, deps);
  assert.equal(reads, 2);
  assert.equal(kept[1][1].tokens, 62800);
});

test('whoever asks while the card is being read waits for that one reading', async () => {
  const kept = [];
  let reads = 0;
  const deps = { state: () => ({ status: 'ready', primary: 'm1', pid: 7, cardNow: null, loaded: [] }), hardware: async () => pc, read: async () => (reads++, await new Promise((r) => setTimeout(r, 30)), { used: 22 * GiB, total: TOTAL }), keep: (id, v) => kept.push(v) };
  const first = checkCard(3000, deps);
  await checkCard(3000, deps); // the speed test asks right after the request log did
  assert.deepEqual([reads, kept.length], [1, 1], 'one reading, and it is there when the second asker goes on');
  await first;
});

test('the card is not read where that says nothing', async () => {
  let reads = 0;
  const kept = [];
  const base = { state: () => ({ status: 'ready', primary: 'm1', pid: 7, cardNow: null, loaded: [] }), hardware: async () => pc, read: async () => (reads++, { used: 5 * GiB, total: TOTAL }), keep: (id, v) => kept.push(v) };
  await checkCard(3000, { ...base, hardware: async () => ({ unified: true, gpus: [{ vram: 48 * GiB }] }) });
  await checkCard(3000, { ...base, hardware: async () => ({ unified: false, gpus: [] }) });
  await checkCard(3000, { ...base, state: () => ({ status: 'starting', primary: 'm1', cardNow: null, loaded: [] }) });
  await checkCard(3000, { ...base, state: () => ({ status: 'stopped', primary: '', cardNow: null, loaded: [] }) });
  assert.equal(reads, 0, 'a Mac, a computer without a card, a model that is not ready');
  await checkCard(3000, { ...base, read: async () => null });
  await checkCard(3000, { ...base, read: async () => ({ used: 5 * GiB, total: 0 }) });
  await checkCard(3000, { ...base, read: async () => { throw new Error('no reading'); } });
  assert.deepEqual(kept, [], 'no reading: nothing kept, and no error');
});

test('a reading belongs to the model as it is loaded now, not to other settings being tried', () => {
  const cardNow = cardRoom(22.32 * GiB, TOTAL);
  const run = { status: 'ready', model: { id: 'm1' }, ctx: 98304, vision: true, options: { kv: 'q4_0', visionCpu: true, lowRam: false }, cardNow };
  const o = { ctx: 98304, kv: 'q4_0', vision: true, visionCpu: true, lowRam: false };
  assert.equal(measuredFor([run], { id: 'm1' }, o), cardNow);
  assert.equal(measuredFor([run], { id: 'm1' }, { ...o, kv: 'q8_0' }), null, 'other context memory');
  assert.equal(measuredFor([run], { id: 'm1' }, { ...o, ctx: 65536 }), null, 'another context');
  assert.equal(measuredFor([run], { id: 'm1' }, { ...o, visionCpu: false }), null, 'pictures on the card');
  assert.equal(measuredFor([run], { id: 'm2' }, o), null, 'another model');
  assert.equal(measuredFor([{ ...run, status: 'starting' }], { id: 'm1' }, o), null, 'still loading');
  assert.equal(measuredFor([{ ...run, cardNow: null }], { id: 'm1' }, o), null, 'not read yet');
  assert.equal(measuredFor([], { id: 'm1' }, o), null);
});

test('the engine keeps the reading with the loaded model and starts every load without one', () => {
  assert.equal(engine.engineState().cardNow, null);
  assert.doesNotThrow(() => engine.keepCard('nothing-loaded', cardRoom(22 * GiB, TOTAL)));
  assert.equal(engine.engineState().cardNow, null, 'no model: nothing to keep it with');
});
