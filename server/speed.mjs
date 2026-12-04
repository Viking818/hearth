// Guess-and-check decoding ("speculative decoding"): cheap guesses for the next words, checked by the model in one
// pass. The answer is exactly the same; only the speed changes.
//
// Hearth uses n-gram guesses: when the answer repeats text that is already in the conversation (editing code or a
// document, quoting, filling a template), the next words are taken from there. No extra model, no extra memory.
// Measured on an M3 Max 48 GB with Qwen3.8 27B (dense), greedy, 700 tokens:
//   rewrite a 70-line file with one change   17.2 tok/s → ngram-simple 93.6 (5.4×), ngram-mod 73.1
//   a new story (English / Russian)           18.5 / 19.0 → ngram-simple 18.3 / 18.5 (no guesses fit: about the same)
// and with Qwen3.8-Flash-Next Q2_0 (mixture of experts, big model mode):
//   rewrite a 70-line file                    32.0 tok/s → 55.2 (1.7×); new text 34.0 / 34.9 → 34.4 / 34.6
// MTP drafts (a model's own "next words" layer as a small extra file) help when there is room for them. On the same
// Mac with Flash Next, warm cache, the 2.8 GB draft pushed more experts to the processor and made new text slower:
//   no drafting 32-35 tok/s · MTP (3 ahead) edit 36, story 25, Russian 29 · MTP + text guesses 30 / 28 / 30
// So "automatic" uses a draft only when the model and the draft both fit on the GPU, and text guesses otherwise.
// The other kind of draft, a block drafter (DFlash 2), is a small model of its own: see drafters.mjs.
//
// Some models carry that MTP layer inside the main file (Qwen3.8-27B: nextn_predict_layers = 1). The engine can draft
// with it and no extra file: nothing to download, about 0.4 GB more memory. Measured on the same Mac on power with
// a Qwen3.8-27B fine-tune (Q4_K_M, engine b12939, 16K context, greedy; the same with engines b12099 and b12428),
// English story / Russian story / step-by-step explanation / rewriting a file with a rename, tok/s:
//   no drafting          16.7 / 16.7 / 16.9 / 17.3
//   own layer, 3 ahead   23.7 / 20.7 / 32.4 / 35.7      4 ahead   24.0 / 21.0 / 35.3 / 42.9
//   own layer, 6 ahead   22.2 / 19.9 / 41.4 / 53.0      (2 and 1 ahead are slower than 3)
//   DFlash 2 drafter     25.3 / 16.9 / 56.9 / 70.7
// So the own layer helps every kind of text, new Russian text included, and "automatic" uses it (4 ahead) when it
// fits; a downloaded drafter, which is faster on predictable text only, goes first because it was fetched on purpose.
// The engine does not load the own layer and a block drafter together.
//
// On a PC it first looked otherwise (Radeon RX 7900 XTX 24 GB, AMD's ROCm engine b12939, Qwen3.8-27B Q4 at 96K
// context): with the own layer the model read 210-370 tok/s instead of 700-800. The layer was not the cause. The card
// was nearly full (22.9 of 23.9 GB taken), and a card that full reads slowly with any kind of drafting. With room
// left (22.5 GB or less taken: a 64K context, or 96K with 4-bit context memory) the own layer read 690-830 and wrote
// 50-88 tok/s, against 33-40 with guesses from the text. The memory plan cannot tell 22.5 GB from 22.9 GB in
// advance, so on a separate card "automatic" still switches no helper on by itself: it is the user's choice, and
// Hearth reads the card once the model has worked (cardroom.mjs) and says when it is nearly full or has room for a
// helper.
// And a helper must fit in what other programs leave free on the card: a DFlash 2 drafter, counted as fitting in
// 24 GB, sat beside 2.5 GB of other programs, and at a 73K-token conversation the model wrote 5 tok/s.
import { run } from './util.mjs';
import { planModel } from './plan.mjs';

const helpCache = new Map();
export async function engineHelp(bin) {
  if (!helpCache.has(bin)) helpCache.set(bin, await run(bin, ['--help'], { timeout: 15000, withStderr: true }));
  return helpCache.get(bin);
}

// What a draft file is started as, by its kind (drafters.mjs).
const DRAFT_KINDS = {
  mtp: { spec: 'draft-mtp', ahead: '3' },
  // A DFlash drafter guesses a block of 8 positions; the first is the word being checked, so 7 are new.
  dflash2: { spec: 'draft-dflash2', ahead: '7' },
  dflash: { spec: 'draft-dflash', ahead: '7' },
};
// The model's own layer: no file. What it adds in memory is its own small context (measured: 0.4 GB).
const OWN = { spec: 'draft-mtp', ahead: '4' };
export const OWN_DRAFT_BYTES = 0.5 * 1024 ** 3;
const kindOf = (draft) => (draft && DRAFT_KINDS[draft.type] ? draft.type : 'mtp'); // no type: an MTP draft, as before

