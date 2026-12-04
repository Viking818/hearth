// One model's own settings: conversation context, drafting, how much of the computer it may take, pictures, and for
// experts the context memory, low-memory mode, several models at once and extra engine options. Named sets of
// settings can be saved and applied to any model, and a speed test shows what a choice does on this computer.
import { html, useState, useEffect, useRef } from '../vendor/preact-htm.js';
import { Icon } from './icons.js';
import { t } from './i18n.js';
import { api, toast, toastError, set, getState, refreshModels, refreshStatus, refreshDownloads, pollEngine, fmtMem, fmtDec, fmtDuration, fmtBytes } from './store.js';
import { Popover, Toggle, FitBadge, promptDialog } from './ui.js';
import { ctxChoices } from './ctx-sizes.js';

function Field({ label, children, hint }) {
  return html`<div class="field"><span>${label}</span>${children}${hint && html`<small class="muted">${hint}</small>`}</div>`;
}

export function ModelSettingsDialog({ model, onClose }) {
  const [data, setData] = useState(null);
  const [v, setV] = useState(null);
  const [plan, setPlan] = useState(null);
  const [uses, setUses] = useState('');
  const [why, setWhy] = useState({ skipped: '', held: 0 }); // why a draft helper is not used, when it is not
  const [card, setCard] = useState(null); // how full the graphics card really is with this model working, once read
  const drafting = (o) => {
    setUses(o?.draftingUses || '');
    setWhy({ skipped: o?.draftingSkipped || '', held: o?.othersHold || 0 });
    setCard(o?.card || null);
  };
  const [presets, setPresets] = useState([]);
  const [busy, setBusy] = useState('');
  const [test, setTest] = useState(null);
  const [testLoads, setTestLoads] = useState(false); // the test (re)loads the model first
  const [dirty, setDirty] = useState(false);
  const [tests, setTests] = useState({}); // the last test with each engine
  const [colibri, setColibri] = useState(null);
  const [draftJob, setDraftJob] = useState(null); // the draft model's download, while it runs
  const timer = useRef(0);

  useEffect(() => {
    api(`/api/models/${model.id}/settings`)
      .then((d) => {
        setData(d);
        const { lastTest, tests: byEngine, ...s } = d.settings;
        setV(s);
        setTests(byEngine || {});
        setColibri(d.colibri || null);
        setPlan(d.plan);
        drafting(d.options);
        setPresets(d.presets);
        setTest(lastTest);
      })
      .catch((err) => {
        toastError(err);
        onClose();
      });
  }, [model.id]);

  // The memory estimate follows every change, like the size next to a version in Strata.
  const latest = useRef(null); // the newest values, so quick changes in a row all count
  latest.current = latest.current || v;
  const change = (patch) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setV(next);
    setDirty(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => api(`/api/models/${model.id}/plan`, { method: 'POST', body: next }).then((r) => { setPlan(r.plan); drafting(r.options); }).catch(() => {}), 200);
  };

  const save = async () => {
    await api(`/api/models/${model.id}/settings`, { method: 'PUT', body: latest.current || v });
    setDirty(false);
    refreshModels();
  };
  const loaded = getState().status?.engine?.loaded?.find((r) => r.model?.id === model.id && (r.status === 'ready' || r.status === 'starting'));
  const saveAndLoad = async () => {
    setBusy('load');
    try {
      await save();
      await api('/api/engine/start', { method: 'POST', body: { id: model.id } });
      pollEngine();
      toast(loaded ? t('Reloading with the new settings…') : t('Loading…'));
      onClose();
    } catch (err) {
      toastError(err);
    }
    setBusy('');
  };
  const runTest = async () => {
    setBusy('test');
    setTestLoads(!loaded || dirty);
    try {
      if (dirty || loaded) await save();
      // Hearth reloads the model itself when its saved settings changed, and waits for it before testing.
      pollEngine();
      const r = await api(`/api/models/${model.id}/speedtest`, { method: 'POST' });
      setTest(r);
      setTests((x) => ({ ...x, [r.engine || 'llama']: r }));
      refreshStatus();
      // The model has worked: what Hearth now knows about its graphics card (nearly full, room for a helper).
      api(`/api/models/${model.id}/plan`, { method: 'POST', body: latest.current || v }).then((p) => { setPlan(p.plan); drafting(p.options); }).catch(() => {});
    } catch (err) {
      toastError(err);
    }
    setBusy('');
  };
  // The draft model made for this model: one file, downloaded on request and used from the next load on.
  const downloadDraft = async () => {
    try {
      let job = await api(`/api/models/${model.id}/draft`, { method: 'POST' });
      setDraftJob(job);
      while (job && (job.state === 'queued' || job.state === 'downloading' || job.state === 'finishing')) {
        await new Promise((r) => setTimeout(r, 1000));
        await refreshDownloads();
        job = getState().downloads.find((d) => d.id === job.id) || null;
        setDraftJob(job);
      }
      setDraftJob(null);
      if (job?.state === 'error') throw new Error(job.error || t('Failed'));
      if (job?.state !== 'done') return; // cancelled
      await refreshModels();
      const d = await api(`/api/models/${model.id}/settings`);
      setData((x) => ({ ...x, draft: d.draft }));
      setPlan(d.plan);
      drafting(d.options);
      toast(t('The draft model is here. Load the model again to use it.'));
    } catch (err) {
      setDraftJob(null);
      toastError(err);
    }
  };
  // Colibri, the second engine: downloaded once (about 30 MB with its Python on Windows), on the computer itself.
  const installColibri = async () => {
    try {
      await api('/api/colibri/install', { method: 'POST' });
      for (let i = 0; i < 600; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const st = await api('/api/colibri');
        setColibri((c) => ({ ...c, ...st }));
        if (st.installed || (!st.job && st.error)) {
          if (st.error && !st.installed) toastError(new Error(st.error));
          else toast(t('Colibri {tag} is ready.', { tag: st.installed.tag }));
          break;
        }
      }
    } catch (err) {
      toastError(err);
    }
  };
  const savePresetAs = async () => {
    const name = await promptDialog({ title: t('Save these settings'), placeholder: t('For example: Long documents'), ok: t('Save') });
    if (!name?.trim()) return;
    try {
      await api('/api/presets', { method: 'POST', body: { name, settings: latest.current || v } });
      setPresets((await api('/api/presets')).presets);
      toast(t('Saved'));
    } catch (err) {
      toastError(err);
    }
  };
  const deletePreset = async (id) => setPresets((await api(`/api/presets/${id}`, { method: 'DELETE' })).presets);
  const setMulti = async (on) => {
    const next = await api('/api/settings', { method: 'PUT', body: { multiModel: on } });
    set({ status: { ...getState().status, settings: next } });
    setData({ ...data, general: { ...data.general, multiModel: on } });
  };

  if (!data || !v) return html`<div class="overlay"><div class="dialog"><${Icon} name="loader" cls="spin" /></div></div>`;
  const g = data.general;
  const maxCtx = model.ctxTrain || 262144;
  const hasPictures = Boolean(model.mmproj);
  const draft = data.draft?.installed || null;
  const offer = data.draft?.offer || null;
  const own = data.draft?.own || null; // the model carries its own draft layer: nothing to download
  const drafted = uses && uses !== 'ngram' && uses !== 'off' && uses !== 'own';
  const moe = Boolean(model.moe);
  const useColibri = v.engine === 'colibri';
  const colibriMissing = useColibri && !colibri?.installed;
  const job = colibri?.job;
  return html`<div class="overlay" onMouseDown=${(e) => e.target === e.currentTarget && onClose()}>
    <div class="dialog wide msettings">
      <div class="row" style="align-items:flex-start">
        <div class="grow">
          <h3 style="margin:0">${model.name}</h3>
          <div class="row wrap muted" style="gap:8px;font-size:13px;margin-top:4px">${model.quant && html`<span class="badge">${model.quant}</span>`}<span>${model.sourceLabel}</span>${loaded && html`<span class="badge ok">${t('Loaded')}</span>`}</div>
        </div>
        <button class="icon-btn" title=${t('Close')} onClick=${onClose}><${Icon} name="x" /></button>
      </div>

      ${!useColibri && html`<div class="ms-version">
        <div class="grow" style="min-width:0">
          <div class="ms-need">${plan ? t('About {size} of memory', { size: fmtMem(plan.need) }) : '–'}</div>
          ${plan?.detail && html`<div class="muted" style="font-size:13px">${plan.detail}</div>`}
        </div>
        <${FitBadge} fit=${plan} />
      </div>`}
      ${!useColibri && card?.tight && html`<div class="notice warn" style="margin-top:10px"><${Icon} name="alert" /><div><b>${t('The graphics card is nearly full: {used} of {total} is taken with this model working.', { used: fmtMem(card.used), total: fmtMem(card.total) })}</b> ${card?.spills ? t('A card this full reads slower, and writes slower the longer the conversation gets. Part of this model’s experts runs on the processor, so a smaller context will not free the card: in the model’s settings choose “Leave 20% for my work”, then load the model again.') : t('A card this full reads slower, and writes slower the longer the conversation gets. In the model’s settings lower the context, choose INT4 context memory or put pictures on the processor, then load the model again.')}</div></div>`}

      ${colibri?.supported && colibri?.available && html`<div class="ms-row ms-engine">
        <div class="grow" style="min-width:0">
          <b>${t('Engine')}</b> ${useColibri && html`<span class="badge">${t('experimental')}</span>`}<br />
          <span class="muted" style="font-size:13px">${useColibri ? t('Colibri keeps the most used experts on the graphics card, the others in memory and the rest on the disk, and an agent’s next turn reads only what is new. It plans the memory itself. Compare the two with the speed test.') : t('llama.cpp, the usual engine. Colibri is a second engine made for big mixture-of-experts models like this one.')}</span>
          ${colibriMissing && html`<div class="row" style="gap:8px;margin-top:8px">${job
            ? html`<span class="muted"><${Icon} name="loader" cls="spin" size="sm" /> ${job.state === 'finishing' ? t('Setting up Colibri…') : t('Downloading Colibri… {pct}%', { pct: job.total ? Math.round((job.done / job.total) * 100) : 0 })}</span>`
            : html`<button class="btn sm primary" onClick=${installColibri}><${Icon} name="download" size="sm" /> ${colibri.python?.private ? t('Download Colibri (about 30 MB, with its Python)') : t('Download Colibri (about 20 MB)')}</button>${colibri.error && html`<span class="bad-text" style="font-size:12.5px">${colibri.error}</span>`}`}</div>`}
          ${useColibri && colibri?.installed && html`<div class="faint" style="font-size:12.5px;margin-top:4px">${t('Colibri {tag} is installed.', { tag: colibri.installed.tag })}</div>`}
        </div>
        <div class="seg" style="align-self:flex-start">
          <button class=${!useColibri ? 'on' : ''} onClick=${() => change({ engine: 'llama' })}>llama.cpp</button>
          <button class=${useColibri ? 'on' : ''} onClick=${() => change({ engine: 'colibri' })}>Colibri</button>
        </div>
      </div>`}

      <div class="grid c2">
        <${Field} label=${t('Conversation context')}>
          <select class="select" value=${v.ctx} onChange=${(e) => change({ ctx: Number(e.target.value) })}>
            <option value="0">${t('As in Settings ({n}K)', { n: Math.round(Math.min(g.contextSize, maxCtx) / 1024) })}</option>
            ${ctxChoices(v.ctx, maxCtx).map((c) => html`<option value=${c}>${t('{n}K tokens', { n: Math.round(c / 1024) })}</option>`)}
          </select>
        <//>
        ${!useColibri && html`<${Field} label=${t('Drafting')} hint=${g.speculative === 'off' ? t('Turned off for all models in Settings.') : `${drafted ? t('Uses the draft model {name} ({size}): it guesses the next words, the model checks them. Same answers, faster.', { name: draft?.name || '', size: fmtBytes(draft?.size || 0) }) : uses === 'own' ? t('Uses the model’s own draft layer: it guesses the next few words, the model checks them. Same answers, faster, and nothing to download.') : uses === 'ngram' ? t('Uses guesses from the text itself: much faster for code and edits, the same for new text.') : t('No guessing: every word is worked out one by one.')}${why.skipped === 'card' ? ` ${t('On a computer with a separate graphics card the draft model and the model’s own draft layer are not switched on by themselves: Hearth cannot tell in advance whether the card has room for them, and a nearly full card reads long requests slower. Choose one here yourself, load the model and check with the speed test.')}${!card ? '' : card.draftFits ? ` ${t('With this model working, {free} of the card is free: enough for the draft model.', { free: fmtMem(card.free) })}` : card.ownFits ? ` ${t('With this model working, {free} of the card is free: enough for the model’s own draft layer.', { free: fmtMem(card.free) })}` : ` ${t('With this model working, only {free} of the card is free: too little to add one.', { free: fmtMem(card.free) })}`}` : why.skipped === 'others' ? ` ${t('Other programs held {size} of the graphics card when the model was last loaded, so what you chose here does not fit beside the model and guesses from the text are used instead. Close those programs or lower the context, then load the model again.', { size: fmtBytes(why.held) })}` : `${v.drafting === 'auto' && draft && !drafted && uses !== 'off' ? ` ${t('The draft model is skipped: it would push the model out of graphics memory and slow it down.')}` : ''}${v.drafting === 'auto' && own && uses === 'ngram' ? ` ${t('The model’s own draft layer is skipped: there is no room for it in graphics memory.')}` : ''}`}`}>
          <select class="select" value=${v.drafting} onChange=${(e) => change({ drafting: e.target.value })}>
            <option value="auto">${t('Automatic (recommended)')}</option>
            <option value="draft" disabled=${!draft}>${t('Draft model')}</option>
            ${(own || v.drafting === 'own') && html`<option value="own" disabled=${!own}>${t('Its own draft layer')}</option>`}
            <option value="ngram">${t('Guesses from the text')}</option>
            <option value="off">${t('Off')}</option>
          </select>
        <//>`}
      </div>

      ${!useColibri && offer && g.speculative !== 'off' && html`<div class="ms-row ms-draft">
        <div class="grow" style="min-width:0">
          <b>${t('Draft model')}</b><br />
          <span class="muted" style="font-size:13px">${own
            ? t('This model already guesses with its own draft layer. A draft model made for it can be downloaded ({size}): code, tables and step-by-step explanations come faster still with it, plain text in Russian comes slower. You can switch between the two here.', { size: fmtBytes(offer.size) })
            : t('A draft model made for this model can be downloaded ({size}). It guesses several next words at once and the model checks them: the answers stay the model’s own and come faster, most of all code, tables and step-by-step explanations. Plain text in Russian can come a little slower.', { size: fmtBytes(offer.size) })}</span>
        </div>
        ${draftJob
          ? html`<span class="muted" style="align-self:center;white-space:nowrap"><${Icon} name="loader" cls="spin" size="sm" /> ${t('Downloading… {pct}%', { pct: draftJob.total ? Math.round((draftJob.done / draftJob.total) * 100) : 0 })}</span>`
          : html`<button class="btn sm primary" style="align-self:center;white-space:nowrap" onClick=${downloadDraft}><${Icon} name="download" size="sm" /> ${t('Download ({size})', { size: fmtBytes(offer.size) })}</button>`}
      </div>`}

      ${!useColibri && html`<${Field} label=${t('Computer use')} hint=${v.computer === 'leave20' ? t('The model leaves a fifth of the processor and graphics memory free, so other apps stay quick. Big models get a little slower.') : t('The model may use the whole processor and all the graphics memory it can get.')}>
        <div class="seg" style="align-self:flex-start">
          <button class=${v.computer === 'leave20' ? 'on' : ''} onClick=${() => change({ computer: 'leave20' })}>${t('Leave 20% for my work')}</button>
          <button class=${v.computer === 'full' ? 'on' : ''} onClick=${() => change({ computer: 'full' })}>${t('Full performance')}</button>
        </div>
      <//>`}

      ${hasPictures && !useColibri &&
      html`<div class="ms-row">
        <label class="row grow" style="align-items:flex-start;gap:10px;cursor:pointer">
          <input type="checkbox" class="check" checked=${v.vision} onChange=${(e) => change({ vision: e.target.checked })} />
          <span><b>${t('Read pictures')}</b> <span class="muted" style="font-size:12.5px">${t('On by default')}</span><br /><span class="muted" style="font-size:13px">${g.vision ? t('Understand photos, screenshots and charts. Turn it off to save memory.') : t('Pictures are turned off for all models in Settings.')}</span></span>
        </label>
        <select class="select" style="width:auto" disabled=${!v.vision || !g.vision} value=${v.visionOn} onChange=${(e) => change({ visionOn: e.target.value })}>
          <option value="auto">${t('Automatic')}</option>
          <option value="cpu">${t('On the processor (saves graphics memory)')}</option>
        </select>
      </div>`}

      <div class="ms-expert">
        <b>${t('Expert settings')}</b>
        <div class="ms-row">
          <div class="grow"><b>${t('Run several models')}</b><br /><span class="muted" style="font-size:13px">${t('Loading another model keeps this one loaded. Apps choose a model by its name; the chat uses the last one loaded. Applies to all models.')}</span></div>
          <${Toggle} on=${g.multiModel} onChange=${setMulti} />
        </div>
        ${!useColibri && html`<div class="grid c2">
          <${Field} label=${t('Context memory')} hint=${t('INT8 halves the memory a long conversation takes, with almost no change in answers.')}>
            <select class="select" value=${v.kv} onChange=${(e) => change({ kv: e.target.value })}>
              <option value="auto">${t('Automatic (INT8 from 64K)')}</option>
              <option value="f16">${t('Full precision (F16)')}</option>
              <option value="q8_0">INT8</option>
              <option value="q4_0">${t('INT4 (least memory)')}</option>
            </select>
          <//>
          <${Field} label=${t('Low-RAM mode')} hint=${moe ? t('For a computer short on memory: the experts stay in the model file and are read from the SSD. Much slower.') : t('Only for mixture-of-experts models.')}>
            <select class="select" value=${v.lowRam} disabled=${!moe} onChange=${(e) => change({ lowRam: e.target.value })}>
              <option value="auto">${t('Automatic')}</option>
              <option value="ssd">${t('Experts from the SSD')}</option>
            </select>
          <//>
        </div>
        <${Field} label=${t('Extra engine options for this model')}>
          <input class="input mono" value=${v.args} placeholder=${t('Optional, e.g. --n-cpu-moe 10')} onInput=${(e) => change({ args: e.target.value })} />
        <//>`}
      </div>

      <div class="ms-foot">
        <${Popover} button=${({ toggle }) => html`<button class="btn sm" onClick=${toggle}><${Icon} name="layers" size="sm" /> ${t('Saved settings')} <${Icon} name="chevron-down" size="sm" /></button>`}>
          ${!presets.length && html`<div class="pop-item muted">${t('Nothing saved yet')}</div>`}
          ${presets.map((p) => html`<div class="pop-item" key=${p.id}>
            <button class="grow" style="text-align:left" data-close onClick=${() => { change({ ...p.settings }); toast(t('Applied “{name}”. Save to keep it.', { name: p.name })); }}>${p.name}</button>
            <button class="icon-btn" style="width:24px;height:24px" title=${t('Delete')} onClick=${() => deletePreset(p.id)}><${Icon} name="x" size="sm" /></button>
          </div>`)}
          <div class="pop-sep"></div>
          <button class="pop-item" data-close onClick=${savePresetAs}><${Icon} name="save" size="sm" /> ${t('Save these settings as…')}</button>
        <//>
        <span class="grow ms-test">${busy === 'test'
          ? html`<${Icon} name="loader" cls="spin" size="sm" /> ${testLoads ? t('Loading the model and measuring…') : t('Measuring…')}`
          : tests.llama && tests.colibri
            ? html`${['llama', 'colibri'].map((k) => html`<span class="ms-cmp">${k === 'llama' ? 'llama.cpp' : 'Colibri'}: ${t('reading {read} · writing {write} tok/s', { read: fmtDec(tests[k].read, 0), write: fmtDec(tests[k].write) })}</span>`)}`
            : test
              ? html`${t('Reading {read} tok/s · writing {write} tok/s', { read: fmtDec(test.read, 0), write: fmtDec(test.write) })}${test.loadMs ? ` · ${t('loaded in {time}', { time: fmtDuration(test.loadMs) })}` : ''}`
              : ''}</span>
        <button class="btn" disabled=${!!busy || colibriMissing} onClick=${runTest} title=${t('Load the model with these settings and measure how fast it reads and writes')}><${Icon} name="gauge" size="sm" /> ${t('Speed test')}</button>
        <button class="btn" disabled=${!!busy || !dirty} onClick=${async () => { try { await save(); toast(t('Saved. Reload the model to use it.')); } catch (err) { toastError(err); } }}>${t('Save')}</button>
        <button class="btn primary" disabled=${!!busy || colibriMissing} onClick=${saveAndLoad}><${Icon} name="play" size="sm" /> ${loaded ? t('Save and reload') : t('Save and load')}</button>
      </div>
    </div>
  </div>`;
}

export function openModelSettings(model) {
  set({ modelSettings: model });
}

