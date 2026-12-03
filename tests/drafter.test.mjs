// Draft models ("drafters"): a small file that guesses several next words at once for one main model, which then
// checks the guesses in a single pass. DFlash 2 for Qwen3.8-27B is the first one Hearth can fetch by itself.
// These tests need no model, graphics card or network: the files are a few hundred bytes of GGUF header.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-drafter-'));
process.env.HEARTH_DATA_DIR = path.join(tmp, 'data');
process.env.HEARTH_ENGINE_PORT = '17800'; // its own ports, apart from the other test files that start an engine
const { updateSettings, modelsDir, DIRS } = await import('../server/settings.mjs');
const { readGgufMeta } = await import('../server/gguf.mjs');
const { draftTypeOf, draftSuits, drafterFor, drafterJob, DRAFTERS } = await import('../server/drafters.mjs');
const { draftingChoice, speculativeArgs, OWN_DRAFT_BYTES, draftingFor, draftingOn, modeFor } = await import('../server/speed.mjs');
const { listLocalModels } = await import('../server/models.mjs');
const { cleanModelSettings, setModelSettings, getModelSettings, effectiveOptions } = await import('../server/model-settings.mjs');
const engine = await import('../server/engine.mjs');

// Writes a GGUF v3 header: no tensors, the given key/values (strings, whole numbers, true/false, lists of whole numbers).
function writeGguf(file, kv, tensors = 0) {
  const parts = [];
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const str = (s) => { u64(Buffer.byteLength(s)); parts.push(Buffer.from(s)); };
  parts.push(Buffer.from('GGUF'));
  u32(3); u64(tensors); u64(Object.keys(kv).length); // the count only: Hearth's scan does not read the tensor list
  for (const [k, v] of Object.entries(kv)) {
    str(k);
    if (typeof v === 'string') { u32(8); str(v); }
    else if (typeof v === 'boolean') { u32(7); parts.push(Buffer.from([v ? 1 : 0])); }
    else if (Array.isArray(v) && typeof v[0] === 'string') { u32(9); u32(8); u64(v.length); v.forEach(str); }
    else if (Array.isArray(v)) { u32(9); u32(4); u64(v.length); v.forEach(u32); }
    else { u32(4); u32(v); }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

// The headers of the real files, cut down to what Hearth reads.
const QWEN38 = {
  'general.architecture': 'qwen35',
  'general.name': 'Qwen3.8 27B',
  'general.size_label': '27B',
  'qwen35.block_count': 65,
  'qwen35.context_length': 262144,
  'qwen35.embedding_length': 5120,
  'qwen35.full_attention_interval': 4,
  'tokenizer.ggml.pre': 'qwen35',
  'tokenizer.chat_template': '{{ messages }}',
};
const DFLASH2 = {
  'general.architecture': 'dflash',
  'general.name': 'Qwen3.8-27B-DFlash2',
  'general.size_label': '1.9B',
  'general.base_model.count': 1,
  'general.base_model.0.name': 'Qwen3.8 27B',
  'general.tags': ['dflash2', 'speculative-decoding', 'draft-model'],
  'dflash.block_count': 5,
  'dflash.context_length': 262144,
  'dflash.embedding_length': 5120,
  'dflash.block_size': 8,
  'dflash.selector_rank': 256,
  'dflash.target_layers': [6, 20, 34, 48, 62],
  'tokenizer.ggml.pre': 'qwen35',
};

const mainModel = (over = {}) => ({ kind: 'chat', arch: 'qwen35', name: 'Qwen3.8-27B', title: 'Qwen3.8 27B', layers: 65, tokenizerPre: 'qwen35', meta: { embedding: 5120 }, ...over });

test('the header of a DFlash 2 drafter says what it is and which model it was made for', () => {
  const m = readGgufMeta(writeGguf(path.join(tmp, 'plain', 'd.gguf'), DFLASH2));
  assert.equal(m.arch, 'dflash');
  assert.deepEqual(m.targetLayers, [6, 20, 34, 48, 62]);
  assert.equal(m.baseModel, 'Qwen3.8 27B');
  assert.equal(m.tokenizerPre, 'qwen35');
  assert.equal(draftTypeOf(m), 'dflash2');
  // The first DFlash has no selector: llama.cpp starts it under another name.
  const { 'dflash.selector_rank': _, 'general.tags': __, ...first } = DFLASH2;
  assert.equal(draftTypeOf(readGgufMeta(writeGguf(path.join(tmp, 'plain', 'd1.gguf'), first))), 'dflash');
});

test('an ordinary model is not a draft; an MTP draft still is', () => {
  assert.equal(draftTypeOf(readGgufMeta(writeGguf(path.join(tmp, 'plain', 'm.gguf'), QWEN38))), '');
  assert.equal(draftTypeOf({ arch: 'qwen4exp', nextn: 1, tensors: 40 }), 'mtp');
  assert.equal(draftTypeOf({ arch: 'qwen35', nextn: 1, tensors: 866 }), '', 'Qwen3.8-27B carries its own MTP layer and is still a whole model');
});

test('a drafter goes with the model it was made for, fine-tunes of it included, and with no other', () => {
  const d = { kind: 'draft', draftType: 'dflash2', arch: 'dflash', layers: 5, targetLayers: [6, 20, 34, 48, 62], baseModel: 'Qwen3.8 27B', tokenizerPre: 'qwen35', meta: { embedding: 5120 } };
  assert.equal(draftSuits(d, mainModel()), true);
  assert.equal(draftSuits(d, mainModel({ name: 'qwen3.8-remix:latest', title: 'Community Qwen3.8 27B Remix' })), true, 'a fine-tune keeps the shape, so the drafter still fits');
  assert.equal(draftSuits(d, mainModel({ name: 'Qwen3.6-27B', title: 'Qwen3.6 27B' })), false, 'the same shape, another model: its guesses would rarely be right');
  assert.equal(draftSuits(d, mainModel({ meta: { embedding: 4096 } })), false, 'another width');
  assert.equal(draftSuits(d, mainModel({ layers: 48 })), false, 'it reads layer 62 of the main model');
  assert.equal(draftSuits(d, mainModel({ tokenizerPre: 'llama-bpe' })), false, 'other words');
  assert.equal(draftSuits(d, { ...mainModel(), kind: 'embedding' }), false);
});

test('Hearth knows where the drafter for Qwen3.8-27B is, and offers it only to that model', () => {
  const offer = drafterFor(mainModel());
  assert.equal(offer.repo, 'z-lab/Qwen3.8-27B-DFlash2-GGUF');
  assert.equal(offer.type, 'dflash2');
  assert.match(offer.file, /Q4_K_M\.gguf$/);
  assert.ok(offer.size > 1e9 && offer.size < 1.3e9);
  assert.match(offer.sha256, /^[0-9a-f]{64}$/);
  assert.equal(drafterFor(mainModel({ name: 'qwen3.8-remix:latest', title: 'Community Qwen3.8 27B Remix' }))?.repo, offer.repo);
  assert.equal(drafterFor(mainModel({ name: 'Qwen3.6-27B', title: 'Qwen3.6 27B' })), null);
  assert.equal(drafterFor(mainModel({ arch: 'qwen4exp', name: 'Qwen3.8-Flash-Next', title: 'Qwen3.8 Flash Next', layers: 48, meta: { embedding: 4096 } })), null);
  assert.equal(drafterFor({ ...mainModel(), drafts: [{ type: 'dflash2' }] }), null, 'nothing to offer once it is here');
  for (const d of DRAFTERS) assert.match(d.repo, /^[\w.-]+\/[\w.-]+$/);
});

test('the download goes into Hearth’s models folder and is checked against the published checksum', () => {
  const job = drafterJob(mainModel({ id: 'abc12345' }), path.join(tmp, 'models'));
  assert.equal(job.kind, 'draft');
  assert.deepEqual(job.meta, { model: 'abc12345', repo: 'z-lab/Qwen3.8-27B-DFlash2-GGUF' });
  assert.equal(job.files.length, 1);
  const f = job.files[0];
  assert.equal(f.url, 'https://huggingface.co/z-lab/Qwen3.8-27B-DFlash2-GGUF/resolve/main/Qwen3.8-27B-DFlash2-Q4_K_M.gguf');
  assert.equal(f.dest, path.join(tmp, 'models', 'z-lab', 'Qwen3.8-27B-DFlash2-GGUF', 'Qwen3.8-27B-DFlash2-Q4_K_M.gguf'));
  assert.equal(f.sha256, drafterFor(mainModel()).sha256);
  assert.equal(f.size, drafterFor(mainModel()).size);
  assert.equal(drafterJob(mainModel({ name: 'Other', title: 'Other' }), tmp), null);
});

test('the scan pairs a downloaded drafter with its model and does not list it as a model to chat with', () => {
  updateSettings({ language: 'en', scanOllama: false, scanLmStudio: false, scanHfCache: false });
  const main = writeGguf(path.join(modelsDir(), 'unsloth', 'Qwen3.8-27B-GGUF', 'Qwen3.8-27B-UD-Q4_K_XL.gguf'), QWEN38);
  const other = writeGguf(path.join(modelsDir(), 'someone', 'Other-GGUF', 'Other-Q4_K_M.gguf'), { ...QWEN38, 'general.name': 'Other 12B', 'qwen35.embedding_length': 4096 });
  let list = listLocalModels(true);
  assert.deepEqual(list.find((m) => m.path === main).drafts, []);
  const file = writeGguf(path.join(modelsDir(), 'z-lab', 'Qwen3.8-27B-DFlash2-GGUF', 'Qwen3.8-27B-DFlash2-Q4_K_M.gguf'), DFLASH2);
  list = listLocalModels(true);
  const m = list.find((x) => x.path === main);
  assert.equal(m.drafts.length, 1);
  assert.equal(m.drafts[0].type, 'dflash2');
  assert.equal(m.drafts[0].path, file);
  assert.equal(list.find((x) => x.path === file).kind, 'draft');
  assert.deepEqual(list.find((x) => x.path === other).drafts, []);
  // What the engine and the page get: the draft, and nothing more to offer.
  const hw = { unified: true, gpuBudget: 40 * 1024 ** 3, ram: 48 * 1024 ** 3 };
  assert.equal(effectiveOptions(m, hw).draft.type, 'dflash2');
  assert.equal(drafterFor(m), null);
});

test('"automatic" uses a drafter when it fits beside the model, and guesses from the text when it does not', () => {
  const d = { type: 'dflash2', path: '/x/d.gguf', size: 1.1e9 };
  assert.equal(draftingChoice('auto', d, true), 'dflash2');
  assert.equal(draftingChoice('auto', d, false), 'ngram', 'a drafter that pushes the model off the card costs more than it gives');
  assert.equal(draftingChoice('draft', d, false), 'dflash2', 'asked for by name: used anyway');
  assert.equal(draftingChoice('draft', null, false), 'ngram');
  assert.equal(draftingChoice('ngram', d, true), 'ngram');
  assert.equal(draftingChoice('off', d, true), 'off');
  assert.equal(draftingChoice('auto', { type: 'mtp', path: '/x/mtp.gguf', size: 2e9 }, true), 'mtp');
  assert.equal(draftingChoice('auto', { path: '/x/mtp.gguf', size: 2e9 }, true), 'mtp', 'a draft with no type is an MTP draft, as before');
});

test('the choice "MTP draft" saved by an earlier version now means "the draft model"', () => {
  assert.deepEqual(cleanModelSettings({ drafting: 'draft' }), { drafting: 'draft' });
  assert.deepEqual(cleanModelSettings({ drafting: 'mtp' }), { drafting: 'draft' });
  setModelSettings('oldmodel1', { drafting: 'mtp' });
  assert.equal(getModelSettings('oldmodel1').drafting, 'draft');
});

const skip = process.platform === 'win32' && 'the stand-in engine is a shell script';

// A stand-in for llama-server: says which kinds of drafting it knows, and serves /health like the real one.
const standIn = (specTypes) => String.raw`
const http = require('http');
const args = process.argv.slice(2);
const arg = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
if (args[0] === '--version') { console.log('version: 0.9.0 (build 12939, commit abc)'); process.exit(0); }
if (args.includes('--help')) { console.log('--spec-draft-model, -md, --model-draft FNAME\n--spec-draft-n-max N\n--spec-draft-p-min P\n--spec-type ${specTypes}'); process.exit(0); }
if (args[0] === '--list-devices') { console.log('Available devices:'); process.exit(0); }
http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.url === '/health') return json(200, { status: 'ok' });
  if (req.url === '/slots') return json(200, [{ id: 0, n_ctx: Number(arg('-c', 4096)), is_processing: false }]);
  return json(404, {});
}).listen(Number(arg('--port')), '127.0.0.1');
`;
function installStandIn(name, specTypes) {
  const dir = path.join(DIRS.engines, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ backend: 'cpu' }));
  fs.writeFileSync(path.join(dir, 'standin.cjs'), standIn(specTypes));
  const bin = path.join(dir, 'llama-server');
  fs.writeFileSync(bin, `#!/bin/bash\nexec "${process.execPath}" "$(dirname "$0")/standin.cjs" "$@"\n`, { mode: 0o755 });
  return bin;
}
const NEW = 'none,draft-simple,draft-mtp,draft-dflash,draft-dflash2,ngram-simple,ngram-mod';
const OLD = 'none,draft-simple,draft-mtp,draft-dflash,ngram-simple,ngram-mod';

