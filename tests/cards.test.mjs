// Graphics cards: a computer may have several (found on a PC with an RTX 3060 and an RX 7900 XTX, where the Monitor
// showed only the NVIDIA card while the model ran on the Radeon). Each card gets its own numbers, the card the model
// runs on is marked, and the user can choose the card. The Windows sample below is what the sampler's PowerShell
// prints (hardware.mjs); nothing here needs Windows, a graphics card or a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HEARTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-test-'));
const { cleanModelSettings } = await import('../server/model-settings.mjs');
const { parseWinSample, winCards, markModel, mainCard, engineMemory, findDevice, sameCard, backendForCard } = await import('../server/cards.mjs');

const GB = 1024 ** 3;
// The PC: an RTX 3060 another program fills, the processor's own small chip, and the RX 7900 XTX the model is on.
const XTX = 'luid_0x00000000_0x0000D3B1_phys_0';
const RTX = 'luid_0x00000000_0x0001A2C3_phys_0';
const CHIP = 'luid_0x00000000_0x0000E111_phys_0';
const SAMPLE = JSON.stringify({
  busy: { [`${XTX}_eng_0_engtype_3D`]: 2.1, [`${XTX}_eng_5_engtype_Compute`]: 87.4, [`${RTX}_eng_0_engtype_3D`]: 1, [`${CHIP}_eng_0_engtype_3D`]: 0 },
  mem: { [XTX]: 23622320128, [RTX]: 9795796992, [CHIP]: 104857600, luid_0x00000000_0x0000F222_phys_0: 0 },
  proc: { [`pid_4321_${XTX}`]: 22548578304, [`pid_999_${RTX}`]: 9000000000 },
  ws: { 4321: 1610612736 },
  names: { 54193: 'AMD Radeon RX 7900 XTX|25753026560', 107203: 'NVIDIA GeForce RTX 3060|12884901888', 57617: 'AMD Radeon(TM) Graphics|536870912', 61986: 'Microsoft Basic Render Driver|0' },
});
const PC = {
  gpus: [
    { name: 'NVIDIA GeForce RTX 3060', vendor: 'nvidia', vram: 12884901888 },
    { name: 'AMD Radeon(TM) Graphics', vendor: 'amd', vram: 536870912 },
    { name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vram: 25753026560 },
  ],
  gpuBudget: 25753026560,
};
const SMI = [{ name: 'NVIDIA GeForce RTX 3060', vendor: 'nvidia', util: 3, memUsed: 9795796992, memTotal: 12884901888, temp: 33, power: 13, powerLimit: 170 }];

test('a 96K context can be chosen: between 64K, which may be short, and 128K, which may not fit the card', () => {
  assert.deepEqual(cleanModelSettings({ ctx: 98304 }), { ctx: 98304 });
  assert.deepEqual(cleanModelSettings({ ctx: 100000 }), {}, 'still only the sizes on the list');
});

test('Windows: the sampler’s line gives each card its own load and memory, by name', () => {
  const s = parseWinSample(SAMPLE);
  const xtx = s.adapters.find((a) => a.name === 'AMD Radeon RX 7900 XTX');
  assert.equal(xtx.util, 87, 'the busiest of the card’s engines, as Task Manager shows it');
  assert.equal(xtx.memUsed, 23622320128);
  assert.equal(xtx.total, 25753026560);
  assert.equal(s.adapters.find((a) => a.name === 'NVIDIA GeForce RTX 3060').memUsed, 9795796992);
  assert.equal(s.adapters.length, 4);
  assert.equal(parseWinSample('none'), null);
  assert.equal(parseWinSample('37 1234567'), null, 'a line of the old sampler is not taken for a sample');
});

test('Windows: both real cards are listed once, the Radeon with its own numbers, the small chip and Windows’ own driver left out', () => {
  const cards = winCards(parseWinSample(SAMPLE), { gpus: PC.gpus, nvidia: SMI, budget: PC.gpuBudget });
  assert.deepEqual(cards.map((c) => c.name), ['NVIDIA GeForce RTX 3060', 'AMD Radeon RX 7900 XTX']);
  const [rtx, xtx] = cards;
  assert.deepEqual([rtx.temp, rtx.power, rtx.memTotal], [33, 13, 12884901888], 'the NVIDIA card keeps what nvidia-smi knows');
  assert.deepEqual([xtx.util, xtx.memUsed, xtx.memTotal, xtx.vendor], [87, 23622320128, 25753026560, 'amd']);
  assert.notEqual(rtx.id, xtx.id);
});

