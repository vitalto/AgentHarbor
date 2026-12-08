import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, SessionLastReply } from '@/shared/types';

const NO_REPLY: SessionLastReply = { model: null, effort: null };

/** Supplies ChatInterface's model button and picker with one background lookup per completed turn. */
export function useSessionLastReply(provider: LLMProvider, sessionId: string | null, isProcessing: boolean) {
  // Keep the lookup tied to its source so a session or provider switch cannot show stale metadata.
  const [loadedReply, setLoadedReply] = useState<{
    provider: LLMProvider;
    sessionId: string;
    reply: SessionLastReply;
  } | null>(null);

  useEffect(() => {
    if (!sessionId || isProcessing) return;

    let cancelled = false;
    void (async () => {
      let reply = NO_REPLY;
      try {
        const response = await api.providers.sessionLastReply(provider, sessionId);
        const body = (await response.json()) as { success?: boolean; data?: SessionLastReply };
        if (body.success && body.data) reply = body.data;
      } catch {
        // The current selection is still available while reply metadata is unavailable.
      }
      if (!cancelled) setLoadedReply({ provider, sessionId, reply });
    })();
    return () => { cancelled = true; };
  }, [provider, sessionId, isProcessing]);

  return loadedReply?.sessionId === sessionId && loadedReply.provider === provider
    ? loadedReply.reply
    : NO_REPLY;
}