test('the engine is told to use the drafter, and an engine too old for it falls back to guesses from the text', { skip }, async () => {
  const d = { type: 'dflash2', path: '/models/z-lab/d.gguf', size: 1143006816 };
  const fresh = await speculativeArgs({}, { path: installStandIn('b12939-new', NEW) }, 'auto', d, true);
  assert.equal(fresh.mode, 'dflash2');
  assert.equal(fresh.draftBytes, d.size);
  const at = (flag) => fresh.args[fresh.args.indexOf(flag) + 1];
  assert.equal(at('--spec-draft-model'), d.path);
  assert.match(at('--spec-type'), /(^|,)draft-dflash2(,|$)/);
  assert.equal(at('--spec-draft-n-max'), '7', 'the drafter guesses a block of 8: the first is the word being checked');

  const old = await speculativeArgs({}, { path: installStandIn('b12199-old', OLD) }, 'auto', d, true);
  assert.deepEqual(old, { args: ['--spec-type', 'ngram-simple'], mode: 'ngram', draftBytes: 0 });

  // A first-generation DFlash file goes under its own name, which the older engine knows too.
  const first = await speculativeArgs({}, { path: installStandIn('b12199-old', OLD) }, 'auto', { ...d, type: 'dflash' }, true);
  assert.equal(first.mode, 'dflash');
  assert.match(first.args[first.args.indexOf('--spec-type') + 1], /(^|,)draft-dflash(,|$)/);

  // MTP drafts work as before.
  const mtp = await speculativeArgs({}, { path: installStandIn('b12939-new', NEW) }, 'auto', { type: 'mtp', path: '/m/mtp.gguf', size: 2e9 }, true);
  assert.deepEqual(mtp, { args: ['--spec-draft-model', '/m/mtp.gguf', '--spec-type', 'draft-mtp', '--spec-draft-n-max', '3'], mode: 'mtp', draftBytes: 2e9 });
});

