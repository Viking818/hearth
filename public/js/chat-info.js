// "Chat details": a panel at the side of the chat that shows, in one place, where the chat runs (the model, the
// folders it may read, phone access), how full the model's memory is, how the connectors are doing, and what was made
// in the chat and added to it.
import { html, useState, useEffect, useMemo } from '../vendor/preact-htm.js';
import { Icon } from './icons.js';
import { t, tn } from './i18n.js';
import { useStore, set, getState, api, toastError, go, modelLabel, fmtCtx, fmtNum, fmtBytes } from './store.js';
import { openModelSettings } from './model-settings.js';
import { Toggle } from './ui.js';
import { when } from './artifacts.js';
import { chatOutputs, chatUploads, connectorSummary } from './chat-made.js';

const onComputer = () => /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
const SHORT = 5; // rows of a list shown before "Show all"
const folderName = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

function Environment() {
  const { status, models } = useStore();
  const s = status?.settings || {};
  const eng = status?.engine;
  const cur = eng?.model || s.lastModel;
  const known = cur && models.find((m) => m.id === cur.id);
  const folders = s.toolFolders || [];
  const local = onComputer();
  const setPhone = async (on) => {
    try {
      const r = await api('/api/phone', { method: 'POST', body: { on } });
      const st = getState().status;
      set({ status: { ...st, settings: { ...st.settings, phoneAccess: r.on } } });
    } catch (err) {
      toastError(err);
    }
  };
  return html`<section class="ci-sec">
    <h3>${t('Environment')}</h3>
    <div class="ci-row">
      <${Icon} name="laptop" />
      <div class="grow">
        <div class="ellipsis">${cur ? modelLabel(cur) : t('No model loaded')}</div>
        ${cur && html`<div class="ci-sub">${[t('runs on this computer'), eng?.ctx ? t('{n} context', { n: fmtCtx(eng.ctx) }) : ''].filter(Boolean).join(' · ')}</div>`}
      </div>
      ${known && html`<button class="icon-btn" title=${t('Model settings')} onClick=${() => openModelSettings(known)}><${Icon} name="sliders" size="sm" /></button>`}
    </div>
    <a class="ci-row link" href="#/settings/tools" title=${folders.join('\n')}>
      <${Icon} name="folder" />
      <div class="grow">
        <div class="ellipsis">${folders.length ? folders.map(folderName).join(', ') : t('No folders to read yet')}</div>
        <div class="ci-sub">${t('Folders the model may read')}</div>
      </div>
      <${Icon} name="chevron-right" size="sm" />
    </a>
    <div class="ci-row">
      <${Icon} name="smartphone" />
      <div class="grow">
        <a class="ci-name" href="#/settings/phone">${t('Phone access')}</a>
        <div class="ci-sub">${s.phoneAccess ? t('On: the code to scan is in Settings') : t('Off')}</div>
      </div>
      ${local && html`<${Toggle} on=${Boolean(s.phoneAccess)} onChange=${setPhone} />`}
    </div>
  </section>`;
}

function Memory({ use, tokens, ctx, canCompact, onCompact }) {
  const known = Boolean(ctx && tokens); // the engine has told how much the newest answer took
  const pct = Math.round(use * 100);
  return html`<section class="ci-sec">
    <div class="ci-line">
      <h3>${t('Context')}</h3>
      <span class="grow"></span>
      <span class="ci-num">${known ? `${pct}%` : '–'}</span>
      <span class=${`ci-meter ${use >= 0.8 ? 'high' : ''}`} role="img" aria-label=${known ? t('{n}% full', { n: pct }) : ''}><i style=${{ width: `${known ? Math.max(6, pct) : 0}%` }}></i></span>
    </div>
    <div class="ci-sub">${!ctx ? t('No model loaded') : known ? t('About {used} of {total} tokens: how much of the chat the model keeps in mind.', { used: fmtNum(tokens), total: fmtNum(ctx) }) : t('Shown after the first answer.')}</div>
    ${known && use >= 0.5 && html`<button class="btn sm" disabled=${!canCompact} onClick=${onCompact}><${Icon} name="layers" size="sm" /> ${t('Sum up older messages')}</button>`}
  </section>`;
}

const STATE = () => ({ ready: ['ready', t('Connected')], signin: ['error', t('Needs sign-in')], error: ['error', t('Error')], starting: ['starting', t('Connecting…')] });

