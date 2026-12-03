// Graphics cards, when a computer has more than one: which numbers belong to which card, which card the model runs
// on, and how a card the user chose is found among an engine's devices. Nothing here touches the computer: the
// reading is done in hardware.mjs, and this file makes sense of what was read (so it can be tested anywhere).
//
// A card in a list: { id, name, vendor, util, memUsed, memTotal, temp, power, powerLimit, model }.
//   util 0-100, memory in bytes, temp in °C, power in W; null where the system does not say.
//   model: the loaded model runs on this card.

const GB = 1024 ** 3;

export function vendorOf(name = '') {
  const n = String(name).toLowerCase();
  if (/nvidia|geforce|rtx|gtx|quadro|tesla/.test(n)) return 'nvidia';
  if (/amd|radeon|ati /.test(n)) return 'amd';
  if (/intel|arc /.test(n)) return 'intel';
  if (/apple/.test(n)) return 'apple';
  return 'other';
}

// A number the system gave, or null where it gave none ("[N/A]", an empty field).
const numberOr = (text) => (String(text ?? '').trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : null);
const whole = (n) => (n == null ? null : Math.round(n));

/**
 * One row of `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit
 * --format=csv,noheader,nounits` as a card, or null for an empty row. Degrees and watts are whole numbers (some
 * drivers print the temperature with hundredths).
 */
export function nvidiaRow(line) {
  const [name, ...rest] = String(line).split(',').map((x) => x.trim());
  if (!name) return null;
  const [util, used, total, temp, power, limit] = rest.map(numberOr);
  const mb = (n) => (n == null ? null : n * 1024 * 1024);
  return { name, vendor: 'nvidia', util: whole(util), memUsed: mb(used), memTotal: mb(total), temp: whole(temp), power: whole(power), powerLimit: whole(limit) };
}

// Not cards: Windows' own software driver, remote-desktop and virtual displays.
const NOT_A_CARD = /basic (render|display)|remote|virtual|parsec|meta /i;

// A card's name as a list of words, without what differs from one source to the next: the maker's name, (TM) and (R),
// and an addition in brackets ("AMD Radeon RX 7900 XTX (RADV NAVI31)").
function nameWords(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\((tm|r|c)\)/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !['nvidia', 'amd', 'ati', 'intel', 'corporation', 'inc'].includes(w));
}

/** The same card under two names? ("GeForce RTX 3060" and "NVIDIA GeForce RTX 3060": yes; "RTX 3060 Ti": another card.) */
export function sameCard(a, b) {
  const x = nameWords(a);
  const y = nameWords(b);
  return x.length > 0 && x.length === y.length && x.every((w, i) => w === y[i]);
}

/** Real graphics cards among an engine's devices: integrated chips also show up, with a slice of the computer's memory. */
export const realCards = (devs) => (devs || []).filter((d) => d.total >= 2 * GB && !/integrated|uhd|iris|radeon\(tm\) graphics|780m|760m|680m|890m|880m/i.test(d.name));

/**
 * The graphics memory a model may count on (not on a Mac, where the engine's own figure is used):
 * that of the card the user chose, else of every real card the engine in use lists, else of every real card found
 * when Hearth started (`all`).
 *   gpus     the cards found at start: { name, vram }
 *   devices  what the engine in use lists: { name, total }
 */
export function cardBudget({ gpus = [], all = 0, devices = [], chosen = '' } = {}) {
  const cards = realCards(devices);
  const dev = findDevice(cards, chosen);
  if (dev) return { gpuBudget: dev.total, budgetSource: 'engine' };
  // The engine in use does not list the chosen card (AMD's engine, an NVIDIA card): the size read at start.
  const own = chosen ? gpus.find((g) => sameCard(g.name, chosen) && g.vram >= 2 * GB) : null;
  if (own) return { gpuBudget: own.vram, budgetSource: 'estimate' };
  if (cards.length) return { gpuBudget: cards.reduce((s, d) => s + d.total, 0), budgetSource: 'engine' };
  return { gpuBudget: all, budgetSource: 'estimate' };
}

/** The engine's device for a card the user chose (devices: what `llama-server --list-devices` printed), or null. */
export function findDevice(devices, card) {
  if (!card) return null;
  return (devices || []).find((d) => sameCard(d.name, card)) || null;
}