after(() => engine.stopEngine());

test('a model with a drafter is started with it, and a drafter that arrives later asks for a reload', { skip }, async () => {
  const bin = installStandIn('b12939-new', NEW);
  const gguf = path.join(tmp, 'Standin-Q4_K_M.gguf');
  fs.writeFileSync(gguf, 'GGUF');
  const draft = path.join(tmp, 'Standin-DFlash2-Q4_K_M.gguf');
  fs.writeFileSync(draft, 'GGUF');
  updateSettings({ language: 'en', autoLoad: false, parallel: 1, contextSize: 8192, vision: false, speculative: 'auto', enginePath: bin, gpuCard: '' });
  const model = { id: 'standin-draft', name: 'Standin', quant: 'Q4_K_M', path: gguf, arch: 'standin', size: 4, ctxTrain: 8192, drafts: [] };
  setModelSettings(model.id, { drafting: 'draft' }); // asked for by name, so the test does not depend on this computer's memory
  const load = async (m) => {
    let st = await engine.startEngine(m);
    for (let i = 0; i < 3 && st.status !== 'ready'; i++) st = await engine.startEngine(m);
    assert.equal(st.status, 'ready', st.error);
    return { st, line: engine.engineLogs(50).map((l) => l.text).filter((x) => / -m /.test(x)).pop() };
  };
  const before = await load(model);
  assert.equal(before.st.speculative, 'ngram');
  assert.equal(engine.loadedWithSettings(model), true);

  const withDraft = { ...model, drafts: [{ id: 'd1', type: 'dflash2', path: draft, size: 4, name: path.basename(draft) }] };
  assert.equal(engine.loadedWithSettings(withDraft), false, 'the drafter was downloaded after the model was loaded');
  const { st, line } = await load(withDraft);
  assert.equal(st.speculative, 'dflash2');
  assert.ok(line.includes(`--spec-draft-model ${draft}`), line);
  assert.match(line, /--spec-type \S*draft-dflash2/);
  assert.equal(engine.loadedWithSettings(withDraft), true);
});

