// How full the graphics card really is while a model works.
//
// A separate card that is nearly full reads long requests slower, whatever else is switched on. Measured on a Radeon
// RX 7900 XTX (23.9 GB as the card reports it, AMD's ROCm engine b12939, Qwen3.8-27B Q4), memory taken on the card
// and tokens a second for reading:
//   22.9 GB taken (96K context, 8-bit context memory)    330-370 with the model's own draft layer, 490-640 without
//   22.5 GB taken (64K context)                          730-790 with the layer
//   22.3 GB taken (96K, 4-bit context memory)            690-830 with the layer
// The memory plan cannot tell these apart in advance: its estimate was about 1 GB under the real use, and the engine
// takes part of the memory only when the first request arrives (18.3 GB after loading, 22.3 GB after one answer).
// So Hearth reads the card itself once the model has worked, keeps the reading with the loaded model, and says when
// the card is nearly full or has room for a draft helper (speed.mjs).
import { engineState, keepCard } from './engine.mjs';
import { detectHardware, liveStats } from './hardware.mjs';
import { getSettings } from './settings.mjs';
import { sameCard } from './cards.mjs';
import { sleep, GB } from './util.mjs';

// Free memory under which a card counts as nearly full: reading was slow with 1.07 GB free and fast with 1.47 GB.
export const CARD_ROOM = 1.25 * GB;
// A helper's own small context beside its weights, as the memory plan counts it.
const HELPER_CONTEXT = 0.3 * GB;
// A request this long is read in many batches: the card is read once more after the first one.
const LONG_REQUEST = 32768;

/** A reading of the card: { used, free, total, tight }. */
export const cardRoom = (used, total) => ({ used, free: total - used, total, tight: total - used < CARD_ROOM });

/** Whether to read the card now. last: the reading kept with the model ({ tokens }), tokens: the request just answered. */
export const cardDue = (last, tokens) => !last || (tokens >= LONG_REQUEST && (last.tokens || 0) < LONG_REQUEST);

/** Whether a helper of that size fits beside the working model and still leaves the card room to read fast. */
export const roomFor = (room, bytes) => Boolean(room) && room.free - bytes - HELPER_CONTEXT >= CARD_ROOM;

/**
 * The same for one helper ('own', 'dflash2', 'mtp'…), given what the engine was running when the card was read
 * (its state's `speculative`): a helper that was running is in the reading already.
 */
export function helperFits(room, ranWith, kind, bytes) {
  if (!room) return false;
  if (ranWith === kind) return !room.tight;
  return ranWith === 'ngram' || !ranWith ? roomFor(room, bytes) : false;
}

/**
 * The reading that belongs to a model with these options (model-settings.mjs: effectiveOptions): it is loaded, ready
 * and was started with the same context, context memory and pictures. loaded: engineState().loaded.
 */
export function measuredFor(loaded, model, o) {
  const r = (loaded || []).find((x) => x.model?.id === model.id && x.status === 'ready');
  if (!r?.cardNow || !r.options) return null;
  const same = r.ctx === o.ctx && r.options.kv === o.kv && Boolean(r.options.visionCpu) === Boolean(o.visionCpu) && Boolean(r.vision) === Boolean(o.vision) && Boolean(r.options.lowRam) === Boolean(o.lowRam);
  return same ? r.cardNow : null;
}

/**
 * The card the model is on, out of what the Monitor reads (hardware.mjs: liveStats): { used, total }, or null when
 * that cannot be told. With several cards it is the fullest of the model's.
 */
export function cardOf(stats, hw, chosen = '') {
  const cards = (stats?.gpus || []).filter((c) => c.memTotal >= 2 * GB && Number.isFinite(c.memUsed) && c.memUsed > 0);
  const real = (hw.gpus || []).filter((g) => g.vram >= 2 * GB);
  let own = cards.filter((c) => c.model);
  if (!own.length && chosen) own = cards.filter((c) => sameCard(c.name, chosen));
  if (!own.length && real.length === 1 && cards.length === 1 && sameCard(cards[0].name, real[0].name)) own = cards;
  if (!own.length) return null;
  const c = own.reduce((a, b) => (b.memTotal - b.memUsed < a.memTotal - a.memUsed ? b : a));
  return { used: c.memUsed, total: c.memTotal };
}

// On Windows the first sample comes a moment after it is asked for (a PowerShell that starts, and stops by itself).
async function readCard(hw, eng) {
  const on = (eng.loaded || []).filter((x) => x.status === 'ready' || x.status === 'starting');
  const chosen = getSettings().gpuCard || '';
  for (let i = 0; i < 6; i++) {
    const stats = await liveStats(hw, eng.pid, { engine: { names: on.flatMap((x) => x.cards || []), backend: on[0]?.engine?.backend || '' }, chosen });
    const use = cardOf(stats, hw, chosen);
    if (use) return use;
    await sleep(2500);
  }
  return null;
}

let reading = null; // the reading under way: whoever asks meanwhile waits for it

/**
 * Called when a request has been answered (monitor.mjs), with its size in tokens: reads the card when that is due
 * and keeps the reading with the loaded model. Costs nothing on a Mac or without a real card, and at most two
 * readings for every load of a model.
 */
export function checkCard(tokens, { state = engineState, hardware = detectHardware, read = readCard, keep = keepCard } = {}) {
  if (reading) return reading;
  const eng = state();
  if (eng.status !== 'ready' || !eng.primary || !cardDue(eng.cardNow, tokens)) return Promise.resolve();
  reading = (async () => {
    try {
      const hw = await hardware();
      if (hw.unified || !(hw.gpus || []).some((g) => g.vram >= 2 * GB)) return;
      const use = await read(hw, eng);
      if (!use || !(use.total > 0) || !(use.used >= 0)) return;
      // spills: experts of this model are on the processor, so the fit step filled the card: a smaller context would
      // only move more experts onto it. Such a model needs more room left on the card (plan.mjs: cardHeadroom).
      keep(eng.primary, { ...cardRoom(use.used, use.total), tokens, spills: Boolean(eng.plan && eng.plan.mode !== 'gpu') });
    } catch {
      // no reading: nothing is known, and nothing is said
    } finally {
      reading = null;
    }
  })();
  return reading;
}