test('the card the model runs on is marked, and it is the one the Monitor shows first', () => {
  const list = () => winCards(parseWinSample(SAMPLE), { gpus: PC.gpus, nvidia: SMI, budget: PC.gpuBudget });
  // The engine says which cards it uses.
  let cards = markModel(list(), { names: ['AMD Radeon RX 7900 XTX'], backend: 'rocm' });
  assert.deepEqual(cards.map((c) => c.model), [false, true]);
  assert.equal(mainCard(cards).name, 'AMD Radeon RX 7900 XTX');
  // Not known by name: an AMD engine runs on the AMD card, an NVIDIA engine on the NVIDIA one.
  assert.equal(mainCard(markModel(list(), { names: [], backend: 'rocm' })).name, 'AMD Radeon RX 7900 XTX');
  assert.equal(mainCard(markModel(list(), { names: [], backend: 'cuda' })).name, 'NVIDIA GeForce RTX 3060');
  // A Vulkan engine without a chosen card uses them all.
  assert.deepEqual(markModel(list(), { names: ['AMD Radeon RX 7900 XTX', 'NVIDIA GeForce RTX 3060'], backend: 'vulkan' }).map((c) => c.model), [true, true]);
  // No model loaded: nothing is marked, and the card shown first is the one the user chose, else the largest.
  cards = markModel(list(), { names: [], backend: '' });
  assert.deepEqual(cards.map((c) => c.model), [false, false]);
  assert.equal(mainCard(cards).name, 'AMD Radeon RX 7900 XTX');
  assert.equal(mainCard(cards, 'NVIDIA GeForce RTX 3060').name, 'NVIDIA GeForce RTX 3060');
  assert.equal(mainCard([]), null);
});

test('Windows without the cards’ names (the registry did not give them): the numbers are shown as before, never nothing', () => {
  const noNames = JSON.stringify({ ...JSON.parse(SAMPLE), names: {} });
  const amdOnly = { gpus: [PC.gpus[2]], gpuBudget: PC.gpuBudget };
  const cards = winCards(parseWinSample(noNames), { gpus: amdOnly.gpus, nvidia: [], budget: amdOnly.gpuBudget });
  assert.equal(cards.length, 1);
  assert.deepEqual([cards[0].name, cards[0].util, cards[0].memTotal], ['AMD Radeon RX 7900 XTX', 87, PC.gpuBudget]);
  // With an NVIDIA card too, nvidia-smi still gives that one.
  assert.deepEqual(winCards(parseWinSample(noNames), { gpus: PC.gpus, nvidia: SMI, budget: PC.gpuBudget }).map((c) => c.name), ['NVIDIA GeForce RTX 3060']);
  // No sample yet: the NVIDIA card alone, or nothing.
  assert.deepEqual(winCards(null, { gpus: PC.gpus, nvidia: SMI, budget: PC.gpuBudget }).length, 1);
  assert.deepEqual(winCards(null, { gpus: amdOnly.gpus, nvidia: [], budget: amdOnly.gpuBudget }), []);
});

test('Windows: the engine’s memory is what it holds in RAM plus what it holds on the graphics cards', () => {
  const s = parseWinSample(SAMPLE);
  assert.equal(engineMemory(s, 4321), 1610612736 + 22548578304);
  assert.equal(engineMemory(s, 5555), null, 'another process: not known');
  assert.equal(engineMemory(null, 4321), null);
});

