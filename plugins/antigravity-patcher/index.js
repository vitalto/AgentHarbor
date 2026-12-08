const STRINGS = {
  en: {
    title: 'Antigravity Patcher',
    subtitle: 'Turns off the local eligibility check in the Antigravity CLI.',
    cli: 'Antigravity CLI',
    script: 'Patcher script',
    python: 'Python',
    patch: 'Patch',
    restore: 'Restore',
    refresh: 'Refresh',
    settings: 'Settings',
    agyPath: 'agy.exe path (blank = detect automatically)',
    pythonPath: 'Python path (blank = python3)',
    save: 'Save',
    updateScript: 'Update script',
    patched: 'patched',
    unpatched: 'unpatched',
    notFound: 'not found',
    unknown: 'unknown',
    working: 'Working...',
    loaded: 'Ready',
    closeAgy: 'Close running agy windows before patching; the binary is locked while it runs.',
    saved: 'Settings saved.',
  },
  ru: {
    title: 'Antigravity Patcher',
    subtitle: 'Отключает локальную проверку доступности в Antigravity CLI.',
    cli: 'Antigravity CLI',
    script: 'Скрипт патчера',
    python: 'Python',
    patch: 'Пропатчить',
    restore: 'Восстановить',
    refresh: 'Обновить',
    settings: 'Настройки',
    agyPath: 'Путь к agy.exe (пусто = найти автоматически)',
    pythonPath: 'Путь к Python (пусто = python3)',
    save: 'Сохранить',
    updateScript: 'Обновить скрипт',
    patched: 'пропатчен',
    unpatched: 'не пропатчен',
    notFound: 'не найден',
    unknown: 'неизвестно',
    working: 'Выполняется...',
    loaded: 'Готово',
    closeAgy: 'Перед патчем закрой окна agy: пока процесс запущен, файл занят.',
    saved: 'Настройки сохранены.',
  },
};

const BADGE = {
  patched: 'ok',
  unpatched: 'warn',
  'not-found': 'muted',
  unknown: 'error',
};

const STYLES = `
.ap {
  --ap-gap: 1rem;
  min-height: 100%;
  padding: 1.25rem;
  color: hsl(var(--foreground));
  background: hsl(var(--background));
  font-size: 14px;
}
.ap *, .ap *::before, .ap *::after { box-sizing: border-box; }
.ap [hidden] { display: none !important; }
.ap button, .ap input { font: inherit; color: inherit; }
.ap :focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }

.ap-bar { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 1rem; }
.ap-title { font-size: 1.125rem; font-weight: 600; }
.ap-subtitle { color: hsl(var(--muted-foreground)); margin: 0 0 1rem; max-width: 46rem; }
.ap-spacer { flex: 1; }

.ap-badge {
  display: inline-flex; align-items: center; min-height: 1.5rem; padding: 0 0.5rem;
  border-radius: calc(var(--radius) - 2px); font-size: 12px; font-weight: 600;
  background: hsl(var(--muted)); color: hsl(var(--muted-foreground));
}
.ap-badge--ok { background: rgb(220 252 231); color: rgb(22 101 52); }
.ap-badge--warn { background: rgb(254 249 195); color: rgb(133 77 14); }
.ap-badge--muted { background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); }
.ap-badge--error { background: rgb(254 226 226); color: rgb(153 27 27); }
.dark .ap-badge--ok { background: rgba(22, 101, 52, 0.35); color: rgb(187 247 208); }
.dark .ap-badge--warn { background: rgba(133, 77, 14, 0.35); color: rgb(253 224 71); }
.dark .ap-badge--error { background: rgba(153, 27, 27, 0.35); color: rgb(252 165 165); }

.ap-card {
  max-width: 46rem; margin-bottom: var(--ap-gap); padding: 1rem;
  border: 1px solid hsl(var(--border)); border-radius: var(--radius);
  background: hsl(var(--background));
}
.ap-row { display: flex; gap: 0.75rem; align-items: baseline; padding: 0.25rem 0; flex-wrap: wrap; }
.ap-label { color: hsl(var(--muted-foreground)); min-width: 8.5rem; }
.ap-row code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
.ap-actions { display: flex; gap: 0.5rem; margin-top: 0.875rem; flex-wrap: wrap; }

.ap button {
  min-height: 2rem; padding: 0 0.75rem; border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px); background: hsl(var(--background)); cursor: pointer;
}
.ap button:hover:not(:disabled) { background: hsl(var(--muted)); }
.ap button:disabled { opacity: 0.55; cursor: default; }
.ap button.ap-primary { border-color: hsl(var(--primary, 221 83% 53%)); background: hsl(var(--primary, 221 83% 53%)); color: hsl(var(--primary-foreground, 0 0% 100%)); }
.ap button.ap-primary:hover:not(:disabled) { filter: brightness(1.05); }

.ap-hint { margin-top: 0.5rem; color: hsl(var(--muted-foreground)); font-size: 12px; }
.ap pre {
  margin: 0.75rem 0 0; padding: 0.75rem; max-height: 18rem; overflow: auto;
  border: 1px solid hsl(var(--border)); border-radius: calc(var(--radius) - 2px);
  background: hsl(var(--muted)); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; white-space: pre-wrap; word-break: break-word;
}
.ap-error { max-width: 46rem; padding: 0.75rem; border-radius: calc(var(--radius) - 2px); background: rgb(254 226 226); color: rgb(153 27 27); }
.dark .ap-error { background: rgba(153, 27, 27, 0.35); color: rgb(252 165 165); }

.ap details summary { cursor: pointer; font-weight: 600; margin-bottom: 0.5rem; }
.ap-field { display: block; margin: 0.5rem 0; }
.ap-field span { display: block; color: hsl(var(--muted-foreground)); font-size: 12px; margin-bottom: 0.25rem; }
.ap-field input {
  width: 100%; min-height: 2rem; padding: 0 0.5rem; border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px); background: hsl(var(--background));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px;
}
`;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

