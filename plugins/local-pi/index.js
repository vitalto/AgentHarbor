const mounts = new WeakMap();

export function mount(container, host) {
  container.innerHTML = `
    <section class="mx-auto flex max-w-lg flex-col gap-4 p-5 text-foreground">
      <h2 class="text-lg font-semibold">Local Pi</h2>
      <p class="text-sm text-muted-foreground" role="status"></p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="rounded border border-border px-3 py-2" data-history hidden>Download Pi transcript</button>
        <button type="button" class="rounded border border-border px-3 py-2" data-refresh>Refresh</button>
      </div>
    </section>`;
  const status = container.querySelector('[role=status]');
  const refresh = container.querySelector('[data-refresh]');
  const history = container.querySelector('[data-history]');
  let disposed = false;
  let refreshId = 0;

  async function load() {
    const id = ++refreshId;
    status.textContent = 'Checking the Windows Pi launcherвЂ¦';
    refresh.disabled = true;
    history.hidden = true;
    const session = host.context.session;
    try {
      const runtime = await host.providerStatus('pi');
      if (disposed || id !== refreshId) return;
      const shared = runtime.localBackendShared;
      status.textContent = runtime.error || (runtime.localBackendBusy
        ? 'Port 8640 is in use by another backend or a standalone la session.'
        : shared
          ? 'Shared Basalt ' + shared.profile + ' В· ' + shared.phase + '. Connected: ' + shared.users.join(', ')
          : 'Basalt is idle.');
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