test('the chosen card is found among an engine’s devices, whatever the engine calls it', () => {
  const vulkan = [
    { id: 'Vulkan0', name: 'AMD Radeon RX 7900 XTX', total: 24560 * 1024 * 1024 },
    { id: 'Vulkan1', name: 'NVIDIA GeForce RTX 3060', total: 12 * GB },
  ];
  assert.equal(findDevice(vulkan, 'NVIDIA GeForce RTX 3060').id, 'Vulkan1');
  assert.equal(findDevice(vulkan, 'AMD Radeon RX 7900 XTX').id, 'Vulkan0');
  assert.equal(findDevice([{ id: 'ROCm0', name: 'AMD Radeon RX 7900 XTX (RADV NAVI31)', total: 24 * GB }], 'AMD Radeon RX 7900 XTX').id, 'ROCm0');
  assert.equal(findDevice([{ id: 'CUDA0', name: 'GeForce RTX 3060', total: 12 * GB }], 'NVIDIA GeForce RTX 3060').id, 'CUDA0');
  assert.equal(findDevice([{ id: 'ROCm0', name: 'AMD Radeon RX 7900 XTX', total: 24 * GB }], 'NVIDIA GeForce RTX 3060'), null, 'an AMD engine cannot use the NVIDIA card');
  assert.equal(findDevice(vulkan, ''), null);
  assert.ok(sameCard('AMD Radeon(TM) RX 7900 XTX', 'amd radeon rx 7900 xtx'));
  assert.ok(!sameCard('AMD Radeon RX 7900 XT', 'AMD Radeon RX 7900 XTX'), 'a longer model name is another card');
  assert.ok(!sameCard('NVIDIA GeForce RTX 3060', 'NVIDIA GeForce RTX 3060 Ti'));
});

test('the engine type that suits a chosen card: the one in use if it can run that card, else the usual one for its maker', () => {
  assert.equal(backendForCard('NVIDIA GeForce RTX 3060', 'rocm'), 'cuda', 'AMD ROCm cannot run an NVIDIA card');
  assert.equal(backendForCard('NVIDIA GeForce RTX 3060', 'vulkan'), 'vulkan');
  assert.equal(backendForCard('AMD Radeon RX 7900 XTX', 'rocm'), 'rocm');
  assert.equal(backendForCard('AMD Radeon RX 7900 XTX', 'cuda'), 'vulkan');
  assert.equal(backendForCard('Intel Arc A770', 'cuda'), 'vulkan');
  assert.equal(backendForCard('', 'rocm'), 'rocm', 'no card chosen: nothing changes');
  assert.equal(backendForCard('AMD Radeon RX 7900 XTX', 'cpu'), 'cpu', 'the processor only, when the user asked for that');
});

test('this computer’s cards with their numbers: a list, and the one the Monitor shows first', async () => {
  const { detectHardware, liveStats } = await import('../server/hardware.mjs');
  const hw = await detectHardware();
  const stats = await liveStats(hw, 0, { engine: { names: [], backend: '' } });
  assert.ok(Array.isArray(stats.gpus));
  if (process.platform === 'darwin') {
    assert.equal(stats.gpus.length, 1, 'a Mac has one graphics chip');
    assert.equal(stats.gpus[0].name, hw.gpus[0].name);
    assert.equal(stats.gpu.id, stats.gpus[0].id);
    assert.ok(stats.gpu.memTotal > 0);
  }
  for (const c of stats.gpus) assert.ok(c.id && typeof c.model === 'boolean');
  // Only the memory asked for (pictures and videos do that): no cards are read.
  assert.deepEqual((await liveStats(hw, 0, { gpu: false })).gpus, []);
});

test('Windows names every card but one: the card Hearth knows of and found no numbers for takes the unnamed ones', () => {
  const j = JSON.parse(SAMPLE);
  delete j.names[54193]; // the Radeon's entry is missing
  const cards = winCards(parseWinSample(JSON.stringify(j)), { gpus: PC.gpus, nvidia: SMI, budget: PC.gpuBudget });
  assert.deepEqual(cards.map((c) => c.name), ['NVIDIA GeForce RTX 3060', 'AMD Radeon RX 7900 XTX']);
  assert.deepEqual([cards[1].util, cards[1].memUsed, cards[1].memTotal], [87, 23622320128, 25753026560]);
  // Two cards without names: no telling which is which. One card with everything counted together, as Hearth
  // showed it before, and never the processor's small chip in the place of a real card.
  delete j.names[107203];
  const two = winCards(parseWinSample(JSON.stringify(j)), { gpus: PC.gpus, nvidia: [], budget: PC.gpuBudget });
  assert.equal(two.length, 1);
  assert.notEqual(two[0].name, 'AMD Radeon(TM) Graphics');
  assert.equal(two[0].util, 87);
});

// ---- The card the user chose for the model ----