// What "automatic" picks: the model's draft file when it fits on the GPU with the model, else the model's own draft
// layer when that fits, else guesses from the text. `own`: null for a model without the layer, else { fits }.
// Returns 'off', 'ngram', 'own', or the kind of the draft file used ('mtp', 'dflash2', 'dflash').
export function draftingChoice(mode, draft, draftFits, own = null) {
  if (mode === 'off') return 'off';
  if (mode === 'ngram') return 'ngram';
  if (mode === 'own') return own ? 'own' : 'ngram';
  if (mode === 'draft' || mode === 'mtp') return draft ? kindOf(draft) : own ? 'own' : 'ngram';
  if (draft && draftFits) return kindOf(draft);
  return own?.fits ? 'own' : 'ngram';
}

/** The GPU memory the chosen drafting needs beside the model. */
export const draftingBytes = (choice, draft) => (choice === 'own' ? OWN_DRAFT_BYTES : DRAFT_KINDS[choice] && draft ? draft.size : 0);

const isHelper = (choice) => choice === 'own' || Boolean(DRAFT_KINDS[choice]);

/**
 * The choice for one model with its options (model-settings.mjs: effectiveOptions). `fits(bytes)` says whether the
 * model still runs wholly on the GPU with that much more beside it, other programs' share of the card counted.
 *   helpersInAuto  "automatic" may switch a helper (a draft file, the own layer) on by itself (Apple computers: the
 *                  plan knows the memory there; on a separate card it does not know it well enough)
 *   othersHold     graphics memory other programs hold on the card, as measured when a model was last loaded
 * Returns { choice, bytes, skipped }: skipped says why a helper that is there is not used:
 *   'card'     a separate graphics card: automatic leaves it to the user, who chooses it by name
 *   'room'     automatic found no room for it beside the model
 *   'others'   chosen by name, but with what other programs hold on the card the model would no longer fit
 */
export function draftingFor(o, fits, { helpersInAuto = true, othersHold = 0 } = {}) {
  const byName = o.drafting === 'draft' || o.drafting === 'mtp' || o.drafting === 'own';
  const auto = !byName && o.drafting !== 'ngram' && o.drafting !== 'off';
  const hasHelper = Boolean(o.draft || o.ownDraft);
  const out = (choice, skipped = '') => ({ choice, bytes: draftingBytes(choice, o.draft), skipped });
  if (auto && !helpersInAuto) return out('ngram', hasHelper ? 'card' : '');
  const draftFits = Boolean(o.draft) && fits(o.draft.size);
  const own = o.ownDraft ? { fits: fits(OWN_DRAFT_BYTES) } : null;
  const choice = draftingChoice(o.drafting, o.draft, draftFits, own);
  if (auto) return out(choice, choice === 'ngram' && hasHelper ? 'room' : '');
  // Chosen by name: used even where Hearth's own estimate is tight, but never on top of what other programs hold.
  if (isHelper(choice) && othersHold > 0 && !fits(draftingBytes(choice, o.draft))) return out('ngram', 'others');
  return out(choice);
}

/** The same with the real memory plan. base: what planModel takes (ctx, vision, kv, visionCpu, margin, lowRam, othersNeed). */
export function draftingOn(hw, model, base, o, othersHold = 0) {
  const fits = (bytes) => planModel(hw, model, { ...base, othersNeed: (base.othersNeed || 0) + othersHold, draftBytes: bytes }).mode === 'gpu';
  return draftingFor(o, fits, { helpersInAuto: Boolean(hw.unified), othersHold });
}

/** The drafting setting that starts the engine with exactly that choice (speculativeArgs). */
export const modeFor = (choice) => (choice === 'off' || choice === 'ngram' || choice === 'own' ? choice : 'draft');

// mode: auto | draft | own | ngram | off. Returns { args, mode, draftBytes } (draftBytes: GPU memory the draft needs).
export async function speculativeArgs(model, engine, mode = 'auto', draft = null, draftFits = false, own = null) {
  const none = { args: [], mode: '', draftBytes: 0 };
  if (!engine?.path) return none;
  const want = draftingChoice(mode, draft, draftFits, own);
  if (want === 'off') return none;
  const help = await engineHelp(engine.path);
  const ngram = /ngram-simple/.test(help);
  // The engine lists the kinds it knows after --spec-type, separated by commas: an older one falls back to guesses.
  const knows = (spec) => new RegExp(`[ ,]${spec}(,|\\s|$)`, 'm').test(help);
  if (want === 'own' && knows(OWN.spec)) return { args: ['--spec-type', OWN.spec, '--spec-draft-n-max', OWN.ahead], mode: 'own', draftBytes: OWN_DRAFT_BYTES };
  const kind = DRAFT_KINDS[want];
  if (kind && knows(kind.spec) && /--spec-draft-model/.test(help)) {
    return { args: ['--spec-draft-model', draft.path, '--spec-type', kind.spec, '--spec-draft-n-max', kind.ahead], mode: want, draftBytes: draft.size };
  }
  return ngram ? { args: ['--spec-type', 'ngram-simple'], mode: 'ngram', draftBytes: 0 } : none;
}