function ConnectorsBox() {
  const { status } = useStore();
  const [servers, setServers] = useState(null);
  const [all, setAll] = useState(false);
  const load = () => api('/api/extensions').then((r) => setServers(r.servers || [])).catch(() => setServers([]));
  useEffect(() => {
    load();
  }, [status?.settings?.mcpConfig]);
  const sum = useMemo(() => connectorSummary(servers || []), [servers]);
  // Connectors start in the background: look again shortly while some are still on their way.
  useEffect(() => {
    if (!sum.starting) return undefined;
    const timer = setTimeout(load, 2000);
    return () => clearTimeout(timer);
  }, [servers]);
  const toolsOff = status?.settings?.toolsOn === false;
  const note = servers == null ? '' : toolsOff ? t('Tools are off') : !sum.total ? t('None yet') : sum.signin ? tn(sum.signin, '{n} to sign in', '{n} to sign in') : sum.error ? tn(sum.error, '{n} with an error', '{n} with an error') : tn(sum.ready, '{n} connected', '{n} connected');
  const st = STATE();
  const rows = all ? sum.list : sum.list.slice(0, SHORT);
  return html`<section class="ci-sec">
    <a class="ci-line link" href="#/extensions">
      <h3>${t('Connectors')}</h3>
      <${Icon} name="chevron-right" size="sm" />
      <span class="grow"></span>
      <span class=${`ci-note ${sum.signin || sum.error ? 'warn' : ''}`}>${note}</span>
    </a>
    ${rows.map((c) => html`<div class="ci-row small" key=${c.full} title=${c.error || c.full}>
      <span class=${`dot ${st[c.state][0]}`}></span>
      <span class="grow ellipsis">${c.name}</span>
      <span class="ci-sub">${st[c.state][1]}</span>
    </div>`)}
    ${sum.list.length > SHORT && html`<button class="ci-more" onClick=${() => setAll(!all)}>${all ? t('Show fewer') : t('Show all ({n})', { n: sum.list.length })}</button>`}
  </section>`;
}

const MADE = () => ({ page: ['code', t('Page')], drawing: ['image', t('Drawing')], picture: ['image', t('Picture')] });
const ADDED = { file: 'file-text', table: 'file-spreadsheet', picture: 'image', video: 'film' };

function Made({ messages, onOpen, onImage }) {
  const [all, setAll] = useState(false);
  const items = useMemo(() => chatOutputs(messages), [messages]);
  const kinds = MADE();
  const rows = all ? items : items.slice(0, SHORT);
  return html`<section class="ci-sec">
    <h3>${t('Made in this chat')}</h3>
    ${!items.length && html`<div class="ci-sub">${t('Pages, drawings and pictures the model makes in this chat are listed here.')}</div>`}
    ${rows.map((o) => html`<div class="ci-row small" key=${`${o.msgId}-${o.kind}-${o.index ?? o.url}`}>
      <button class="ci-open" onClick=${() => (o.kind === 'picture' ? onImage(o.url) : onOpen(o))}>
        ${o.kind === 'picture' ? html`<img src=${o.url} alt="" loading="lazy" />` : html`<${Icon} name=${kinds[o.kind][0]} />`}
        <span class="grow ellipsis">${o.title || kinds[o.kind][1]}</span>
        <span class="ci-sub">${when(o.at)}</span>
      </button>
      ${o.artifact && html`<a class="icon-btn" title=${t('Open in Artifacts')} href=${`#/artifacts/${o.artifact}`}><${Icon} name="layout-grid" size="sm" /></a>`}
    </div>`)}
    ${items.length > SHORT && html`<button class="ci-more" onClick=${() => setAll(!all)}>${all ? t('Show fewer') : t('Show all ({n})', { n: items.length })}</button>`}
  </section>`;
}

function Added({ messages, onJump, onImage }) {
  const [all, setAll] = useState(false);
  const items = useMemo(() => chatUploads(messages), [messages]);
  if (!items.length) return null;
  const rows = all ? items : items.slice(0, SHORT);
  return html`<section class="ci-sec">
    <h3>${t('Added by you')}</h3>
    ${rows.map((f, i) => html`<div class="ci-row small" key=${`${f.msgId}-${i}`}>
      <button class="ci-open" title=${t('Show in the chat')} onClick=${() => (f.kind === 'picture' && f.url ? onImage(f.url) : onJump(f.msgId))}>
        ${f.kind === 'picture' && f.url ? html`<img src=${f.url} alt="" loading="lazy" />` : html`<${Icon} name=${ADDED[f.kind]} />`}
        <span class="grow ellipsis">${f.name || (f.kind === 'picture' ? t('Picture') : f.kind === 'video' ? t('Video') : t('File'))}</span>
        <span class="ci-sub">${f.pages ? tn(f.pages, '{n} page', '{n} pages') : f.size ? fmtBytes(f.size) : ''}</span>
      </button>
    </div>`)}
    ${items.length > SHORT && html`<button class="ci-more" onClick=${() => setAll(!all)}>${all ? t('Show fewer') : t('Show all ({n})', { n: items.length })}</button>`}
  </section>`;
}

/**
 * messages: the chat's messages. use / tokens / ctx: how full the model's memory is. canCompact: older messages may be
 * summed up now. onOpen({ msgId, index }): show a page or a drawing. onImage(url): show a picture large.
 * onJump(msgId): scroll the chat to a message.
 */
export function ChatInfo({ messages, use, tokens, ctx, canCompact, onCompact, onOpen, onImage, onJump, onClose }) {
  return html`<aside class="chat-info" aria-label=${t('Chat details')}>
    <div class="ci-head">
      <b>${t('Chat details')}</b>
      <span class="grow"></span>
      <button class="icon-btn" title=${t('Close')} onClick=${onClose}><${Icon} name="x" /></button>
    </div>
    <div class="ci-body">
      <${Environment} />
      <${Memory} use=${use} tokens=${tokens} ctx=${ctx} canCompact=${canCompact} onCompact=${onCompact} />
      <${ConnectorsBox} />
      <${Made} messages=${messages} onOpen=${onOpen} onImage=${onImage} />
      <${Added} messages=${messages} onJump=${onJump} onImage=${onImage} />
    </div>
  </aside>`;
}
