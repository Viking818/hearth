// Tests for the model catalog: a repo whose sizes share one file (DeepSeek-V4.1-Flash's Engram tables are part 6 of
// every size) lists each size with that file counted in, and the download links it into place. Run with: npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HEARTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-test-'));
const { quantsOf, CATALOG, needsEngine } = await import('../server/catalog.mjs');
const { linkShared } = await import('../server/models.mjs');

const GB = 1e9;
const tree = [];
for (const [id, backbone] of [['IQ1_M', 120.72], ['IQ2_XXS', 138.24], ['IQ2_XS', 155.23]]) {
  for (let i = 1; i <= 5; i++) tree.push({ path: `DeepSeek-V4.1-Flash-1017-GSQ-RCO-${id}-0000${i}-of-00006.gguf`, size: i === 1 ? 0.01 * GB : ((backbone - 0.01) / 4) * GB });
}
tree.push({ path: 'DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf', size: 110.6 * GB });
tree.push({ path: 'mmproj-DeepSeek-V4.1-Flash-1017-BF16.gguf', size: 0.97 * GB });

test('sizes that share one file list it as their last part, and it is not a size of its own', () => {
  const { quants, mmproj } = quantsOf(tree);
  assert.deepEqual(quants.map((q) => q.quant), ['IQ1_M', 'IQ2_XXS', 'IQ2_XS']);
  const q = quants.find((x) => x.quant === 'IQ2_XXS');
  assert.equal(q.files.length, 5);
  assert.deepEqual(q.shared, { from: 'DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf', as: 'DeepSeek-V4.1-Flash-1017-GSQ-RCO-IQ2_XXS-00006-of-00006.gguf', size: 110.6 * GB });
  assert.ok(Math.abs(q.size / GB - 248.84) < 0.01, `download size ${q.size / GB}`);
  assert.equal(mmproj.path, 'mmproj-DeepSeek-V4.1-Flash-1017-BF16.gguf');
  assert.ok(CATALOG.some((e) => e.repo === 'ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF' && e.group === 'big'));
  assert.ok(CATALOG.every((e) => ['small', 'medium', 'big'].includes(e.group)), 'every catalog entry has a group');
  // The uncensored Qwen3.8 models sit right after the ordinary ones and are marked, so the page can say so.
  const open = CATALOG.filter((e) => e.tags.includes('uncensored'));
  assert.deepEqual(open.map((e) => e.repo), ['bartowski/orcarouter_Qwen3.8-27B-Uncensored-GGUF', 'SC117/Qwen3.8-Flash-Next-GSQ-RCO-abliterated-GGUF', 'SC117/Qwen3.8-Flash-Next-abliterated-UD-GGUF']);
  assert.ok(open.every((e) => /uncensored/i.test(e.name) && /refusals|uncensored/i.test(e.about)), 'the name and the text say what it is');
  assert.equal(new Set(CATALOG.map((e) => e.repo)).size, CATALOG.length, 'no repo twice');
});

test('the shared file is linked in place once, without a copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-link-'));
  const from = path.join(dir, 'DeepSeek-V4.1-Flash-Engram-IQ4_NL.gguf');
  const as = path.join(dir, 'DeepSeek-V4.1-Flash-1017-GSQ-RCO-IQ2_XXS-00006-of-00006.gguf');
  fs.writeFileSync(from, 'engram');
  assert.equal(linkShared(from, as), 'link');
  assert.equal(fs.readFileSync(as, 'utf8'), 'engram');
  assert.equal(fs.statSync(as).ino, fs.statSync(from).ino); // one file, two names
  assert.equal(linkShared(from, as), 'there');
});

// Qwen4-35B-A3B (unsloth/Qwen4-35B-A3B-GGUF, December 2026): every size is a folder with two files, the second one
// only the lookup table; the same table at other precisions sits in engram/ under a name that is not a model's.
const qwen4 = [
  { path: 'MTP/mtp-Qwen4-35B-A3B-Q8_0.gguf', size: 2.01 * GB },
  { path: 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf', size: 20.52 * GB },
  { path: 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf', size: 11.52 * GB },
  { path: 'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', size: 24.72 * GB },
  { path: 'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', size: 11.52 * GB },
  { path: 'UD-Q5_K_M/Qwen4-35B-A3B-UD-Q5_K_M-00001-of-00002.gguf', size: 27.02 * GB },
  { path: 'UD-Q5_K_M/Qwen4-35B-A3B-UD-Q5_K_M-00002-of-00002.gguf', size: 15.36 * GB },
  { path: 'engram/Qwen4-35B-A3B-engram-Q8_0.gguf_file', size: 21.76 * GB },
  { path: 'engram/README.md', size: 4000 },
  { path: 'imatrix_unsloth.gguf_file', size: 0.39 * GB },
  { path: 'mmproj-BF16.gguf', size: 0.9 * GB },
  { path: 'mmproj-F16.gguf', size: 0.9 * GB },
  { path: 'mmproj-F32.gguf', size: 1.79 * GB },
];

test('Qwen4 35B A3B is in the list, and each of its sizes is its two files', () => {
  const entry = CATALOG.find((e) => e.repo === 'unsloth/Qwen4-35B-A3B-GGUF');
  assert.ok(entry, 'in the Get models list');
  assert.deepEqual([entry.group, entry.tags.includes('moe'), entry.tags.includes('vision')], ['medium', true, true]);
  const { quants, mmproj, drafts } = quantsOf(qwen4);
  assert.deepEqual(quants.map((q) => q.quant), ['UD-IQ4_XS', 'UD-Q4_K_XL', 'UD-Q5_K_M'], 'the spare tables and the draft file are not sizes');
  const q4 = quants.find((q) => q.quant === 'UD-Q4_K_XL');
  assert.deepEqual(q4.files, ['UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf']);
  assert.equal(Math.round(q4.size / GB), 36);
  assert.equal(q4.shared, undefined, 'its table is its own second file');
  assert.equal(mmproj.path, 'mmproj-F16.gguf');
  assert.deepEqual(drafts.map((d) => d.path), ['MTP/mtp-Qwen4-35B-A3B-Q8_0.gguf']);
});

test('a model that needs a newer engine than the ones here says which build', () => {
  const entry = CATALOG.find((e) => e.repo === 'unsloth/Qwen4-35B-A3B-GGUF');
  assert.equal(entry.engine, 12969, 'the first llama.cpp build that reads its tokenizer type');
  assert.equal(needsEngine(entry, [{ build: 12939 }]), 12969);
  assert.equal(needsEngine(entry, [{ build: 12939 }, { build: 12966 }]), 12969);
  assert.equal(needsEngine(entry, [{ build: 12969 }]), 0);
  assert.equal(needsEngine(entry, [{ build: 12939, backend: 'rocm' }, { build: 12973, backend: 'vulkan' }]), 0, 'one of them can run it');
  assert.equal(needsEngine(entry, []), 0, 'no engine at all: the page asks for one anyway');
  assert.equal(needsEngine(entry, [{ build: 0 }]), 0, 'a build that does not say its number: not known, nothing said');
  assert.equal(needsEngine({ repo: 'x' }, [{ build: 1 }]), 0, 'other models ask for nothing');
});