// ---- The model's own draft layer: some models (Qwen3.8-27B) carry their "next words" layer inside the main file ----

const OWN = { ...QWEN38, 'qwen35.nextn_predict_layers': 1 };

test('the scan says which models carry their own draft layer', () => {
  updateSettings({ language: 'en', scanOllama: false, scanLmStudio: false, scanHfCache: false });
  const withLayer = writeGguf(path.join(modelsDir(), 'unsloth', 'Qwen3.8-27B-GGUF', 'Qwen3.8-27B-Own-Q4_K_M.gguf'), OWN, 866);
  const without = writeGguf(path.join(modelsDir(), 'someone', 'Plain-GGUF', 'Plain-Q4_K_M.gguf'), { ...QWEN38, 'general.name': 'Plain 27B' }, 851);
  const list = listLocalModels(true);
  const m = list.find((x) => x.path === withLayer);
  assert.equal(m.kind, 'chat', 'a whole model, not a draft file');
  assert.equal(m.ownDraft, true);
  assert.equal(list.find((x) => x.path === without).ownDraft, false);
  const hw = { unified: true, gpuBudget: 40 * 1024 ** 3, ram: 48 * 1024 ** 3 };
  assert.equal(effectiveOptions(m, hw).ownDraft, true);
  assert.equal(effectiveOptions(list.find((x) => x.path === without), hw).ownDraft, false);
});