// What a Vulkan engine lists on that PC, and what the AMD ROCm engine does (it sees AMD cards only).
const VULKAN = [
  { id: 'Vulkan0', name: 'NVIDIA GeForce RTX 3060', total: 12 * GB, free: 2 * GB },
  { id: 'Vulkan1', name: 'AMD Radeon RX 7900 XTX', total: 24 * GB, free: 23 * GB },
  { id: 'Vulkan2', name: 'AMD Radeon(TM) Graphics', total: 30 * GB, free: 30 * GB },
];
const ROCM = [{ id: 'ROCm0', name: 'AMD Radeon RX 7900 XTX', total: 24 * GB, free: 23 * GB }];

test('the memory a model may count on is that of the chosen card', async () => {
  const { cardBudget } = await import('../server/cards.mjs');
  const pc = { gpus: PC.gpus, all: 36 * GB };
  assert.deepEqual(cardBudget({ ...pc, devices: VULKAN, chosen: 'AMD Radeon RX 7900 XTX' }), { gpuBudget: 24 * GB, budgetSource: 'engine' });
  assert.deepEqual(cardBudget({ ...pc, devices: VULKAN, chosen: 'NVIDIA GeForce RTX 3060' }), { gpuBudget: 12 * GB, budgetSource: 'engine' });
  assert.deepEqual(cardBudget({ ...pc, devices: VULKAN, chosen: '' }), { gpuBudget: 36 * GB, budgetSource: 'engine' }, 'no choice: every real card the engine sees, without the small chip');
  // The engine in use does not see the chosen card (AMD's engine, the NVIDIA card): the size Hearth read at start.
  assert.deepEqual(cardBudget({ ...pc, devices: ROCM, chosen: 'NVIDIA GeForce RTX 3060' }), { gpuBudget: 12884901888, budgetSource: 'estimate' });
  assert.deepEqual(cardBudget({ ...pc, devices: [], chosen: '' }), { gpuBudget: 36 * GB, budgetSource: 'estimate' });
  // A card that is no longer in the computer is no choice.
  assert.deepEqual(cardBudget({ ...pc, devices: ROCM, chosen: 'NVIDIA GeForce GTX 1080' }), { gpuBudget: 24 * GB, budgetSource: 'engine' });
});

test('an engine that can use the chosen card is picked, the chosen engine type first', async () => {
  const { pickForCard } = await import('../server/engine.mjs');
  const order = [
    { path: 'rocm', backend: 'rocm', from: 'amd' },
    { path: 'cuda', backend: 'cuda' },
    { path: 'vk', backend: 'vulkan' },
    { path: 'cpu', backend: 'cpu' },
  ];
  const seen = { rocm: { devices: ROCM }, cuda: { devices: [{ id: 'CUDA0', name: 'NVIDIA GeForce RTX 3060', total: 12 * GB, free: 2 * GB }] }, vk: { devices: VULKAN }, cpu: { devices: [] } };
  const of = async (p) => seen[p];
  assert.equal((await pickForCard(order, 'AMD Radeon RX 7900 XTX', of)).path, 'rocm');
  assert.equal((await pickForCard(order, 'NVIDIA GeForce RTX 3060', of)).path, 'cuda', 'AMD’s engine cannot use an NVIDIA card: the next that can');
  assert.equal((await pickForCard(order.filter((e) => e.path !== 'cuda'), 'NVIDIA GeForce RTX 3060', of)).path, 'vk');
  assert.equal(await pickForCard(order.filter((e) => e.path === 'rocm'), 'NVIDIA GeForce RTX 3060', of), null, 'no engine here can use it');
  assert.equal(await pickForCard(order, '', of), null);
  assert.equal(await pickForCard(order, 'AMD Radeon RX 7900 XTX', async () => null), null, 'an engine that has not answered yet is not counted on');
});

test('another program on a card the model does not use is no warning', async () => {
  const { gpuTakenByOthers } = await import('../server/engine.mjs');
  const pc = { unified: false, gpus: PC.gpus };
  const now = async () => ({ devices: VULKAN });
  assert.ok(await gpuTakenByOthers('vk', pc, {}, now), 'no card chosen: the engine uses both, and one is nearly full');
  assert.equal(await gpuTakenByOthers('vk', pc, {}, now, 'AMD Radeon RX 7900 XTX'), null);
  assert.ok(await gpuTakenByOthers('vk', pc, {}, now, 'NVIDIA GeForce RTX 3060'));
});

