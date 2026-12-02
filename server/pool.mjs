// The gate in front of an engine whose slots share one context memory.
//
// With "Parallel slots" above 1, Hearth starts llama.cpp with --kv-unified: every slot may use the whole context, but
// all of them take it from one pool. Two conversations that together need more than the pool make the engine fail
// both ("Context size has been exceeded"), and while one of them reads a long text the other all but stands still.
// So a request waits here until the ones already running leave room for it. Short requests still run side by side;
// long ones go one after the other, which is also the faster way for them (the engine keeps each conversation in its
// own memory and takes it up again without reading it anew).
//
// What a request needs is counted from its text before the engine has seen it, so it is an estimate, and one that
// errs on the high side: counting too much only makes a request wait its turn.

const PICTURE = 1200; // tokens a picture or a sound clip takes, roughly, whatever its file size
const ANSWER = 4096; // room kept for an answer whose limit the request does not name
const ANSWER_MIN = 256;
const ANSWER_MAX = 8192; // a request allowed 100,000 tokens of answer rarely writes them: do not hold everything for it
const MEDIA = new Set(['image_url', 'image', 'input_image', 'input_audio', 'audio', 'video_url', 'input_video', 'file', 'document']);

// What kind of character this is, for counting tokens.
function kindOf(c) {
  if (c > 0x2e7f) return 'cjk'; // Chinese, Japanese, Korean
  if (c > 127) return 'other'; // Cyrillic, Greek, accented letters
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) return 'latin';
  if (c >= 48 && c <= 57) return 'digit';
  return c === 32 || c === 10 || c === 9 || c === 13 ? 'space' : 'mark';
}

/**
 * Tokens a text takes, on the high side. A tokenizer gives a common word a token or two (the space before it
 * included), but a digit or a sign one of its own, so a log or JSON takes two or three times the tokens of prose of
 * the same length. Counted the same way here: by words, digits and signs, not by length.
 * Measured against a Qwen tokenizer (2026-12-02): 1.1 to 1.4 times the real count for English and Russian prose,
 * code, logs, JSON, tables and Chinese.
 */
function textTokens(s) {
  let n = 0;
  for (let i = 0; i < s.length; ) {
    const kind = kindOf(s.charCodeAt(i));
    let j = i + 1;
    if (kind === 'mark') {
      while (j < s.length && s[j] === s[i]) j++; // "---", "```", "==": one sign repeated is about one token for three
      n += Math.ceil((j - i) / 3);
    } else {
      while (j < s.length && kindOf(s.charCodeAt(j)) === kind) j++;
      const len = j - i;
      if (kind === 'latin') n += Math.ceil(len / 5);
      else if (kind === 'other') n += Math.ceil(len / 4);
      else if (kind === 'cjk') n += len * 0.7;
      else if (kind === 'digit') n += len;
      else {
        // One space before a word belongs to the word. Line breaks, indents, a space before a figure or a sign: a token.
        const next = j < s.length ? kindOf(s.charCodeAt(j)) : '';
        if (!(len === 1 && s[i] === ' ' && (next === 'latin' || next === 'other'))) n += 1;
      }
    }
    i = j;
  }
  return n;
}

// A file put into the request as text: a data: address, or nothing but base64 letters for 2,000 characters on end.
const looksLikeFile = (s) => s.length > 2000 && (s.startsWith('data:') || /^[A-Za-z0-9+/=_-]{2000}/.test(s));

function walk(v, count, depth = 0) {
  if (typeof v === 'string') {
    if (looksLikeFile(v)) count.media++;
    else count.tokens += textTokens(v);
    return;
  }
  if (!v || typeof v !== 'object' || depth > 12) return;
  if (Array.isArray(v)) {
    for (const x of v) walk(x, count, depth + 1);
    return;
  }
  if (typeof v.type === 'string' && MEDIA.has(v.type)) {
    count.media++; // a picture, a sound, a file: not the letters of its data
    return;
  }
  for (const [k, x] of Object.entries(v)) {
    count.tokens += 1 + k.length / 3; // the names in tool calls and tool descriptions are text for the model too
    walk(x, count, depth + 1);
  }
}

/**
 * About how many tokens of the context a request takes: what it sends, plus room for the answer.
 * pool: the size of the shared context, when known. The room kept for an answer is never more than a quarter of it,
 * so that with a small context two short questions still run side by side.
 */
export function tokensNeeded(body, pool = 0) {
  const b = body && typeof body === 'object' ? body : {};
  const count = { tokens: 0, media: 0 };
  for (const part of [b.system, b.messages, b.tools, b.prompt, b.input, b.instructions]) walk(part, count);
  const limit = Number(b.max_tokens ?? b.max_completion_tokens ?? b.max_output_tokens ?? b.n_predict);
  let answer = Number.isFinite(limit) && limit > 0 ? Math.min(ANSWER_MAX, Math.max(ANSWER_MIN, limit)) : ANSWER;
  if (pool > 0) answer = Math.min(answer, Math.max(ANSWER_MIN, pool / 4));
  return Math.ceil(count.tokens) + count.media * PICTURE + Math.round(answer);
}

/**
 * A gate for one engine. enter({ pool, slots, need, signal }) answers with a function to call when the request is
 * over. It answers at once while the running requests and this one fit the pool together (and a slot is free);
 * otherwise in the order the requests came. A request alone always runs: if it is too long by itself, the engine
 * says so. With one slot, or no pool given, the gate does nothing: the engine lines requests up itself.
 */
export function createGate() {
  const running = new Set();
  const waiting = [];

  const fits = (w) => running.size === 0 || (running.size < w.slots && [...running].reduce((n, r) => n + r.need, 0) + w.need <= w.pool);

  function letIn(w) {
    running.add(w);
    let left = false;
    w.resolve(() => {
      if (left) return;
      left = true;
      running.delete(w);
      next();
    });
  }

  function next() {
    while (waiting.length && fits(waiting[0])) letIn(waiting.shift());
  }

  function enter({ pool = 0, slots = 1, need = 0, signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Stopped'));
    if (!(slots > 1) || !(pool > 0)) return Promise.resolve(() => {});
    return new Promise((resolve, reject) => {
      const w = { pool, slots, need: Math.max(0, Number(need) || 0), resolve };
      if (!waiting.length && fits(w)) return letIn(w);
      waiting.push(w);
      signal?.addEventListener(
        'abort',
        () => {
          const i = waiting.indexOf(w);
          if (i < 0) return; // already in: the caller leaves by itself
          waiting.splice(i, 1);
          reject(signal.reason ?? new Error('Stopped'));
          next();
        },
        { once: true }
      );
    });
  }

  return { enter, state: () => ({ running: running.size, waiting: waiting.length }) };
}
