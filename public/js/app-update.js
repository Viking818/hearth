// Hearth updating itself: the card in the sidebar when a newer version is out, the row in Settings > About, and the
// screen shown while Hearth restarts into the new version. The server side is server/app-update.mjs.
// Nothing installs by itself: the user presses Update, and is asked first when the model or a bot is at work.
import { html, useEffect } from '../vendor/preact-htm.js';
import { Icon } from './icons.js';
import { t, getLang } from './i18n.js';
import { notesOf, updateView } from './update-view.js';
import { useStore, api, set, toast, toastError, refreshUpdates } from './store.js';
import { confirmDialog } from './ui.js';

const BUSY = () => ({ answer: t('the model is answering'), bot: t('a bot is working on a task'), download: t('a download is running') });

/** Shows what is new and, on yes, installs the update and restarts Hearth into it. */
export async function installUpdate(app) {
  const l = app?.latest;
  if (!l?.ready) return;
  const again = app.failed === l.version;
  const go = await confirmDialog({
    title: t('Hearth {version}', { version: l.version }),
    text: again ? t('Last time this version did not start, and Hearth went back to the one before. You can try once more.') : t('Hearth restarts to update, which takes about half a minute. Chats, models and settings stay as they are.'),
    list: notesOf(l, getLang()),
    ok: t('Update now'),
    cancel: t('Later'),
  });
  if (!go) return;
  try {
    let r = await api('/api/updates/app', { method: 'POST', body: {} });
    if (!r.ok && r.busy?.length) {
      const names = BUSY();
      const sure = await confirmDialog({
        title: t('Hearth is busy'),
        text: t('Right now {what}. Updating restarts Hearth and stops that. Update anyway?', { what: r.busy.map((b) => names[b] || b).join(t(', and ')) }),
        ok: t('Update anyway'),
        cancel: t('Later'),
        danger: true,
      });
      if (!sure) return;
      r = await api('/api/updates/app', { method: 'POST', body: { force: true } });
    }
    if (r.ok) set({ updating: { version: r.version, since: Date.now() } });
  } catch (err) {
    toastError(err);
  }
}

/** While Hearth restarts: waits for the new version to answer, then loads the page again (its new files with it). */
export function Updating() {
  const { updating } = useStore();
  useEffect(() => {
    if (!updating) return undefined;
    const timer = setInterval(async () => {
      let app = null;
      try {
        app = (await (await fetch('/api/updates', { cache: 'no-store' })).json()).app;
      } catch {}
      const long = Date.now() - updating.since > 120e3;
      // Nothing answers for two minutes: Hearth did not come back, and the page says so instead of waiting on.
      if (!app) return long && !updating.gone ? set({ updating: { ...updating, gone: true } }) : undefined; // (else: between the two versions)
      // The new version answers; or it did not start and Hearth is back on the one before (the page then says so);
      // or, after two minutes, whatever runs now.
      if (app.current === updating.version || app.failed === updating.version || long) location.reload();
    }, 1000);
    return () => clearInterval(timer);
  }, [updating?.version, updating?.gone]);
  if (!updating) return null;
  if (updating.gone) {
    return html`<div class="overlay updating">
      <div class="dialog">
        <h3>${t('Hearth did not come back')}</h3>
        <p>${t('Start Hearth again from its icon. If it then shows the version before, the update did not start, and Hearth will say so.')}</p>
      </div>
    </div>`;
  }
  return html`<div class="overlay updating">
    <div class="dialog">
      <h3><${Icon} name="loader" cls="spin" /> ${t('Updating to Hearth {version}…', { version: updating.version })}</h3>
      <p>${t('Hearth is restarting. This window comes back by itself in about half a minute.')}</p>
    </div>
  </div>`;
}

const openPage = (l) => l?.page && window.open(l.page, '_blank', 'noopener');

/** The sidebar card: there only when there is something to say. */
export function UpdateCard() {
  const { updates } = useStore();
  const app = updates?.app;
  const v = updateView(app);
  if (!v.kind || v.kind === 'later') return null;
  const title = v.kind === 'failed' ? t('The update did not start') : t('Hearth {version} is out', { version: v.version });
  const sub = { ready: t('Update'), setup: t('Needs the setup program'), unchecked: t('Not installed: it did not pass the check'), failed: t('Hearth runs the version before') }[v.kind];
  const act = () => {
    if (app.latest?.ready && app.canRestart) installUpdate(app);
    else if (v.kind === 'setup') openPage(app.latest);
    else location.hash = '#/settings/about';
  };
  return html`<button class=${`model-card update-card ${v.kind}`} onClick=${act} title=${title}>
    <span class="mc-icon"><${Icon} name=${v.kind === 'ready' ? 'arrow-up-circle' : 'alert'} /></span>
    <span class="grow">
      <span class="mc-name">${title}</span><br />
      <span class="mc-sub">${sub}</span>
    </span>
  </button>`;
}

/** Settings > About: where Hearth's version stands, and the button for it. */
export function UpdateRow({ Row, checking, onCheck }) {
  const { updates, status } = useStore();
  const app = updates?.app;
  if (!app) return null;
  const v = updateView(app);
  const l = app.latest;
  let text = t('You have the newest Hearth.');
  if (!app.packaged) text = t('This Hearth runs from its source code, so it is updated the way it was got (for example with git pull).');
  else if (v.kind === 'ready') text = t('Hearth {version} is ready to install. It takes about half a minute; chats, models and settings stay.', { version: v.version });
  else if (v.kind === 'setup') text = t('Hearth {version} is out. This one cannot be installed from inside: download the setup program from the release page and run it.', { version: v.version });
  else if (v.kind === 'unchecked') text = t('Hearth {version} is out, but its update did not pass Hearth’s check, so it was not installed. Do not install this version by hand either; wait for the next one.', { version: v.version });
  else if (v.kind === 'later') text = t('Hearth {version} is out, but its update did not download ({error}). Hearth will try again.', { version: v.version, error: l.error });
  else if (v.kind === 'failed') text = t('Hearth {version} was installed but did not start, so Hearth went back to this version.', { version: v.version });
  else if (app.skipped === 'invalid') text = t('An update in Hearth’s data folder was changed after it was installed, so Hearth started the version before it. The next update replaces it.');
  else if (app.error) text = t('Could not look for a newer Hearth: {error}', { error: app.error });
  else if (status?.settings?.checkUpdates === false) text = t('Hearth does not look for updates by itself (the switch is in Settings, Running models).');
  else if (!app.checkedAt) text = t('Hearth looks for a newer version once a day.');
  return html`<${Row} title=${t('Updates')} text=${text}>
    <div class="row">
      ${app.packaged && l?.ready && app.canRestart && html`<button class="btn sm primary" onClick=${() => installUpdate(app)}><${Icon} name="arrow-up-circle" size="sm" /> ${v.kind === 'failed' ? t('Try again') : t('Update')}</button>`}
      ${app.packaged && v.kind === 'setup' && html`<button class="btn sm" onClick=${() => openPage(l)}><${Icon} name="external-link" size="sm" /> ${t('Release page')}</button>`}
      ${app.packaged && html`<button class="btn sm" disabled=${checking} onClick=${onCheck}>${checking ? t('Looking…') : t('Check now')}</button>`}
    </div>
  <//>`;
}

/** "Check now": asks the server to look, and says what it found. */
export async function checkNow() {
  try {
    set({ updates: await api('/api/updates/check', { method: 'POST' }) });
  } catch (err) {
    return toastError(err);
  }
  await refreshUpdates();
  return toast(t('Looked for updates.'));
}
