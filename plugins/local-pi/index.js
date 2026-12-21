const mounts = new WeakMap();

export function mount(container, host) {
  container.innerHTML = `
    <section class="mx-auto flex max-w-lg flex-col gap-4 p-5 text-foreground">
      <p class="break-words text-sm text-muted-foreground" role="status"></p>
      <p class="text-sm text-muted-foreground" data-settings hidden></p>
      <p class="text-sm text-muted-foreground">Choose the Basalt profile, Context Mode and effort in the Chat model picker.</p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="rounded border border-border px-3 py-2" data-history hidden>Download Pi transcript</button>
        <button type="button" class="rounded border border-border px-3 py-2" data-refresh>Refresh</button>
      </div>
    </section>`;
  const status = container.querySelector('[role=status]');
  const settings = container.querySelector('[data-settings]');
  const refresh = container.querySelector('[data-refresh]');
  const history = container.querySelector('[data-history]');
  let disposed = false;
  let refreshId = 0;

  async function load() {
    const id = ++refreshId;
    status.textContent = 'Checking the Windows Pi launcher...';
    refresh.disabled = true;
    history.hidden = true;
    settings.hidden = true;
    const session = host.context.session;
    try {
      const runtime = await host.providerStatus('pi');
      if (disposed || id !== refreshId) return;
      const shared = runtime.localBackendShared;
      status.textContent = runtime.error || (runtime.localBackendBusy
        ? 'Port 8640 is in use by another backend or a standalone la session.'
        : shared
          ? 'Shared Basalt ' + shared.profile + ' \u00b7 ' + shared.phase + '. Connected: ' + shared.users.join(', ')
          : 'Basalt is idle.');
      if (shared?.settings) {
        const { model, context, slots, lan } = shared.settings;
        settings.textContent = model + ' · ' + context.toLocaleString() + ' tokens · ' + slots
          + (slots === 1 ? ' slot' : ' slots') + (lan ? ' · 2 GPUs' : ' · 1 GPU');
        settings.hidden = false;
      }
      history.hidden = session?.provider !== 'pi';
    } catch (error) {
      if (!disposed && id === refreshId) status.textContent = error.message;
    } finally {
      if (!disposed && id === refreshId) refresh.disabled = false;
    }
  }

  async function download() {
    history.disabled = true;
    try {
      await host.downloadPiTranscript();
    } catch (error) {
      if (!disposed) status.textContent = error.message;
    } finally {
      history.disabled = false;
    }
  }

  refresh.addEventListener('click', load);
  history.addEventListener('click', download);
  const unsubscribe = host.onContextChange(load);
  mounts.set(container, () => { disposed = true; unsubscribe(); });
  void load();
}

export function unmount(container) {
  mounts.get(container)?.();
  mounts.delete(container);
}
