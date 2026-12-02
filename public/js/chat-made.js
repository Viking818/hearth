// What a chat holds besides its words, for the "Chat details" panel: the things the model made in it, the files the
// user gave it, and how the connectors are doing. Plain functions, no page needed, so the tests can run them.
import { codeBlocks, isPreviewable } from './md.js';

const TOOL_PICTURE = /\/uploads\/tool-[\w-]+\.(?:png|jpg|webp|gif)/g;
const pageTitle = (code) => (/<title[^>]*>([^<]{1,80})<\/title>/i.exec(code)?.[1] || '').replace(/\s+/g, ' ').trim();

/**
 * The things the model made in a chat, newest first:
 *   { kind: 'page' | 'drawing', msgId, index, title, at, artifact }   a page or a drawing written in an answer
 *   { kind: 'picture', msgId, url, at }                               a picture a tool brought back
 * A page or drawing counts when it is finished and long enough to be shown as a file card in the answer (8 lines),
 * so short examples in an explanation are not listed.
 */
export function chatOutputs(messages = []) {
  const out = [];
  const seen = new Set();
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const s of m.steps || []) {
      for (const url of String(s.result || '').match(TOOL_PICTURE) || []) {
        if (seen.has(url)) continue;
        seen.add(url);
        out.push({ kind: 'picture', msgId: m.id, url, at: m.at || 0 });
      }
    }
    if (!/```|~~~/.test(m.content || '')) continue;
    codeBlocks(m.content).forEach((b, index) => {
      if (!b.closed || !isPreviewable(b) || b.code.split('\n').length < 8) return;
      const drawing = b.lang.toLowerCase() === 'svg' || /^\s*<svg/i.test(b.code);
      out.push({ kind: drawing ? 'drawing' : 'page', msgId: m.id, index, title: pageTitle(b.code), at: m.at || 0, artifact: m.artifact || '' });
    });
  }
  return out.reverse();
}

/** The files, pictures and videos the user added to a chat, newest first: { kind, msgId, name, url?, pages?, size? }. */
export function chatUploads(messages = []) {
  const out = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    for (const f of m.files || []) out.push({ kind: f.kind === 'excel' ? 'table' : 'file', msgId: m.id, name: f.name || '', pages: f.pages || 0, size: f.size || 0 });
    for (const im of m.images || []) out.push({ kind: 'picture', msgId: m.id, name: im.name || '', url: im.url });
    for (const v of m.videos || []) out.push({ kind: 'video', msgId: m.id, name: v.name || '' });
  }
  return out.reverse();
}

/**
 * The connectors that are switched on, counted by how they are doing. servers is what /api/extensions gives:
 * [{ name, status: 'ready' | 'starting' | 'stopped' | 'signin' | 'error', error }].
 */
export function connectorSummary(servers = []) {
  const state = (s) => (s.status === 'ready' ? 'ready' : s.status === 'signin' ? 'signin' : s.status === 'error' ? 'error' : 'starting');
  // "settings" is not a connector: it carries a mistake in the connectors' own settings text.
  const list = servers.filter((s) => s.name !== 'settings').map((s) => ({ name: s.name.includes(':') ? s.name.slice(s.name.indexOf(':') + 1) : s.name, full: s.name, state: state(s), error: s.error || '' }));
  const order = { signin: 0, error: 1, starting: 2, ready: 3 };
  list.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
  const count = (k) => list.filter((x) => x.state === k).length;
  return { list, total: list.length, ready: count('ready'), signin: count('signin'), error: count('error'), starting: count('starting') };
}
