import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useTheme } from '@/shared/context/ThemeContext';
import { api } from '@/shared/api';
import { usePlugins } from '@/modules/plugins/context/PluginsContext';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';

type PluginTabContentProps = {
  pluginName: string;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  onOpenSession?: (id: string) => void;
};

type PluginContext = {
  theme: 'dark' | 'light';
  // Plugin contract historically used `name` for the project identifier; we
  // keep that key and populate it from the DB `projectId` so external plugins
  // continue to receive a stable opaque id.
  project: { name: string; path: string } | null;
  session: { id: string; title: string; provider?: LLMProvider } | null;
};

function buildContext(
  isDarkMode: boolean,
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): PluginContext {
  return {
    theme: isDarkMode ? 'dark' : 'light',
    project: selectedProject
      ? {
        name: selectedProject.projectId,
        path: selectedProject.fullPath || selectedProject.path || '',
      }
      : null,
    session: selectedSession
      ? {
        id: selectedSession.id,
        provider: selectedSession.__provider,
        title: selectedSession.title || selectedSession.name || selectedSession.id,
      }
      : null,
  };
}

/** Rendered by the project-workspace module to host a plugin's own UI inside its workspace tab. */
export default function PluginTabContent({
  pluginName,
  selectedProject,
  selectedSession,
  onOpenSession,
}: PluginTabContentProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const { isDarkMode } = useTheme();
  const { plugins } = usePlugins();

  // Stable refs so effects don't need context values in their dep arrays
  const contextRef = useRef<PluginContext>(buildContext(isDarkMode, selectedProject, selectedSession));
  const contextCallbacksRef = useRef<Set<(ctx: PluginContext) => void>>(new Set());

  const openSessionRef = useRef(onOpenSession);
  openSessionRef.current = onOpenSession;
  const moduleRef = useRef<any>(null);

  const plugin = plugins.find(p => p.name === pluginName);

  // Keep contextRef current and notify the mounted plugin on every context change
  useEffect(() => {
    const ctx = buildContext(isDarkMode, selectedProject, selectedSession);
    contextRef.current = ctx;

    for (const cb of contextCallbacksRef.current) {
      try { cb(ctx); } catch { /* plugin error — ignore */ }
    }
  }, [isDarkMode, selectedProject, selectedSession]);

  useEffect(() => {
    // Drop any previous plugin's error before this load attempt starts, so a
    // stale overlay never covers a different (or successfully loaded) plugin.
    setLoadError(null);
    if (!containerRef.current || !plugin?.enabled) return;

    let active = true;
    const container = containerRef.current;
    const entryFile = plugin?.entry ?? 'index.js';
    const contextCallbacks = contextCallbacksRef.current;

    (async () => {
      try {
        // Fetch the plugin JS with auth headers (Cloudflare Worker requires auth on all routes).
        // Then import it via a Blob URL so the browser never makes an unauthenticated request.
        const res = await api.plugins.asset(pluginName, entryFile);
        if (!res.ok) throw new Error(`Failed to fetch plugin (HTTP ${res.status})`);
        const jsText = await res.text();
        const blob = new Blob([jsText], { type: 'application/javascript' });
        const blobUrl = URL.createObjectURL(blob);
        // @vite-ignore
        const mod = await import(/* @vite-ignore */ blobUrl).finally(() => URL.revokeObjectURL(blobUrl));
        if (!active || !containerRef.current) return;

        moduleRef.current = mod;

        // The host surface handed to the plugin module, distinct from the
        // app's own `api` client that backs `rpc` below.
        const pluginHostApi = {
          get context(): PluginContext { return contextRef.current; },

          onContextChange(cb: (ctx: PluginContext) => void): () => void {
            contextCallbacks.add(cb);
            return () => contextCallbacks.delete(cb);
          },

          async providerModels(provider: LLMProvider) {
            const response = await api.providers.models(provider);
            if (!response.ok) throw new Error('Cannot load provider models.');
            return (await response.json()).data.models;
          },

          async providerStatus(provider: LLMProvider) {
            const response = await api.providers.authStatus(provider);
            if (!response.ok) throw new Error('Cannot check provider availability.');
            return (await response.json()).data;
          },

          async launchSession(provider: LLMProvider, model: string) {
            const project = contextRef.current.project;
            if (!project || !openSessionRef.current) throw new Error('Select a project first.');
            const response = await api.providers.createSession({
              provider, projectPath: project.path, model, initialMessage: provider === 'pi' ? 'Pi ' + model : undefined,
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload.error?.message ?? payload.message ?? 'Cannot create the session.');
            openSessionRef.current(payload.data.sessionId);
          },

          async resumeSession(provider: LLMProvider, model: string) {
            const session = contextRef.current.session;
            if (session?.provider !== provider || !openSessionRef.current) throw new Error('Select a matching session.');
            const response = await api.providers.setSessionActiveModel(provider, session.id, model);
            const payload = await response.json();
            if (!response.ok) throw new Error(payload.error?.message ?? payload.message ?? 'Cannot select the profile.');
            openSessionRef.current(session.id);
          },

          async providerSessionStatus(provider: LLMProvider, sessionId: string) {
            const [selection, windows] = await Promise.all([
              api.providers.sessionActiveModel(provider, sessionId),
              api.providers.agentWindows(),
            ]);
            if (!selection.ok || !windows.ok) throw new Error('Cannot read the session status.');
            const active = (await windows.json()).data as Array<{ sessionId: string }>;
            const selected = (await selection.json()).data;
            return { model: selected.source === 'default' ? '' : selected.model, live: active.some(window => window.sessionId === sessionId) };
          },

          async downloadPiTranscript() {
            const session = contextRef.current.session;
            if (session?.provider !== 'pi') throw new Error('Select a Pi session.');
            const response = await api.providers.piTranscript(session.id);
            if (!response.ok) throw new Error('This session has no available Pi transcript.');
            const url = URL.createObjectURL(await response.blob());
            const link = document.createElement('a');
            link.href = url;
            link.download = session.id + '.pi.jsonl';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          },

          async stopSession() {
            const session = contextRef.current.session;
            if (!session) throw new Error('Select a session first.');
            const response = await api.providers.closeAgentWindow(session.id);
            if (!response.ok) {
              const payload = await response.json();
              throw new Error(payload.error?.message ?? payload.message ?? 'Cannot stop the terminal.');
            }
          },

          openSession() {
            const session = contextRef.current.session;
            if (session) openSessionRef.current?.(session.id);
          },

          async rpc(method: string, path: string, body?: unknown): Promise<unknown> {
            const res = await api.plugins.rpc(pluginName, method, path, body);
            if (!res.ok) throw new Error(`RPC error ${res.status}`);
            return res.json();
          },
        };

        await mod.mount?.(container, pluginHostApi);
        if (!active) {
          try { mod.unmount?.(container); } catch { /* ignore */ }
          moduleRef.current = null;
          return;
        }
      } catch (err) {
        if (!active) return;
        console.error(`[Plugin:${pluginName}] Failed to load:`, err);
        setLoadError(String(err));
      }
    })();

    return () => {
      active = false;
      try { moduleRef.current?.unmount?.(container); } catch { /* ignore */ }
      contextCallbacks.clear();
      moduleRef.current = null;
    };
  }, [pluginName, plugin?.entry, plugin?.enabled]); // re-mount when plugin or enabled state changes

  return (
    <div className="relative h-full w-full overflow-auto">
      <div ref={containerRef} className="h-full w-full overflow-auto" />
      {loadError && (
        <div className="absolute inset-0 p-4 text-[13px] text-red-600">
          {t('common:misc.pluginLoadFailed', { error: loadError })}
        </div>
      )}
    </div>
  );
}