/** The engine types that can run a card, the usual one for its maker first. */
export const backendsForCard = (card) => ({ nvidia: ['cuda', 'vulkan'], amd: ['vulkan', 'rocm'], intel: ['vulkan'] })[vendorOf(card)] || ['vulkan'];

/**
 * The engine type for a chosen card: the one in use if it can run that card, else the usual one for its maker.
 * "Processor only" stays: the user asked for no card at all.
 */
export function backendForCard(card, current) {
  if (!card || current === 'cpu') return current;
  const fits = backendsForCard(card);
  return fits.includes(current) ? current : fits[0];
}

// "luid_0x00000000_0x0000D3B1" in a counter's name, and the same number as the registry keeps it (one 64-bit figure).
const luidOf = (name) => {
  const m = /luid_0x([0-9a-f]+)_0x([0-9a-f]+)/i.exec(String(name));
  return m ? `${m[1].toLowerCase().padStart(8, '0')}_${m[2].toLowerCase().padStart(8, '0')}` : '';
};
function luidOfNumber(text) {
  try {
    const n = BigInt.asUintN(64, BigInt(String(text).trim()));
    return `${(n >> 32n).toString(16).padStart(8, '0')}_${(n & 0xffffffffn).toString(16).padStart(8, '0')}`;
  } catch {
    return '';
  }
}

/**
 * One line of the Windows sampler (hardware.mjs), made sense of:
 *   adapters  every graphics adapter Windows counts: { luid, name, total, util, memUsed }
 *   procs     graphics memory per program: { pid, luid, memUsed }
 *   ws        RAM of the engine programs: { pid: bytes }
 * Null when the line is not a sample.
 */
export function parseWinSample(line) {
  let j = null;
  try {
    j = JSON.parse(line);
  } catch {}
  if (!j || typeof j !== 'object' || Array.isArray(j) || (!j.mem && !j.busy)) return null;
  const names = new Map();
  for (const [key, text] of Object.entries(j.names || {})) {
    const [name, total] = String(text).split('|');
    const luid = luidOfNumber(key);
    if (luid && name) names.set(luid, { name: name.trim(), total: Number(total) || 0 });
  }
  const adapters = new Map();
  const at = (luid) => {
    if (!adapters.has(luid)) adapters.set(luid, { luid, name: names.get(luid)?.name || '', total: names.get(luid)?.total || 0, util: null, memUsed: null });
    return adapters.get(luid);
  };
  for (const [key, bytes] of Object.entries(j.mem || {})) {
    const luid = luidOf(key);
    if (luid) at(luid).memUsed = Number(bytes) || 0;
  }
  // Like Task Manager: a card's load is that of its busiest engine (models run on "Compute", games on "3D").
  for (const [key, pct] of Object.entries(j.busy || {})) {
    const luid = luidOf(key);
    if (luid) at(luid).util = Math.min(100, Math.max(at(luid).util ?? 0, Math.round(Number(pct) || 0)));
  }
  const procs = [];
  for (const [key, bytes] of Object.entries(j.proc || {})) {
    const pid = Number(/^pid_(\d+)_/.exec(key)?.[1]);
    const luid = luidOf(key);
    if (pid && luid) procs.push({ pid, luid, memUsed: Number(bytes) || 0 });
  }
  const ws = {};
  for (const [pid, bytes] of Object.entries(j.ws || {})) if (Number(pid) && Number(bytes)) ws[Number(pid)] = Number(bytes);
  return { adapters: [...adapters.values()], procs, ws };
}

/** Cards as the Monitor takes them: every field there, and an id that stays the same from one reading to the next
 * (two cards of one name: "…#2"). */
export function cardList(cards) {
  const seen = new Map();
  return cards.map((c) => {
    const base = nameWords(c.name).join('-') || 'card';
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    const { luid, ...card } = c;
    return { util: null, memUsed: null, memTotal: null, temp: null, power: null, powerLimit: null, model: false, ...card, id: n > 1 ? `${base}#${n}` : base };
  });
}

/**
 * The cards of a Windows computer with their numbers now.
 *   sample  parseWinSample()'s answer, or null before the first one
 *   gpus    the cards Hearth found at start (hardware.mjs), for a card's memory size
 *   nvidia  nvidia-smi's rows: they know temperature and power, so an NVIDIA card is taken from there
 *   budget  the graphics memory the engine may use, for the one card of a computer whose cards' names are not known
 */
