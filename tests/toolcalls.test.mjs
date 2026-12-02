// What went wrong in one real chat (November 2026), where a model was asked for a game and went off the rails:
//   - it wrote one tool call for an hour and a half (192,563 tokens, until the model's memory was full), because an
//     answer in the chat had no length limit;
//   - the broken call was then sent back to the engine word for word, and the engine refused the whole request;
//   - it called use_skill with the short name "start", which three plugins have, and got another plugin's
//     instructions, which then stayed switched on in the chat;
//   - it kept looking for a tool to write a file, because nothing told it how pages are handed over here.
// No model or network needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HEARTH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-test-'));
const { updateSettings } = await import('../server/settings.mjs');
const ext = await import('../server/extensions.mjs');
const { inspect, install } = await import('../server/ext-install.mjs');
const { callTool } = await import('../server/tools.mjs');
const { addChatContext } = await import('../server/api.mjs');
const { callArgs, safeArguments, MAX_ANSWER_TOKENS, skillToKeep } = await import('../public/js/calls.js');
updateSettings({ language: 'en', toolsOn: true });

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-ext-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

async function plugin(name, skills) {
  const files = { '.claude-plugin/plugin.json': JSON.stringify({ name, description: `${name} helpers`, version: '1.0.0' }) };
  for (const [dir, [skillName, body]] of Object.entries(skills)) files[`skills/${dir}/SKILL.md`] = `---\nname: ${skillName}\ndescription: Use for ${name} work.\n---\n${body}`;
  const found = await inspect({ folder: tree(files) });
  await install(found.token);
}

test('a tool call the model wrote badly goes back to the engine as valid JSON', () => {
  assert.deepEqual(callArgs('{"name":"start"}'), { args: { name: 'start' }, ok: true });
  assert.deepEqual(callArgs(''), { args: {}, ok: true });
  assert.deepEqual(callArgs(undefined), { args: {}, ok: true });
  // cut off in the middle, as when the token limit runs out
  assert.deepEqual(callArgs('{"path":"game/index.html","content":"<!DOCTYPE html>\\n<html'), { args: {}, ok: false });
  // JSON, but not an object: the engine's template reads the arguments as an object
  assert.deepEqual(callArgs('[1,2]'), { args: {}, ok: false });
  assert.deepEqual(callArgs('"text"'), { args: {}, ok: false });
  assert.deepEqual(callArgs('null'), { args: {}, ok: false });

  assert.equal(safeArguments('{"name":"start"}'), '{"name":"start"}');
  assert.equal(safeArguments(''), '{}');
  for (const bad of ['{"content":"<html', '[1,2]', 'null', 'not json at all']) {
    assert.equal(safeArguments(bad), '{}', bad);
    assert.doesNotThrow(() => JSON.parse(safeArguments(bad)));
  }
});

test('one part of an answer has a length limit, generous enough for a whole page', () => {
  // The longest whole answer in that chat was a game of 15,868 tokens; the runaway one was 192,563.
  assert.ok(MAX_ANSWER_TOKENS >= 20000 && MAX_ANSWER_TOKENS <= 50000, String(MAX_ANSWER_TOKENS));
});

test('a short skill name that several plugins share is not guessed', async () => {
  await plugin('Bio Research', { start: ['start', 'You are helping a biological researcher.'], qc: ['single-cell-qc', 'Check the cells.'] });
  await plugin('Productivity', { start: ['start', 'Set up the task list.'] });
  const ids = ext.listSkills().map((s) => s.id).sort();
  assert.deepEqual(ids, ['bio-research:qc', 'bio-research:start', 'productivity:start']);

  await assert.rejects(() => callTool('use_skill', { name: 'start' }), (err) => {
    assert.match(err.message, /Several skills are named “start”/);
    assert.match(err.message, /bio-research:start/);
    assert.match(err.message, /productivity:start/);
    return true;
  });
  await assert.rejects(() => callTool('read_skill_file', { skill: 'start', path: 'x.md' }), /Several skills are named “start”/);
  // The full name always works, and so does a short name only one skill has.
  assert.match(await callTool('use_skill', { name: 'productivity:start' }), /Set up the task list/);
  assert.match(await callTool('use_skill', { name: 'bio-research:start' }), /biological researcher/);
  assert.match(await callTool('use_skill', { name: 'single-cell-qc' }), /Check the cells/, 'by the name in its header');
  assert.match(await callTool('use_skill', { name: 'qc' }), /Check the cells/, 'by its folder name');
  // One of the two switched off: the short name means the other.
  ext.setSkillEnabled('bio-research:start', false);
  assert.match(await callTool('use_skill', { name: 'start' }), /Set up the task list/);
  ext.setSkillEnabled('bio-research:start', true);
});

