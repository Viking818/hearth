// Draft models ("drafters"): a small file that guesses the next words for one main model, which checks the guesses
// in a single pass and keeps the ones it would have written itself. The answer is the main model's; only the speed
// changes. Two kinds:
//   mtp      the main model's own "next words" layer as a separate file (see speed.mjs),
//   dflash2  DFlash 2, a block drafter: it reads a few inner layers of the main model and guesses 7 words at once.
//            (dflash: its first generation, started under another name.)
// Nothing here reads a file or the network: the scan (models.mjs) and the download (main.mjs) call in.
//
// DFlash 2 with a Qwen3.8-27B fine-tune (Q4_K_M), measured on an M3 Max 48 GB running on battery (engine b12939,
// 16K context, greedy, 300-475 tokens, no drafting -> the drafter guessing 7 ahead):
//   step-by-step explanation 18.9 tok/s -> 55.9 · rewriting a file with a rename 18.1 -> 70.7
//   an English story 20.2 -> 25.3 · a Russian story 18.7 -> 16.2 (one guess in nine was right there, and making and
//   checking wrong guesses costs time). The engine took 1.3 GB more memory with the 1.1 GB drafter.
// Tried there and no better by the count of guesses kept: fewer guesses a pass (4), only confident guesses
// (--spec-draft-p-min 0.5 / 0.75), and the drafter together with guesses from the text.
import path from 'node:path';

// Drafters Hearth can fetch by itself. `for`: the main model's architecture, width, layers and family name.
export const DRAFTERS = [
  {
    type: 'dflash2',
    repo: 'z-lab/Qwen3.8-27B-DFlash2-GGUF', // the makers' own conversion (Apache-2.0)
    file: 'Qwen3.8-27B-DFlash2-Q4_K_M.gguf',
    size: 1143006816,
    sha256: '1a25c56858e1ebe93f2718ac1d49d1151f9323325c1bbfd6209370f4db131ebd',
    for: { arch: 'qwen35', embedding: 5120, layers: 65, family: 'qwen3.8' },
  },
];

/** What kind of draft a GGUF header describes: 'mtp', 'dflash2', 'dflash', or '' for a model of its own. */
export function draftTypeOf(m) {
  if (!m) return '';
  if (m.arch === 'dflash') return m.selectorRank > 0 ? 'dflash2' : 'dflash';
  // An MTP draft has only its extra layer (a few dozen tensors); a whole model may carry the same layer inside.
  return m.nextn > 0 && m.tensors < 300 ? 'mtp' : '';
}

// "Qwen3.8 27B", "Qwen3.8-27B", "qwen3.8_27b": one spelling.
const flat = (s) => String(s || '').toLowerCase().replace(/[\s_-]+/g, '');
// The family a name starts with: "Qwen3.8 27B" -> "qwen3.8".
const familyOf = (name) => String(name || '').trim().toLowerCase().split(/[\s_-]+/)[0] || '';
const named = (model, family) => !family || flat(model.name).includes(flat(family)) || flat(model.title).includes(flat(family));

/**
 * Does this drafter file go with this main model? A block drafter reads the main model's inner layers, so the width,
 * the words (tokenizer) and the layers it reads must be there; and it was trained on one model family, so a model of
 * the same shape from another family (Qwen3.6 for a Qwen3.8 drafter) would get guesses that are rarely right.
 * Fine-tunes of the model keep its shape and its name, and do get it.
 */
export function draftSuits(d, m) {
  if (!d || !m || m.kind !== 'chat' || d.kind !== 'draft') return false;
  if (d.draftType === 'mtp') return d.arch === m.arch && d.meta?.embedding === m.meta?.embedding && d.layers - d.nextn === m.layers;
  if (d.draftType !== 'dflash2' && d.draftType !== 'dflash') return false;
  if (!d.meta?.embedding || d.meta.embedding !== m.meta?.embedding) return false;
  if (d.tokenizerPre && m.tokenizerPre && d.tokenizerPre !== m.tokenizerPre) return false;
  const top = Math.max(-1, ...(d.targetLayers || []));
  if (top < 0 || top >= m.layers) return false;
  return named(m, familyOf(d.baseModel));
}

/** The drafter Hearth can download for this model, or null (none known, or one is already here). */
export function drafterFor(model) {
  if (!model || (model.kind && model.kind !== 'chat') || (model.drafts || []).length) return null;
  return DRAFTERS.find((d) => d.for.arch === model.arch && d.for.embedding === model.meta?.embedding && d.for.layers === model.layers && named(model, d.for.family)) || null;
}

/** The download of that drafter, for downloads.mjs: one file into <models>/<owner>/<repo>/, checked by its checksum. */
export function drafterJob(model, modelsDir) {
  const d = drafterFor(model);
  if (!d) return null;
  const [owner, name] = d.repo.split('/');
  return {
    kind: 'draft',
    label: `${name.replace(/-GGUF$/i, '')}`,
    meta: { model: model.id, repo: d.repo },
    files: [{ url: `https://huggingface.co/${d.repo}/resolve/main/${encodeURIComponent(d.file)}`, dest: path.join(modelsDir, owner, name, d.file), size: d.size, sha256: d.sha256 }],
  };
}