test('"automatic" uses the model’s own draft layer when it fits, and a downloaded drafter before it', () => {
  const d = { type: 'dflash2', path: '/x/d.gguf', size: 1.1e9 };
  assert.equal(draftingChoice('auto', null, false, { fits: true }), 'own');
  assert.equal(draftingChoice('auto', null, false, { fits: false }), 'ngram', 'no room beside the model: guesses from the text');
  assert.equal(draftingChoice('auto', null, false, null), 'ngram', 'a model without the layer');
  assert.equal(draftingChoice('auto', d, true, { fits: true }), 'dflash2', 'the drafter was downloaded on purpose');
  assert.equal(draftingChoice('auto', d, false, { fits: true }), 'own', 'the drafter does not fit, the smaller layer does');
  assert.equal(draftingChoice('own', d, true, { fits: false }), 'own', 'asked for by name: used anyway');
  assert.equal(draftingChoice('own', d, true, null), 'ngram', 'this model has no such layer');
  assert.equal(draftingChoice('draft', null, false, { fits: true }), 'own', 'the draft file is gone: the layer is the nearest thing');
  assert.equal(draftingChoice('ngram', null, false, { fits: true }), 'ngram');
  assert.equal(draftingChoice('off', null, false, { fits: true }), 'off');
});

test('"Its own draft layer" is a choice that can be saved', () => {
  assert.deepEqual(cleanModelSettings({ drafting: 'own' }), { drafting: 'own' });
});

test('the engine is told to use the model’s own layer: no draft file, four words ahead', { skip }, async () => {
  const fresh = await speculativeArgs({}, { path: installStandIn('b12939-new', NEW) }, 'auto', null, false, { fits: true });
  assert.deepEqual(fresh, { args: ['--spec-type', 'draft-mtp', '--spec-draft-n-max', '4'], mode: 'own', draftBytes: OWN_DRAFT_BYTES });
  assert.ok(OWN_DRAFT_BYTES >= 0.4 * 1024 ** 3 && OWN_DRAFT_BYTES <= 1024 ** 3, 'measured: about 0.4 GB more memory');
  // An engine that does not know MTP drafting at all: guesses from the text.
  const none = await speculativeArgs({}, { path: installStandIn('b10000-ancient', 'none,draft-simple,ngram-simple') }, 'auto', null, false, { fits: true });
  assert.deepEqual(none, { args: ['--spec-type', 'ngram-simple'], mode: 'ngram', draftBytes: 0 });
  // No room for it: nothing changes from before.
  const tight = await speculativeArgs({}, { path: installStandIn('b12939-new', NEW) }, 'auto', null, false, { fits: false });
  assert.deepEqual(tight, { args: ['--spec-type', 'ngram-simple'], mode: 'ngram', draftBytes: 0 });
});

