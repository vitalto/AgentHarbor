const mounts = new WeakMap();
const DEFAULT = 'default';

const layout = `
  <style>
    .pi-workbench {
      --pi-ink: #172a27; --pi-muted: #526560; --pi-paper: #f5f8f6;
      --pi-line: #cbd9d3; --pi-accent: #146a62; --pi-on-accent: #f7fffc; --pi-attention: #92562a;
      max-width: 70rem; margin-inline: auto; padding: clamp(1rem, 3.5vw, 2.85rem); color: var(--pi-ink);
    }
    .pi-workbench[data-theme="dark"] {
      --pi-ink: #edf5f2; --pi-muted: #a4b9b2; --pi-paper: #192624;
      --pi-line: #3a514b; --pi-accent: #7ce0cb; --pi-on-accent: #162a25; --pi-attention: #ffc595; color-scheme: dark;
    }
    .pi-heading { display: flex; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: 1.25rem; }
    .pi-heading h2 { margin: 0; font-size: clamp(1.75rem, 4vw, 2.4rem); line-height: 1.06; letter-spacing: -.045em; font-weight: 650; }
    .pi-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: clamp(1.25rem, 4vw, 2.85rem); align-items: start; }
    .pi-engine { min-width: 0; padding: 1.15rem; background: var(--pi-paper); border: 1px solid var(--pi-line);
      border-inline-start: .25rem solid var(--pi-accent); border-radius: .6rem; }
    .pi-engine[data-state="attention"] { border-inline-start-color: var(--pi-attention); }
    .pi-state { font-size: .99rem; font-weight: 650; overflow-wrap: anywhere; }
    .pi-state small { display: block; margin-top: .2rem; color: var(--pi-muted); font-weight: 400; line-height: 1.4; }
    .pi-data { margin: .85rem 0 0; font-size: .875rem; line-height: 1.4; }
    .pi-data > div { display: grid; gap: .5rem; grid-template-columns: minmax(5rem, .45fr) minmax(0, 1fr);
      padding-block: .46rem; border-block-start: 1px solid var(--pi-line); }
    .pi-data dt, .pi-muted { color: var(--pi-muted); }
    .pi-data dd { margin: 0; font-weight: 550; overflow-wrap: anywhere; }
    .pi-processes { margin-top: .75rem; border-block-start: 1px solid var(--pi-line); padding-top: .75rem; }
    .pi-processes ul { margin: .4rem 0 0; padding-inline-start: 1rem; font-size: .8rem; color: var(--pi-muted); overflow-wrap: anywhere; }
    .pi-form { display: grid; gap: .8rem; min-width: 0; }
    .pi-form h3 { margin: 0; font-size: 1.2rem; font-weight: 650; letter-spacing: -.025em; }
    .pi-form p, .pi-note { margin: 0; font-size: .83rem; line-height: 1.45; color: var(--pi-muted); }
    .pi-field { display: grid; gap: .3rem; font-size: .875rem; font-weight: 550; }
    .pi-field select { appearance: auto; min-height: 2.65rem; width: 100%; color: var(--pi-ink); background: var(--pi-paper);
      border: 1px solid var(--pi-line); border-radius: .4rem; padding: .4rem .65rem; font: inherit; }
    .pi-field select:disabled, .pi-toggle:has(input:disabled) { opacity: .6; }
    .pi-toggle { display: flex; align-items: start; gap: .6rem; font-size: .875rem; line-height: 1.35; }
    .pi-toggle input { margin-top: .15rem; width: 1.05rem; height: 1.05rem; flex-shrink: 0; accent-color: var(--pi-accent); }
    .pi-actions { display: flex; gap: .65rem; align-items: center; flex-wrap: wrap; }
    .pi-button { display: inline-flex; align-items: center; min-height: 2.55rem; padding: .42rem .76rem; background: transparent;
      color: var(--pi-ink); border: 1px solid var(--pi-line); border-radius: .4rem; font-size: .86rem; font-weight: 620; cursor: pointer; }
    .pi-button:hover:not(:disabled) { background: var(--pi-paper); }
    .pi-button[data-save] { color: var(--pi-on-accent); background: var(--pi-accent); border-color: var(--pi-accent); }
    .pi-button[data-save]:hover:not(:disabled) { filter: brightness(.9); }
    .pi-workbench :focus-visible { outline: 2px solid var(--pi-accent); outline-offset: 3px; }
    .pi-button:disabled { opacity: .55; cursor: default; }
    .pi-history { margin-top: 1.35rem; padding-top: 1rem; border-top: 1px solid var(--pi-line); }
    .pi-workbench [hidden] { display: none; }
    @media (max-width: 720px) { .pi-grid { grid-template-columns: minmax(0, 1fr); } }
  </style>
  <section class="pi-workbench" data-workbench aria-labelledby="basalt-heading">
    <div class="pi-heading">
      <h2 id="basalt-heading">Basalt</h2>
      <button type="button" class="pi-button" data-refresh>Refresh</button>
    </div>
    <div class="pi-grid">
      <section class="pi-engine" data-engine aria-label="Basalt runtime">
        <div class="pi-state" role="status">
          <span data-state-title>Checking Basalt</span>
          <small data-state-detail></small>
        </div>
        <dl class="pi-data" data-runtime-data hidden></dl>
        <div class="pi-processes" data-processes hidden>
          <strong>Connected Pi sessions</strong>
          <ul data-users></ul>
        </div>
      </section>
      <form class="pi-form" aria-labelledby="basalt-launch">
        <h3 id="basalt-launch">New Pi sessions</h3>
        <p>These settings are used when you select Pi in a new Chat.</p>
        <label class="pi-field">Basalt profile
          <select name="profile" disabled></select>
        </label>
        <label class="pi-toggle">
          <input name="context" type="checkbox" disabled>
          <span>Context Mode</span>
        </label>
        <label class="pi-field">Reasoning effort
          <select name="effort" disabled></select>
        </label>
        <dl class="pi-data" data-plan hidden></dl>
        <p data-guidance hidden></p>
        <div class="pi-actions">
          <button type="submit" class="pi-button" data-save disabled>Save launch defaults</button>
          <p role="status" data-saved></p>
        </div>
      </form>
    </div>
    <div class="pi-history" data-history-area hidden>
      <div class="pi-actions">
        <button type="button" class="pi-button" data-history>Download Pi transcript</button>
        <p class="pi-note" role="status" data-history-status></p>
      </div>
    </div>
  </section>`;

