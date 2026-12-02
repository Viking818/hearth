// The gate in front of an engine whose slots share one context memory (server/pool.mjs).
// Found on a PC on 2026-12-02: an app sent two long conversations at once, together they needed more than the shared
// memory, and the engine failed both ("Context size has been exceeded"). Hearth now holds the second one back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGate, tokensNeeded } from '../server/pool.mjs';

const tick = () => new Promise((r) => setImmediate(r));

/** Enters the gate and notes when it got in. */
function entering(gate, opts) {
  const e = { in: false, leave: null, error: null };
  e.done = gate.enter(opts).then(
    (leave) => {
      e.in = true;
      e.leave = leave;
    },
    (err) => {
      e.error = err;
    }
  );
  return e;
}

test('two answers that fit the shared memory together run at once', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 2, need: 20000 });
  const b = entering(gate, { pool: 65536, slots: 2, need: 30000 });
  await tick();
  assert.equal(a.in, true);
  assert.equal(b.in, true);
});

test('a second long conversation waits until the first has finished', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 2, need: 44000 });
  const b = entering(gate, { pool: 65536, slots: 2, need: 30000 });
  await tick();
  assert.equal(a.in, true);
  assert.equal(b.in, false, '44K + 30K do not fit 64K: the second waits');
  assert.deepEqual(gate.state(), { running: 1, waiting: 1 });
  a.leave();
  await tick();
  assert.equal(b.in, true, 'the first is done: the second runs');
  assert.deepEqual(gate.state(), { running: 1, waiting: 0 });
});

test('a conversation larger than the whole memory still runs, alone', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 8192, slots: 2, need: 20000 });
  await tick();
  assert.equal(a.in, true, 'the engine itself says when one conversation is too long');
  const b = entering(gate, { pool: 8192, slots: 2, need: 100 });
  await tick();
  assert.equal(b.in, false);
  a.leave();
  await tick();
  assert.equal(b.in, true);
});

test('never more answers at once than the engine has slots', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 2, need: 100 });
  const b = entering(gate, { pool: 65536, slots: 2, need: 100 });
  const c = entering(gate, { pool: 65536, slots: 2, need: 100 });
  await tick();
  assert.deepEqual([a.in, b.in, c.in], [true, true, false]);
  b.leave();
  await tick();
  assert.equal(c.in, true);
});

test('requests go in the order they came: a small one does not overtake a waiting long one', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 2, need: 40000 });
  const big = entering(gate, { pool: 65536, slots: 2, need: 40000 });
  const small = entering(gate, { pool: 65536, slots: 2, need: 1000 });
  await tick();
  assert.deepEqual([a.in, big.in, small.in], [true, false, false]);
  a.leave();
  await tick();
  assert.deepEqual([big.in, small.in], [true, true], 'then both fit together');
});

test('a request cancelled while it waits leaves the line', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 2, need: 60000 });
  const stop = new AbortController();
  const b = entering(gate, { pool: 65536, slots: 2, need: 60000, signal: stop.signal });
  const c = entering(gate, { pool: 65536, slots: 2, need: 60000 });
  await tick();
  stop.abort();
  await b.done;
  assert.ok(b.error, 'the cancelled request is told so');
  assert.equal(b.in, false);
  assert.deepEqual(gate.state(), { running: 1, waiting: 1 });
  a.leave();
  await tick();
  assert.equal(c.in, true, 'the one behind it gets its turn');
});

test('a request cancelled before it comes is not let in', async () => {
  const gate = createGate();
  const stop = new AbortController();
  stop.abort();
  const a = entering(gate, { pool: 65536, slots: 2, need: 10, signal: stop.signal });
  await a.done;
  assert.ok(a.error);
  assert.deepEqual(gate.state(), { running: 0, waiting: 0 });
});

test('leaving twice counts once', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 2, need: 100 });
  const b = entering(gate, { pool: 65536, slots: 2, need: 100 });
  await tick();
  a.leave();
  a.leave();
  assert.deepEqual(gate.state(), { running: 1, waiting: 0 });
  b.leave();
  assert.deepEqual(gate.state(), { running: 0, waiting: 0 });
});

test('with one slot, or no shared memory to guard, nothing waits here', async () => {
  const gate = createGate();
  const a = entering(gate, { pool: 65536, slots: 1, need: 60000 });
  const b = entering(gate, { pool: 65536, slots: 1, need: 60000 });
  const c = entering(gate, { pool: 0, slots: 2, need: 60000 });
  await tick();
  assert.deepEqual([a.in, b.in, c.in], [true, true, true], 'the engine lines them up itself');
});