test('a model that carries its own draft layer is started with it', { skip }, async () => {
  const bin = installStandIn('b12939-new', NEW);
  const gguf = path.join(tmp, 'Standin-Own-Q4_K_M.gguf');
  fs.writeFileSync(gguf, 'GGUF');
  updateSettings({ language: 'en', autoLoad: false, parallel: 1, contextSize: 8192, vision: false, speculative: 'auto', enginePath: bin, gpuCard: '' });
  const model = { id: 'standin-own', name: 'Standin Own', quant: 'Q4_K_M', path: gguf, arch: 'standin', size: 4, ctxTrain: 8192, drafts: [], ownDraft: true };
  setModelSettings(model.id, { drafting: 'own' }); // asked for by name, so the test does not depend on this computer's memory
  let st = await engine.startEngine(model);
  for (let i = 0; i < 3 && st.status !== 'ready'; i++) st = await engine.startEngine(model);
  assert.equal(st.status, 'ready', st.error);
  assert.equal(st.speculative, 'own');
  const line = engine.engineLogs(50).map((l) => l.text).filter((x) => / -m /.test(x)).pop();
  assert.match(line, /--spec-type draft-mtp --spec-draft-n-max 4/);
  assert.ok(!line.includes('--spec-draft-model'), line);
  // The same model without the layer gets guesses from the text, whatever was saved.
  const plain = { ...model, id: 'standin-plain', ownDraft: false };
  setModelSettings(plain.id, { drafting: 'own' });
  st = await engine.startEngine(plain);
  for (let i = 0; i < 3 && st.status !== 'ready'; i++) st = await engine.startEngine(plain);
  assert.equal(st.status, 'ready', st.error);
  assert.equal(st.speculative, 'ngram');
});

// ---- A helper must never overfill the graphics card, and is not switched on by itself where reading suffers ----
// On a PC (Radeon RX 7900 XTX, AMD's ROCm engine, 96K context) the own layer wrote 1.6 times faster and read the
// prompt 3 times slower; and a draft model chosen by name, counted as fitting in 24 GB, did not fit next to the
// 2.5 GB other programs held on that card: an agent's answer came at 5 tokens a second.

const GiB = 1024 ** 3;
const DRAFT = { type: 'dflash2', path: '/x/d.gguf', size: 1143006816 };
const fitsAll = () => true;
const fitsNone = () => false;

test('"automatic" switches a helper on by itself only where that was measured to help', () => {
  const o = { drafting: 'auto', draft: DRAFT, ownDraft: true };
  assert.equal(draftingFor(o, fitsAll).choice, 'dflash2', 'an Apple computer, as before');
  const pc = draftingFor(o, fitsAll, { helpersInAuto: false });
  assert.deepEqual([pc.choice, pc.skipped, pc.bytes], ['ngram', 'reading', 0]);
  assert.equal(draftingFor({ ...o, draft: null }, fitsAll, { helpersInAuto: false }).skipped, 'reading', 'the own layer alone too');
  assert.equal(draftingFor({ drafting: 'auto', draft: null, ownDraft: false }, fitsAll, { helpersInAuto: false }).skipped, '', 'nothing to skip');
  // Chosen by name it is still used there: good for chatting.
  assert.equal(draftingFor({ ...o, drafting: 'own' }, fitsAll, { helpersInAuto: false }).choice, 'own');
  assert.equal(draftingFor({ ...o, drafting: 'draft' }, fitsAll, { helpersInAuto: false }).choice, 'dflash2');
  // No room on a Mac: skipped for lack of room, as before.
  const tight = draftingFor(o, fitsNone);
  assert.deepEqual([tight.choice, tight.skipped], ['ngram', 'room']);
});