function showData(list, rows) {
  list.replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const details = document.createElement('dd');
    term.textContent = label;
    details.textContent = value;
    row.append(term, details);
    return row;
  }));
  list.hidden = rows.length === 0;
}

function profileRows(settings) {
  return [
    ['Model', settings.model],
    ['Context', settings.context.toLocaleString() + ' tokens'],
    ['Parallel slots', settings.slots.toString()],
    ['Devices', settings.lan ? 'PC and laptop GPUs' : 'PC GPU'],
  ];
}

export function mount(container, host) {
  container.innerHTML = layout;
  const get = selector => container.querySelector(selector);
  const workbench = get('[data-workbench]');
  const refresh = get('[data-refresh]');
  const form = get('form');
  const profile = form.elements.profile;
  const context = form.elements.context;
  const effort = form.elements.effort;
  const save = get('[data-save]');
  const saved = get('[data-saved]');
  const guidance = get('[data-guidance]');
  const history = get('[data-history]');
  const historyStatus = get('[data-history-status]');
  let catalog;
  let runtime;
  let disposed = false;
  let task;
  let draft = host.readProviderDefaults('pi');

  function renderStatus(error) {
    const shared = error ? null : runtime?.localBackendShared;
    const external = runtime?.localBackendBusy;
    const detail = error || runtime?.error || (external ? 'Another process owns port 8640.' : '');
    get('[data-engine]').dataset.state = detail || (shared && shared.phase !== 'ready') ? 'attention' : 'normal';
    get('[data-state-title]').textContent = error || runtime?.error ? 'Basalt unavailable'
      : external ? 'Backend in use'
      : shared ? (shared.phase === 'ready' ? 'Model ready' : `Basalt ${shared.phase}`)
      : 'Basalt idle';
    get('[data-state-detail]').textContent = detail || (shared ? '127.0.0.1:8640' : 'Starts when you send a message or open a Pi terminal.');
    showData(get('[data-runtime-data]'), shared ? [
      ['Loaded profile', shared.profile],
      ...(shared.settings ? profileRows(shared.settings) : []),
    ] : []);
    const users = shared?.users ?? [];
    get('[data-processes]').hidden = users.length === 0;
    get('[data-users]').replaceChildren(...users.map(user => {
      const row = document.createElement('li');
      row.textContent = user;
      return row;
    }));
  }

  function selectedOption() {
    return catalog?.OPTIONS.find(item => item.value === profile.value + (context.checked ? '+context' : ''));
  }

  function renderGuidance() {
    const conflict = runtime?.localBackendShared?.profile && runtime.localBackendShared.profile !== profile.value && selectedOption();
    guidance.hidden = !conflict && !runtime?.localBackendBusy;
    guidance.textContent = conflict ? `Basalt is using ${runtime.localBackendShared.profile}. Close those Pi terminals before starting a different profile.`
      : 'Release port 8640 before starting Pi.';
  }

  function renderSettings() {
    const options = catalog?.OPTIONS ?? [];
    const availableProfiles = options.filter(item => item.localProfile && !item.localProfile.contextMode);
    const requested = draft.model.replace(/\+context$/, '');
    const selected = availableProfiles.find(item => item.value === requested)
      ?? availableProfiles.find(item => item.value === catalog?.DEFAULT)
      ?? availableProfiles[0];
    profile.replaceChildren(...(availableProfiles.length
      ? availableProfiles.map(item => new Option(item.value, item.value))
      : [new Option('No profiles available', '')]));
    profile.value = selected?.value ?? '';
    profile.disabled = !selected;
    const canUseContext = options.some(item => item.value === profile.value + '+context');
    context.checked = Boolean(canUseContext && draft.model.endsWith('+context'));
    context.disabled = !canUseContext;
    const active = selectedOption();
    const availableEfforts = active?.effort?.values ?? [];
    const defaultEffort = active?.effort?.default;
    effort.replaceChildren(new Option(defaultEffort ? `Default (${defaultEffort})` : 'Default', DEFAULT),
      ...availableEfforts.map(item => new Option(item.value[0].toUpperCase() + item.value.slice(1), item.value)));
    effort.value = availableEfforts.some(item => item.value === draft.effort) ? draft.effort : DEFAULT;
    effort.disabled = availableEfforts.length === 0;
    save.disabled = !active;
    showData(get('[data-plan]'), active?.localProfile ? profileRows(active.localProfile) : []);
    renderGuidance();
  }

  async function load(includeCatalog) {
    if (task || disposed) return;
    refresh.disabled = true;
    task = Promise.allSettled([host.providerStatus('pi'), includeCatalog ? host.providerModels('pi') : catalog]);
    try {
      const [status, models] = await task;
      if (disposed) return;
      if (status.status === 'fulfilled') runtime = status.value;
      if (models.status === 'fulfilled') catalog = models.value;
      renderStatus(status.status === 'rejected' ? String(status.reason?.message ?? status.reason) : '');
      if (includeCatalog) renderSettings();
      else renderGuidance();
    } finally {
      task = undefined;
      if (!disposed) refresh.disabled = false;
    }
  }

  function readForm() {
    return { model: profile.value + (context.checked ? '+context' : ''), effort: effort.value || DEFAULT };
  }

  function applyContext() {
    workbench.dataset.theme = host.context.theme;
    get('[data-history-area]').hidden = host.context.session?.provider !== 'pi';
    historyStatus.textContent = '';
  }

  profile.addEventListener('change', () => {
    const keepContext = context.checked && catalog.OPTIONS.some(item => item.value === profile.value + '+context');
    draft = { model: profile.value + (keepContext ? '+context' : ''), effort: effort.value };
    saved.textContent = '';
    renderSettings();
  });
  for (const control of [context, effort]) {
    control.addEventListener('change', () => {
      draft = readForm();
      saved.textContent = '';
      renderSettings();
    });
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!selectedOption()) return;
    draft = readForm();
    try {
      host.writeProviderDefaults('pi', draft);
      saved.textContent = 'Saved for new Pi sessions.';
    } catch (error) {
      saved.textContent = error.message || 'Could not save the launch settings.';
    }
  });
  refresh.addEventListener('click', () => void load(true));
  history.addEventListener('click', async () => {
    history.disabled = true;
    try {
      await host.downloadPiTranscript();
    } catch (error) {
      if (!disposed) historyStatus.textContent = error.message;
    } finally {
      if (!disposed) history.disabled = false;
    }
  });
  const unsubscribe = host.onContextChange(applyContext);
  const timer = setInterval(() => { if (!document.hidden) void load(false); }, 12000);
  mounts.set(container, () => { disposed = true; clearInterval(timer); unsubscribe(); });
  applyContext();
  void load(true);
}

export function unmount(container) {
  mounts.get(container)?.();
  mounts.delete(container);
}
