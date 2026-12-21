const mounts = new WeakMap();

export function mount(container, host) {
  container.innerHTML = `
    <section class="mx-auto flex max-w-lg flex-col gap-4 p-5 text-foreground">
      <h2 class="text-lg font-semibold">Local Pi</h2>
      <label class="flex flex-col gap-1">
        <span>Profile</span>
        <select class="rounded border border-border bg-background px-3 py-2" disabled>
          <option value="">Choose a profile</option>
        </select>
      </label>
      <label class="flex items-center gap-2"><input type="checkbox" disabled> Context Mode</label>
      <p class="text-sm text-muted-foreground" role="status"></p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="rounded border border-border px-3 py-2" data-start disabled>Start new Pi session</button>
        <button type="button" class="rounded border border-border px-3 py-2" data-resume hidden>Continue selected Pi session</button>
        <button type="button" class="rounded border border-border px-3 py-2" data-stop hidden>Stop Pi terminal</button>
        <button type="button" class="rounded border border-border px-3 py-2" data-history hidden>Download Pi transcript</button>
        <button type="button" class="rounded border border-border px-3 py-2" data-refresh>Refresh</button>
      </div>
    </section>`;
  const select = container.querySelector('select');
  const contextMode = container.querySelector('input');
  const status = container.querySelector('[role=status]');
  const start = container.querySelector('[data-start]');
  const resume = container.querySelector('[data-resume]');
  const stop = container.querySelector('[data-stop]');
  const refresh = container.querySelector('[data-refresh]');
  const history = container.querySelector('[data-history]');
  let disposed = false;
  let working = false;
  let available = new Set();
  let backendBusy = false;
  let sharedBackend;
  let currentModel = '';
  let live = false;
  let refreshId = 0;
  let hasProject = Boolean(host.context.project);
  const model = () => contextMode.checked ? select.value + '+context' : select.value;

  function render() {
    const selectedPi = host.context.session?.provider === 'pi';
    select.disabled = working || available.size === 0;
    contextMode.disabled = select.disabled || !available.has(select.value + '+context');
    if (contextMode.disabled && !working) contextMode.checked = false;
    const conflict = sharedBackend && sharedBackend.profile !== select.value;
    start.disabled = working || !hasProject || backendBusy || conflict || !available.has(model());
    resume.hidden = !selectedPi;
    resume.disabled = working || (!live && backendBusy) || (!currentModel && !available.has(model()));
    stop.hidden = !selectedPi || !live;
    stop.disabled = working;
    history.hidden = !selectedPi;
    history.disabled = working;
    refresh.disabled = working;
  }

  async function load() {
    const id = ++refreshId;
    working = true;
    status.textContent = 'Checking the Windows Pi launcher…';
    render();
    try {
      const session = host.context.session;
      const [catalog, runtime, selected] = await Promise.all([
        host.providerModels('pi'), host.providerStatus('pi'),
        session?.provider === 'pi' ? host.providerSessionStatus('pi', session.id) : null,
      ]);
      if (disposed || id !== refreshId) return;
      currentModel = selected?.model || '';
      live = Boolean(selected?.live);
      backendBusy = runtime.localBackendBusy;
      sharedBackend = runtime.localBackendShared;
      available = new Set(catalog.OPTIONS.map(option => option.value));
      const prior = select.value;
      select.replaceChildren(new Option('Choose a profile', ''));
      for (const option of catalog.OPTIONS) {
        if (!option.value.endsWith('+context')) select.add(new Option(option.label, option.value));
      }
      select.value = available.has(prior) ? prior : (sharedBackend?.profile || catalog.DEFAULT || '');
      status.textContent = runtime.error || (!hasProject ? 'Select a project to use Pi.'
        : backendBusy ? 'The local backend is busy. Stop the Pi terminal or other la session before starting another.'
        : sharedBackend ? 'Shared Basalt ' + sharedBackend.profile + ' · ' + sharedBackend.phase
          + '. Connected: ' + sharedBackend.users.join(', ')
        : currentModel ? 'Selected session profile: ' + currentModel + '. To change it, start a separate Pi session.'
        : 'Choose a profile to start. Saved sessions keep their own history.');
    } catch (error) {
      if (disposed || id !== refreshId) return;
      available.clear();
      status.textContent = error.message;
    } finally {
      if (!disposed && id === refreshId) {
        working = false;
        render();
      }
    }
  }

  async function act(message, action) {
    working = true;
    status.textContent = message;
    render();
    try {
      await action();
      if (!disposed) await load();
    } catch (error) {
      if (disposed) return;
      status.textContent = error.message;
      working = false;
      render();
    }
  }

  select.addEventListener('change', render);
  contextMode.addEventListener('change', render);
  refresh.addEventListener('click', load);
  history.addEventListener('click', () => act('Reading Pi history…', () => host.downloadPiTranscript()));
  start.addEventListener('click', () => act('Creating the Pi session…', () => host.launchSession('pi', model())));
  resume.addEventListener('click', () => act('Opening the Pi terminal…', () =>
    currentModel ? host.openSession() : host.resumeSession('pi', model())));
  stop.addEventListener('click', () => act('Stopping the Pi terminal…', () => host.stopSession()));
  const unsubscribe = host.onContextChange(context => {
    hasProject = Boolean(context.project);
    void load();
  });
  mounts.set(container, () => { disposed = true; unsubscribe(); });
  void load();
}

export function unmount(container) {
  mounts.get(container)?.();
  mounts.delete(container);
}
