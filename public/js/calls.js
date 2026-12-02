// Tool calls as a model writes them, and the limits that keep one bad call from taking the chat down.
// Plain functions, no page needed: the chat page, the bots and the tests share them.

// The most one part of an answer may run to (the model's thinking counts too). Without a limit a model that loses
// its way writes until its memory is full: in a real chat (November 2026) one tool call ran for an hour and a half,
// 192,563 tokens. The longest whole answer in that chat, a game in one file, was 15,868.
export const MAX_ANSWER_TOKENS = 32768;

/**
 * The arguments of a tool call, read from the model's text: { args, ok }.
 * ok is false when the text is not a JSON object (cut off by the length limit, or simply written wrong).
 */
export function callArgs(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { args: {}, ok: true };
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return { args: v, ok: true };
  } catch {
    /* not JSON */
  }
  return { args: {}, ok: false };
}

// The arguments as they go back to the engine with the rest of the conversation: always a JSON object. The engine
// refuses the whole request when an earlier call in it does not parse, so a badly written call is sent as "{}"
// (the tool's answer already tells the model what was wrong).
export const safeArguments = (raw) => (callArgs(raw).ok ? String(raw ?? '').trim() || '{}' : '{}');

/**
 * The skill to keep switched on in the chat after the model loaded one with use_skill: its id, or '' when the name
 * does not point to exactly one skill. slash: the page's list of skills and commands.
 */
export function skillToKeep(slash = [], name) {
  const q = String(name ?? '').trim().replace(/^\//, '');
  if (!q) return '';
  const skills = slash.filter((i) => i.kind === 'skill');
  const exact = skills.find((i) => i.id === q);
  if (exact) return exact.id;
  const same = skills.filter((i) => [i.name, i.title, i.id.split(':').pop()].includes(q));
  return same.length === 1 ? same[0].id : '';
}
