import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, SessionLastReply } from '@/shared/types';

const NO_REPLY: SessionLastReply = { model: null, effort: null };

/** Supplies ChatInterface with reply metadata and Pi's current native effort. */
export function useSessionLastReply(provider: LLMProvider, sessionId: string | null, isProcessing: boolean, isActive = true) {
  // Keep the lookup tied to its source so a session or provider switch cannot show stale metadata.
  const [loadedReply, setLoadedReply] = useState<{
    provider: LLMProvider;
    sessionId: string;
    reply: SessionLastReply;
  } | null>(null);

  useEffect(() => {
    if (!sessionId || isProcessing || (provider === 'pi' && !isActive)) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let reply = NO_REPLY;
      try {
        const response = await api.providers.sessionLastReply(provider, sessionId);
        const body = (await response.json()) as { success?: boolean; data?: SessionLastReply };
        if (body.success && body.data) reply = body.data;
      } catch {
        // The current selection is still available while reply metadata is unavailable.
      }
      if (cancelled) return;
      setLoadedReply({ provider, sessionId, reply });
      if (provider === 'pi') timer = setTimeout(refresh, 5000);
    };
    const refresh = () => {
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(refresh, 5000);
        return;
      }
      void load();
    };
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [provider, sessionId, isProcessing, isActive]);

  return loadedReply?.sessionId === sessionId && loadedReply.provider === provider
    ? loadedReply.reply
    : NO_REPLY;
}
