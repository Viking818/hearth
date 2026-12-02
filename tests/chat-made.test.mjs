// The "Chat details" panel: what counts as made in a chat, what the user added, and how connectors are counted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chatOutputs, chatUploads, connectorSummary } from '../public/js/chat-made.js';
import { codeBlocks, renderMarkdown } from '../public/js/md.js';
import { contextTokens, contextUse } from '../public/js/compact.js';

const lines = (n, first, last) => [first, ...Array.from({ length: n - 2 }, (_, i) => `<p>line ${i}</p>`), last].join('\n');
const page = `<!doctype html>\n<title> Price   list </title>\n${lines(8, '<body>', '</body>')}`;
const svg = lines(9, '<svg xmlns="http://www.w3.org/2000/svg">', '</svg>');

test('pages, drawings and tool pictures made in a chat are listed, newest first', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'make a page\n```html\n' + page + '\n```' }, // the user's own code is not "made"
    { id: 'a1', role: 'assistant', at: 10, content: `Here:\n\`\`\`html\n${page}\n\`\`\`\nand a tiny one:\n\`\`\`html\n<b>hi</b>\n\`\`\`\n\`\`\`css\nbody{}\n\`\`\``, artifact: 'art1' },
    { id: 'a2', role: 'assistant', at: 20, content: `Logo:\n\`\`\`xml\n${svg}\n\`\`\``, steps: [{ result: 'saved /uploads/tool-abc_1.png and /uploads/tool-abc_1.png' }, { result: 'see /uploads/tool-x-2.webp, not /uploads/other.png' }] },
    { id: 'a3', role: 'assistant', at: 30, content: 'Still writing:\n```html\n' + page }, // not finished: no closing fence
  ];
  const out = chatOutputs(messages);
  assert.deepEqual(out.map((o) => [o.kind, o.msgId]), [['drawing', 'a2'], ['picture', 'a2'], ['picture', 'a2'], ['page', 'a1']]);
  assert.deepEqual(out.filter((o) => o.kind === 'picture').map((o) => o.url).sort(), ['/uploads/tool-abc_1.png', '/uploads/tool-x-2.webp']);
  const made = out.at(-1);
  assert.equal(made.title, 'Price list');
  assert.equal(made.artifact, 'art1');
  // The index is the block's number in the answer, the same one the preview is opened with.
  assert.equal(codeBlocks(messages[1].content)[made.index].code, page);
  assert.equal(out[0].index, 0);
  assert.deepEqual(chatOutputs([]), []);
  assert.deepEqual(chatOutputs(undefined), []);
});

test('code blocks are numbered the same with and without drawing the answer', () => {
  const src = 'a\n```js\n1\n```\n> quote\n~~~py\n2\n~~~\n```html\nopen';
  assert.deepEqual(codeBlocks(src), renderMarkdown(src).blocks);
  assert.equal(codeBlocks(src).length, 3);
  assert.equal(codeBlocks(src)[2].closed, false);
});

test('files, pictures and videos the user added are listed, newest first', () => {
  const messages = [
    { id: 'u1', role: 'user', files: [{ name: 'letter.pdf', pages: 3, size: 1000 }, { name: 'prices.xlsx', kind: 'excel', size: 500 }] },
    { id: 'a1', role: 'assistant', content: 'ok', files: [{ name: 'not-mine.txt' }] },
    { id: 'u2', role: 'user', images: [{ url: '/uploads/a.png', name: 'a.png' }], videos: [{ name: 'clip.mp4', url: '/uploads/c.mp4' }] },
  ];
  assert.deepEqual(chatUploads(messages).map((f) => [f.kind, f.name, f.msgId]), [['video', 'clip.mp4', 'u2'], ['picture', 'a.png', 'u2'], ['table', 'prices.xlsx', 'u1'], ['file', 'letter.pdf', 'u1']]);
  assert.equal(chatUploads(messages).at(-1).pages, 3);
});

test('connectors are counted by state; the ones that need attention come first', () => {
  const sum = connectorSummary([
    { name: 'notion', status: 'ready' },
    { name: 'design:canva', status: 'signin' },
    { name: 'broken', status: 'error', error: 'no such program' },
    { name: 'slow', status: 'starting' },
    { name: 'idle', status: 'stopped' },
    { name: 'settings', status: 'error', error: 'not valid JSON' }, // a mistake in the settings text, not a connector
  ]);
  assert.deepEqual([sum.total, sum.ready, sum.signin, sum.error, sum.starting], [5, 1, 1, 1, 2]);
  assert.deepEqual(sum.list.map((c) => c.name), ['canva', 'broken', 'idle', 'slow', 'notion']);
  assert.equal(sum.list[0].full, 'design:canva');
  assert.equal(sum.list[1].error, 'no such program');
  assert.deepEqual(connectorSummary().list, []);
});

test('the tokens a chat takes come from the newest answer, and not from before a summary', () => {
  const messages = [
    { role: 'assistant', at: 5, stats: { promptTokens: 100, outputTokens: 20 } },
    { role: 'user', at: 6 },
    { role: 'assistant', at: 9, stats: { promptTokens: 900, outputTokens: 100 } },
    { role: 'assistant', at: 12, error: 'failed' },
  ];
  assert.equal(contextTokens(messages), 1000);
  assert.equal(contextUse(messages, 4000), 0.25);
  assert.equal(contextUse(messages, 500), 1);
  assert.equal(contextUse(messages, 0), 0);
  assert.equal(contextTokens(messages, { at: 10 }), 0);
  assert.equal(contextTokens([]), 0);
});