test('a helper chosen by name is not used when other programs hold the card and it no longer fits', () => {
  for (const drafting of ['draft', 'own']) {
    const o = { drafting, draft: DRAFT, ownDraft: true };
    const full = draftingFor(o, fitsNone, { helpersInAuto: false, othersHold: 2.5 * GiB });
    assert.deepEqual([full.choice, full.skipped, full.bytes], ['ngram', 'others', 0], drafting);
    assert.notEqual(draftingFor(o, fitsAll, { helpersInAuto: false, othersHold: 2.5 * GiB }).choice, 'ngram', 'it fits beside them: used');
    assert.notEqual(draftingFor(o, fitsNone, { helpersInAuto: false }).choice, 'ngram', 'nothing measured on the card: the user’s choice stands, as before');
  }
  assert.equal(draftingFor({ drafting: 'off', draft: DRAFT, ownDraft: true }, fitsNone, { othersHold: GiB }).skipped, '');
});

test('the engine is started with what was decided', () => {
  assert.deepEqual(['off', 'ngram', 'own', 'dflash2', 'dflash', 'mtp'].map(modeFor), ['off', 'ngram', 'own', 'draft', 'draft', 'draft']);
});

// Qwen3.8-27B at Q4, as the memory plan sees it.
const BIG = { size: 16.45 * GiB, layers: 65, moe: false, mmprojSize: 0.86 * GiB, meta: { layers: 65, headKv: 4, heads: 24, keyLength: 256, valueLength: 256, fullAttentionInterval: 4, embedding: 5120 } };

test('with the real memory plan: a 24 GB card with 2.5 GB held by other programs has no room for a helper at 96K', () => {
  const pc = { unified: false, gpuBudget: 24 * GiB, ram: 64 * GiB, gpus: [{ name: 'AMD Radeon RX 7900 XTX', vram: 24 * GiB }] };
  const base = { ctx: 98304, vision: true, kv: 'q8_0', visionCpu: true };
  const byName = { drafting: 'draft', draft: DRAFT, ownDraft: true };
  assert.equal(draftingOn(pc, BIG, base, byName, 0).choice, 'dflash2', 'an empty card: it fits');
  const held = draftingOn(pc, BIG, base, byName, 2.5 * GiB);
  assert.deepEqual([held.choice, held.skipped], ['ngram', 'others']);
  assert.deepEqual([draftingOn(pc, BIG, base, { ...byName, drafting: 'own' }, 2.5 * GiB).choice], ['ngram']);
  const auto = draftingOn(pc, BIG, base, { ...byName, drafting: 'auto' }, 0);
  assert.deepEqual([auto.choice, auto.skipped], ['ngram', 'reading']);
  // A small context leaves room even with the other programs.
  assert.equal(draftingOn(pc, BIG, { ...base, ctx: 16384, kv: 'f16' }, { ...byName, drafting: 'own' }, 2.5 * GiB).choice, 'own');
  // An Apple computer: automatic uses the helper, as before.
  const mac = { unified: true, gpuBudget: 40 * GiB, ram: 48 * GiB };
  assert.equal(draftingOn(mac, BIG, { ...base, ctx: 16384, kv: 'f16' }, { drafting: 'auto', draft: null, ownDraft: true }, 0).choice, 'own');
});

test('what other programs hold on the card is measured even when it is little', async () => {
  await engine.stopEngine(); // a model of Hearth's own on the card would make the reading meaningless (it then says nothing)
  const pc = { unified: false, gpus: [{ name: 'AMD Radeon RX 7900 XTX', vram: 24 * GiB }] };
  const list = (free) => async () => ({ devices: [{ id: 'ROCm0', name: 'AMD Radeon RX 7900 XTX', total: 24 * GiB, free: free * GiB }] });
  const use = await engine.cardUse('llama-server', pc, {}, list(21.5));
  assert.equal(use.used, 2.5 * GiB);
  assert.equal(await engine.gpuTakenByOthers('llama-server', pc, {}, list(21.5)), null, 'too little for a warning, as before');
  assert.equal(await engine.cardUse('llama-server', { unified: true, gpus: [{ vram: 48 * GiB }] }, {}, list(1)), null, 'not on a Mac');
  assert.equal(await engine.cardUse('llama-server', pc, {}, async () => null), null, 'no answer: nothing known');
});