export function winCards(sample, { gpus = [], nvidia = [], budget = 0 } = {}) {
  const out = nvidia.map((c) => ({ ...c, vendor: 'nvidia' }));
  if (!sample) return cardList(out);
  // One card for everything Windows counts, as Hearth showed it before it told cards apart: the busiest engine and
  // all the memory in use.
  const together = () => {
    const g = gpus.find((x) => x.vram >= 2 * GB) || gpus[0];
    const utils = sample.adapters.map((a) => a.util).filter((u) => u != null);
    return { name: g?.name || '', vendor: g?.vendor || 'other', util: utils.length ? Math.max(...utils) : null, memUsed: sample.adapters.reduce((s, a) => s + (a.memUsed || 0), 0), memTotal: budget || g?.vram || null };
  };
  const unnamed = sample.adapters.filter((a) => !a.name);
  if (unnamed.length === sample.adapters.length) {
    // The registry gave no names at all.
    if (!out.length && sample.adapters.length) out.push(together());
    return cardList(out);
  }
  const small = []; // the processor's own graphics chip: shown only when the computer has no real card
  for (const a of sample.adapters) {
    if (!a.name || NOT_A_CARD.test(a.name)) continue;
    const smi = out.find((c) => !c.luid && sameCard(c.name, a.name));
    if (smi) {
      smi.luid = a.luid;
      continue;
    }
    const total = a.total || gpus.find((g) => sameCard(g.name, a.name))?.vram || 0;
    (total >= 2 * GB ? out : small).push({ name: a.name, vendor: vendorOf(a.name), util: a.util, memUsed: a.memUsed, memTotal: total || null, luid: a.luid });
  }
  // A real card Hearth found at start that Windows gave no name here. When it is the only one, the unnamed numbers
  // are its own. (Not when an NVIDIA card's entry is missing too: its numbers would be counted in.)
  const missing = gpus.filter((g) => g.vram >= 2 * GB && !out.some((c) => sameCard(c.name, g.name)));
  if (missing.length === 1 && unnamed.length && out.every((c) => c.luid)) {
    const utils = unnamed.map((a) => a.util).filter((u) => u != null);
    out.push({ name: missing[0].name, vendor: missing[0].vendor || vendorOf(missing[0].name), util: utils.length ? Math.max(...utils) : null, memUsed: unnamed.reduce((s, a) => s + (a.memUsed || 0), 0), memTotal: missing[0].vram });
  } else if (missing.length && !out.length) out.push(together());
  return cardList(out.length ? out : small);
}

/**
 * Marks the cards the loaded model runs on. names: the cards the engine uses, as it calls them; backend: its type,
 * for when the names say nothing (an NVIDIA engine runs on the NVIDIA card, AMD ROCm on the AMD one). No model
 * loaded: backend '' and no names, and nothing is marked.
 */
export function markModel(cards, { names = [], backend = '' } = {}) {
  const byName = cards.map((c) => names.some((n) => sameCard(n, c.name)));
  const vendor = { cuda: 'nvidia', rocm: 'amd', metal: 'apple' }[backend] || '';
  return cards.map((c, i) => ({ ...c, model: byName.some(Boolean) ? byName[i] : Boolean(vendor) && c.vendor === vendor }));
}

/** The card the Monitor shows first: the model's, else the one the user chose, else the largest. */
export function mainCard(cards, chosen = '') {
  if (!cards.length) return null;
  const largest = (list) => list.reduce((a, b) => ((b.memTotal || 0) > (a.memTotal || 0) ? b : a));
  const model = cards.filter((c) => c.model);
  if (model.length) return largest(model);
  return cards.find((c) => chosen && sameCard(c.name, chosen)) || largest(cards);
}

/** Windows: what the engine program holds, in RAM and on the graphics cards together. Null when not known. */
export function engineMemory(sample, pid) {
  if (!sample || !pid) return null;
  const ram = sample.ws[pid];
  const onCards = sample.procs.filter((p) => p.pid === pid).reduce((s, p) => s + p.memUsed, 0);
  return ram == null && !onCards ? null : (ram || 0) + onCards;
}