export function mount(container, hostApi) {
  const t = navigator.language?.toLowerCase().startsWith('ru') ? STRINGS.ru : STRINGS.en;
  const previous = container.querySelector('.ap');
  if (previous) previous.remove();

  const style = document.createElement('style');
  style.textContent = STYLES;

  const root = document.createElement('div');
  root.className = 'ap';
  root.innerHTML = `
    <div class="ap-bar">
      <div class="ap-title">${escapeHtml(t.title)}</div>
      <span class="ap-badge ap-badge--muted" data-role="badge">${escapeHtml(t.unknown)}</span>
      <span class="ap-spacer"></span>
      <button type="button" data-action="refresh">${escapeHtml(t.refresh)}</button>
    </div>
    <p class="ap-subtitle">${escapeHtml(t.subtitle)}</p>

    <div class="ap-card">
      <div class="ap-row"><span class="ap-label">${escapeHtml(t.cli)}</span><code data-role="agy">-</code></div>
      <div class="ap-row"><span class="ap-label">${escapeHtml(t.script)}</span><code data-role="script">-</code></div>
      <div class="ap-row"><span class="ap-label">${escapeHtml(t.python)}</span><code data-role="python">-</code></div>
      <div class="ap-actions">
        <button type="button" class="ap-primary" data-action="patch">${escapeHtml(t.patch)}</button>
        <button type="button" data-action="restore">${escapeHtml(t.restore)}</button>
      </div>
      <div class="ap-hint">${escapeHtml(t.closeAgy)}</div>
    </div>

    <details class="ap-card">
      <summary>${escapeHtml(t.settings)}</summary>
      <label class="ap-field"><span>${escapeHtml(t.agyPath)}</span><input data-field="agyPath" type="text" spellcheck="false" autocomplete="off" /></label>
      <label class="ap-field"><span>${escapeHtml(t.pythonPath)}</span><input data-field="pythonPath" type="text" spellcheck="false" autocomplete="off" /></label>
      <div class="ap-actions">
        <button type="button" data-action="save">${escapeHtml(t.save)}</button>
        <button type="button" data-action="updateScript">${escapeHtml(t.updateScript)}</button>
      </div>
    </details>

    <pre data-role="output" hidden></pre>
    <div class="ap-error" data-role="error" hidden></div>
  `;

  container.append(style, root);

  const badge = root.querySelector('[data-role="badge"]');
  const agy = root.querySelector('[data-role="agy"]');
  const script = root.querySelector('[data-role="script"]');
  const python = root.querySelector('[data-role="python"]');
  const output = root.querySelector('[data-role="output"]');
  const error = root.querySelector('[data-role="error"]');
  const agyInput = root.querySelector('[data-field="agyPath"]');
  const pythonInput = root.querySelector('[data-field="pythonPath"]');
  const buttons = [...root.querySelectorAll('button')];

  let busy = false;
  let currentState = 'unknown';

  const patchButton = root.querySelector('[data-action="patch"]');
  const restoreButton = root.querySelector('[data-action="restore"]');

  const statusLabel = (state) => ({
    patched: t.patched,
    unpatched: t.unpatched,
    'not-found': t.notFound,
    unknown: t.unknown,
  }[state] ?? t.unknown);

  const applyButtons = () => {
    buttons.forEach((button) => { button.disabled = busy; });
    if (busy) return;
    if (patchButton) patchButton.disabled = currentState === 'not-found';
    if (restoreButton) restoreButton.disabled = currentState !== 'patched';
  };

  const setBusy = (value, label) => {
    busy = value;
    applyButtons();
    if (value) {
      badge.className = 'ap-badge ap-badge--muted';
      badge.textContent = label || t.working;
    }
  };

  const showError = (message) => {
    error.hidden = !message;
    error.textContent = message || '';
  };

  const applyBadge = () => {
    badge.className = `ap-badge ap-badge--${BADGE[currentState] ?? 'error'}`;
    badge.textContent = statusLabel(currentState);
  };

  const render = (payload) => {
    if (payload?.error) {
      showError(payload.error);
      applyBadge();
      return;
    }
    showError('');
    currentState = payload.state?.state ?? 'unknown';
    applyBadge();
    agy.textContent = payload.agyPath || '-';
    script.textContent = payload.scriptPath ? `${payload.scriptPath}${payload.scriptInstalled ? '' : ` (${t.notFound})`}` : '-';
    python.textContent = payload.python || '-';
    agyInput.value = payload.configured?.agyPath ?? '';
    pythonInput.value = payload.configured?.pythonPath ?? '';
    output.hidden = !payload.output;
    output.textContent = payload.output || '';
    applyButtons();
  };

  const refresh = async () => {
    setBusy(true);
    try {
      const payload = await hostApi.rpc('GET', '/state');
      render(payload);
    } catch (err) {
      showError(String(err?.message ?? err));
      applyBadge();
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (action) => {
    setBusy(true, action === 'patch' ? t.patch : t.restore);
    try {
      const payload = await hostApi.rpc('POST', '/action', { action });
      if (payload?.error) {
        showError(payload.error);
        applyBadge();
        if (payload.output) {
          output.hidden = false;
          output.textContent = payload.output;
        }
      } else {
        render(payload);
      }
    } catch (err) {
      showError(String(err?.message ?? err));
    } finally {
      setBusy(false);
    }
  };

  root.addEventListener('click', async (event) => {
    const target = event.target.closest('button[data-action]');
    if (!target || busy) return;
    const action = target.dataset.action;
    if (action === 'refresh') return refresh();
    if (action === 'patch' || action === 'restore') return runAction(action);
    if (action === 'updateScript') {
      setBusy(true);
      try {
        const payload = await hostApi.rpc('POST', '/script');
        if (payload?.error) showError(payload.error);
        else await refresh();
      } catch (err) {
        showError(String(err?.message ?? err));
      } finally {
        setBusy(false);
      }
      return undefined;
    }
    if (action === 'save') {
      setBusy(true);
      try {
        const payload = await hostApi.rpc('PUT', '/config', {
          agyPath: agyInput.value,
          pythonPath: pythonInput.value,
        });
        if (payload?.error) showError(payload.error);
        else await refresh();
      } catch (err) {
        showError(String(err?.message ?? err));
      } finally {
        setBusy(false);
      }
      return undefined;
    }
    return undefined;
  });

  void refresh();
}

export function unmount(container) {
  container.replaceChildren();
}