// ---- What the pages show (public/js/cards-view.js) ----

test('the Monitor’s tiles show the card the user picked there, else the one the model is on', async () => {
  const { shownCard } = await import('../public/js/cards-view.js');
  const stats = { gpus: [{ id: 'rtx', model: false }, { id: 'xtx', model: true }], gpu: { id: 'xtx', model: true } };
  assert.equal(shownCard(stats, '').id, 'xtx');
  assert.equal(shownCard(stats, 'rtx').id, 'rtx');
  assert.equal(shownCard(stats, 'sold-last-week').id, 'xtx', 'a card that is gone is no pick');
  assert.equal(shownCard({ gpu: { util: 5 } }, 'rtx').util, 5, 'a Hearth that sends no list of cards: its one card');
  assert.equal(shownCard(null, ''), null);
});

test('“This computer” lists every real card, and the small chip only when there is nothing else', async () => {
  const { computerCards } = await import('../public/js/cards-view.js');
  assert.deepEqual(computerCards({ gpus: PC.gpus }).map((g) => g.name), ['NVIDIA GeForce RTX 3060', 'AMD Radeon RX 7900 XTX']);
  assert.deepEqual(computerCards({ gpus: [PC.gpus[1]] }).map((g) => g.name), ['AMD Radeon(TM) Graphics']);
  assert.deepEqual(computerCards({ unified: true, gpus: [{ name: 'Apple M3 Max', vram: 40 * GB }] }).length, 1);
  assert.deepEqual(computerCards({}), []);
});

test('a model loaded before another card was chosen is offered to load again', async () => {
  const { cardChangedSinceLoad } = await import('../public/js/cards-view.js');
  const run = (card) => ({ status: 'ready', card });
  assert.equal(cardChangedSinceLoad(run(''), { card: 'AMD Radeon RX 7900 XTX' }), true);
  assert.equal(cardChangedSinceLoad(run('AMD Radeon RX 7900 XTX'), { card: 'AMD Radeon RX 7900 XTX' }), false);
  assert.equal(cardChangedSinceLoad(run('AMD Radeon RX 7900 XTX'), { card: '' }), true, 'back to “the engine decides”');
  assert.equal(cardChangedSinceLoad(run(undefined), { card: '' }), false);
  assert.equal(cardChangedSinceLoad({ status: 'stopped' }, { card: 'AMD Radeon RX 7900 XTX' }), false, 'nothing loaded, nothing to load again');
  assert.equal(cardChangedSinceLoad(run(''), null), false);
});

test('the context lists on the pages offer 96K, and show a saved size that is not on the list', async () => {
  const { ctxChoices } = await import('../public/js/ctx-sizes.js');
  assert.ok(ctxChoices(32768).includes(98304));
  const odd = ctxChoices(100000);
  assert.ok(odd.includes(100000), 'else the list would look empty');
  assert.deepEqual(odd, [...odd].sort((a, b) => a - b));
  assert.ok(!ctxChoices(32768, 65536).includes(98304), 'nothing above what the model can take');
  assert.ok(!ctxChoices(0).includes(0), '0 is “as in Settings”, a line of its own');
});

test('a row of nvidia-smi becomes a card: whole degrees and watts, and nothing where it says [N/A]', async () => {
  const { nvidiaRow } = await import('../server/cards.mjs');
  // As a PC's driver printed it on 2026-12-02: the temperature came with hundredths, and the page showed "35.41 °C".
  const c = nvidiaRow('NVIDIA GeForce RTX 3060, 0, 9342, 12288, 35.41, 13.94, 170.00');
  assert.deepEqual(c, { name: 'NVIDIA GeForce RTX 3060', vendor: 'nvidia', util: 0, memUsed: 9342 * 1024 * 1024, memTotal: 12288 * 1024 * 1024, temp: 35, power: 14, powerLimit: 170 });
  const old = nvidiaRow('Tesla K80, 12, 100, 11441, 40, [N/A], [N/A]');
  assert.deepEqual([old.temp, old.power, old.powerLimit], [40, null, null]);
  assert.equal(nvidiaRow(''), null);
});