test('the room a request needs: its text, its tools, and space for the answer', () => {
  const words = 'river stone market window garden letter winter morning bridge copper '.repeat(3000); // 210,000 letters
  const long = tokensNeeded({ messages: [{ role: 'user', content: words }], max_tokens: 500 });
  assert.ok(long >= 210000 / 4 + 500, 'never less than real English text takes (about 4-5 letters a token)');
  assert.ok(long <= 210000 / 2.5 + 500, 'and not wildly more');
  const short = tokensNeeded({ messages: [{ role: 'user', content: 'Hi' }] });
  assert.ok(short >= 1024 && short <= 8300, 'a short question still keeps room for an answer');
  const tools = [{ type: 'function', function: { name: 'search', description: 'search the web for a page '.repeat(1200), parameters: { type: 'object' } } }];
  assert.ok(tokensNeeded({ messages: [{ role: 'user', content: 'Hi' }], tools }) > short + 5000, 'tool descriptions take room too');
});

test('Russian text counts for more tokens than English of the same length', () => {
  const en = tokensNeeded({ messages: [{ role: 'user', content: 'stone '.repeat(5000) }], max_tokens: 256 });
  const ru = tokensNeeded({ messages: [{ role: 'user', content: 'камни '.repeat(5000) }], max_tokens: 256 });
  assert.ok(ru > en * 1.5);
});

test('a long text without spaces (Chinese, Japanese) is still text, not a file', () => {
  const zh = tokensNeeded({ messages: [{ role: 'user', content: '石头河流市场窗户'.repeat(2500) }], max_tokens: 256 });
  assert.ok(zh > 10000, `20,000 Chinese characters are well over 10,000 tokens, got ${zh}`);
});

test('a picture counts as a picture, not as its million letters', () => {
  const data = `data:image/png;base64,${'A'.repeat(1_400_000)}`;
  const openai = tokensNeeded({ messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: data } }] }], max_tokens: 256 });
  assert.ok(openai < 6000, `a picture is a few thousand tokens at most, got ${openai}`);
  assert.ok(openai > 500);
  const anthropic = tokensNeeded({ system: 'Be brief.', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1_400_000) } }] }], max_tokens: 256 });
  assert.ok(anthropic < 6000 && anthropic > 500);
});

test('the answer keeps a sensible room whatever the request says', () => {
  const base = { messages: [{ role: 'user', content: 'Hi' }] };
  assert.ok(tokensNeeded({ ...base, max_tokens: 1_000_000 }) <= 8300, 'a huge limit does not block everything else');
  assert.ok(tokensNeeded({ ...base, max_tokens: 1 }) >= 256);
  assert.equal(tokensNeeded({ ...base, max_completion_tokens: 3000 }), tokensNeeded({ ...base, max_tokens: 3000 }));
  assert.ok(Number.isFinite(tokensNeeded({})) && tokensNeeded(null) > 0);
});

test('with a small shared memory, short questions still run side by side', async () => {
  const short = { messages: [{ role: 'user', content: 'Hi' }] }; // names no limit for its answer
  assert.ok(tokensNeeded(short, 8192) <= 2100, 'the room kept for an answer is never more than a quarter of the memory');
  assert.equal(tokensNeeded(short, 65536), tokensNeeded(short), 'a large memory keeps the usual room');
  const gate = createGate();
  const a = entering(gate, { pool: 8192, slots: 2, need: tokensNeeded(short, 8192) });
  const b = entering(gate, { pool: 8192, slots: 2, need: tokensNeeded(short, 8192) });
  await tick();
  assert.deepEqual([a.in, b.in], [true, true]);
});

test('figures and punctuation count one by one: logs, JSON and tables are not taken for prose', () => {
  // A model's tokenizer gives a digit or a sign a token of its own, so such text takes two or three times the tokens
  // of prose of the same length. Counted as prose, two such conversations would be let in together and fail.
  const log = '2026-12-02 01:00:59.123 [info] 4096/8192\n'.repeat(500); // 20,500 letters, about 13,000 tokens or more
  const need = tokensNeeded({ messages: [{ role: 'tool', content: log }], max_tokens: 256 });
  assert.ok(need >= 12000, `got ${need}`);
  assert.ok(need <= 21000, `and not more than a token a letter, got ${need}`);
});

test('prose is counted near what it really takes, so conversations that fit together are not held apart', () => {
  // 100 sentences of nine short words and a full stop: 1,000 tokens with a Qwen tokenizer.
  const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(100);
  const need = tokensNeeded({ messages: [{ role: 'user', content: prose }], max_tokens: 256 }) - 256;
  assert.ok(need >= 1000 && need <= 1150, `got ${need}`); // counted by length (3.5 letters a token) it came to 1,357
});