test('the chat keeps on only the skill the model really loaded', () => {
  const slash = [
    { kind: 'skill', id: 'bio-research:start', name: 'start' },
    { kind: 'skill', id: 'productivity:start', name: 'start' },
    { kind: 'skill', id: 'modern-web-guidance:modern-web-guidance', name: 'modern-web-guidance' },
    { kind: 'command', id: 'start', name: 'start' },
  ];
  assert.equal(skillToKeep(slash, 'modern-web-guidance'), 'modern-web-guidance:modern-web-guidance');
  assert.equal(skillToKeep(slash, 'productivity:start'), 'productivity:start');
  assert.equal(skillToKeep(slash, ' /productivity:start '), 'productivity:start');
  assert.equal(skillToKeep(slash, 'start'), '', 'two skills share the name: neither is kept');
  assert.equal(skillToKeep(slash, 'nope'), '');
  assert.equal(skillToKeep(slash, undefined), '');
});

test('the model is told how a page reaches the user, so it does not hunt for a file tool', () => {
  const withTools = { messages: [{ role: 'user', content: 'Make a snake game.' }], tools: [] };
  addChatContext(withTools, { tools: true, memory: false });
  assert.match(withTools.messages[0].content, /one code block/);
  assert.match(withTools.messages[0].content, /no tool that writes files/i);
  const plain = { messages: [{ role: 'user', content: 'Make a snake game.' }] };
  addChatContext(plain, { memory: false });
  assert.match(plain.messages[0].content, /one code block/);
  // A conversation by voice is read aloud: no talk of code there.
  const voice = { messages: [{ role: 'user', content: 'Hi' }] };
  addChatContext(voice, { voice: true, memory: false });
  assert.doesNotMatch(voice.messages[0].content, /one code block/);
});

test('a page in the preview gets storage that works, put in before its own scripts', async () => {
  const { sandboxDoc } = await import('../public/js/sandbox.js');
  const vm = await import('node:vm');
  const game = '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n<title>Snake</title>\n</head>\n<body><header>Hi</header><canvas></canvas>\n<script>let best = +localStorage.getItem("best") || 0;</script>\n</body>\n</html>';
  const out = sandboxDoc(game);
  assert.ok(out.startsWith('<!DOCTYPE html>'), 'the doctype stays first');
  assert.ok(out.indexOf('<script>(function(){') > out.indexOf('<head>') && out.indexOf('<script>(function(){') < out.indexOf('<meta'), 'right after <head>');
  assert.equal(out.replace(/<script>\(function\(\)\{[\s\S]*?\}\)\(\)<\/script>/, ''), game, 'the page itself is not changed');
  // No <head>: after <html>, or after the doctype, or in front; <header> is not <head>.
  assert.match(sandboxDoc('<html><body><header></header><script>1</script></body></html>'), /^<html><script>\(function/);
  assert.match(sandboxDoc('<!doctype html><canvas></canvas><script>1</script>'), /^<!doctype html><script>\(function/);
  assert.match(sandboxDoc('<canvas onclick="go()"></canvas>'), /^<script>\(function/);
  // Nothing runs in it: left as it is.
  assert.equal(sandboxDoc('<html><body><h1>Price list</h1></body></html>'), '<html><body><h1>Price list</h1></body></html>');
  assert.equal(sandboxDoc(''), '');

  // The stand-in itself, in a window where storage throws as it does in a sandboxed frame.
  const shim = /<script>([\s\S]*?)<\/script>/.exec(out)[1];
  const refuse = () => {
    throw new Error('SecurityError');
  };
  const win = {};
  Object.defineProperty(win, 'localStorage', { get: refuse, configurable: true });
  Object.defineProperty(win, 'sessionStorage', { get: refuse, configurable: true });
  const doc = {};
  Object.defineProperty(doc, 'cookie', { get: refuse, set: refuse, configurable: true });
  vm.runInNewContext(shim, { window: win, document: doc });
  assert.equal(win.localStorage.getItem('best'), null);
  win.localStorage.setItem('best', 12);
  assert.equal(win.localStorage.getItem('best'), '12');
  assert.equal(win.localStorage.length, 1);
  assert.equal(win.localStorage.key(0), 'best');
  win.localStorage.removeItem('best');
  assert.equal(win.localStorage.length, 0);
  win.sessionStorage.setItem('a', 'b');
  assert.equal(win.localStorage.getItem('a'), null, 'the two are separate');
  assert.equal(doc.cookie, '');
  // Where storage works (the saved file opened on its own), it is left alone.
  const real = { getItem: () => 'kept', length: 0 };
  const ok = { localStorage: real, sessionStorage: real };
  vm.runInNewContext(shim, { window: ok, document: { cookie: 'x=1' } });
  assert.equal(ok.localStorage, real);
});
