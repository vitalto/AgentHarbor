import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon, MessageCircleQuestion } from 'lucide-react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useNavigate } from 'react-router-dom';

import { LLM_PROVIDER_NAMES } from '@/shared/constants';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useAgentWindows } from '@/shared/hooks/useAgentWindows';
import { useTuiSessionState } from '@/modules/chat/hooks/useTuiSessionState';
import { useReportViewedChat } from '@/modules/chat/hooks/useReportViewedChat';
import OutsideTmuxNotice from '@/modules/chat/composer/OutsideTmuxNotice';
import SessionAgentsPanel from '@/modules/chat/composer/SessionAgentsPanel';
import SessionProcessesPanel from '@/modules/chat/composer/SessionProcessesPanel';
import { CodexQuestionHistory } from '@/modules/chat/composer/CodexQuestionHistory';
import { readComposerActivity } from '@/modules/chat/utils/backgroundTasks';
import PermissionModePicker from '@/modules/chat/composer/PermissionModePicker';
import ComposerModelButton from '@/modules/chat/composer/ComposerModelButton';
import type { QuestionStep, TuiKey } from '@/modules/chat/utils/tuiPrompt';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { api } from '@/shared/api';
import type {
  ChatMessage,
  OpenCodeAttachmentAttempt,
  Project,
  ProjectSession,
  SessionEstablishedContext,
  SessionNavigationOptions,
} from '@/shared/types';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useSessionLastReply } from '@/modules/chat/hooks/useSessionLastReply';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onOpenTerminal?: (sessionId?: string) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
};

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onOpenTerminal,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  sendByCtrlEnter,
  externalMessageUpdate,
  newSessionTrigger,
}: ChatInterfaceProps) {
  const { subscribe, isConnected } = useWebSocket();
  const { handleTuiEvent, getTuiState } = useTuiSessionState();
  const { findWindow, moveToTmux, clearConversation } = useAgentWindows();
  const navigate = useNavigate();
  // Tracks the explicit Pi launch while the standard session gateway allocates an id.
  const [piLaunch, setPiLaunch] = useState('idle');
  // Set when a send was held back because the session runs outside tmux; cleared once it is moved or sent.
  const [hasMessageAwaitingMove, setHasMessageAwaitingMove] = useState(false);
  const sendAfterMoveRef = useRef(false);
  const { t } = useTranslation('chat');
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  const sessionStore = useSessionStore();
  // The composer and both subscription paths share the exact file-bearing inputs this browser is awaiting.
  const attachmentAttempts = useRef(new Map<string, OpenCodeAttachmentAttempt>());
  const streamTimerRef = useRef<number | null>(null);
  const accumulatedStreamRef = useRef('');
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());

  const requestChatActivity = useCallback((sessionId: string) => {
    statusCheckSentAtRef.current.set(sessionId, Date.now());
    const ids = [...attachmentAttempts.current].filter(([, attempt]) => attempt.sessionId === sessionId).map(([id]) => id);
    // Each inquiry is bounded. Only the first also requests transcript replay.
    for (let offset = 0; offset === 0 || offset < ids.length; offset += 64) {
      const lastSeq = offset ? Number.MAX_SAFE_INTEGER : lastSeqRef.current.get(sessionId) ?? 0;
      sendMessage({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq, pendingInputIds: ids.slice(offset, offset + 64) }] });
    }
  }, [sendMessage]);

  const resetStreamingState = useCallback(() => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    accumulatedStreamRef.current = '';
  }, []);

  const {
    provider,
    setProvider,
    providerModels,
    setStoredProviderModel,
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    cyclePermissionMode,
    availablePermissionModes,
    selectPermissionMode,
    refreshSelection,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
  } = useChatProviderState({
    isActive, selectedSession,
    selectedProject,
  });

  const {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    loadAllMessages,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleScroll,
    requestLatestMessages,
  } = useChatSessionState({
    subscribeSession: requestChatActivity,
    isActive,
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    onSessionIdle,
    resetStreamingState,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore,
  });

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const viewedSessionId = selectedSession?.id || currentSessionId || null;
  const viewedAgent = findWindow(viewedSessionId);
  const hasLiveWindow = viewedAgent?.location === 'tmux';

  const {
    input,
    setInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    fileErrors,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    settleAttachmentInput,
    handleSubmit,
    queuedDraft,
    editQueuedDraft,
    deleteQueuedDraft,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    showModelsModal,
    editingAnchorId,
    prepareQuestionReply,
    beginEditMessage,
  } = useChatComposerState({
    pendingAttachmentAttempts: attachmentAttempts.current,
    sendWhileBusy: hasLiveWindow,
    beforeSend: (content) => {
      const agent = findWindow(selectedSession?.id || currentSessionId);
      if (content.trim() === '/clear' && agent?.location === 'tmux') {
        // Same as the header's clear button: the chat follows the window into its new conversation.
        void clearConversation(agent.sessionId)
          .then((newSessionId) => {
            handleClearInput();
            navigate(`/session/${newSessionId}`);
          })
          .catch((error: unknown) => console.error('[AgentHarbor] /clear failed', error));
        return false;
      }
      if (sendAfterMoveRef.current || !agent || agent.location === 'tmux') {
        sendAfterMoveRef.current = false;
        return true;
      }
      setHasMessageAwaitingMove(true);
      return false;
    },
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    canAbortSession,
    tokenBudget,
    sendMessage,
    sendByCtrlEnter,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    setPendingPermissionRequests,
    resolvePermissionModeForProvider,
  });

  const modelSessionId = currentSessionId || selectedSession?.id || null;
  const lastReply = useSessionLastReply(provider, modelSessionId, isProcessing);

  // On reconnect, sync the persisted tail and re-subscribe for native
  // activity and live events that arrived while this socket was offline.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    await requestLatestMessages(selectedSession.id, isActive);
    requestChatActivity(selectedSession.id);
  }, [isActive, requestLatestMessages, selectedProject, selectedSession, requestChatActivity]);

  useReportViewedChat({ sendMessage, viewedSessionId, isActive, isConnected });
  const viewedTui = getTuiState(viewedSessionId);
  const viewedOutsideTmux = viewedAgent && (viewedAgent.location !== 'tmux' || viewedAgent.duplicateProcesses) ? viewedAgent : null;
  useEffect(() => {
    setHasMessageAwaitingMove(false);
  }, [viewedSessionId]);
  const chooseTuiOption = useCallback((optionIndex: number, freeText?: string) => {
    if (viewedSessionId) {
      sendMessage({ type: 'chat.tui-keys', sessionId: viewedSessionId, optionIndex, freeText, codexQuestionId: viewedTui.prompt?.codexQuestionId, openCodeDialogId: viewedTui.prompt?.openCodeDialogId });
    }
  }, [sendMessage, viewedSessionId, viewedTui.prompt?.codexQuestionId, viewedTui.prompt?.openCodeDialogId]);
  const focusCodexQuestions = (questionView: 'open' | 'back') => {
    if (viewedSessionId) sendMessage({ type: 'chat.tui-keys', sessionId: viewedSessionId, questionView });
  };
  const pressTuiKey = useCallback((key: TuiKey) => {
    if (viewedSessionId) {
      sendMessage({ type: 'chat.tui-keys', sessionId: viewedSessionId, keys: [key] });
    }
  }, [sendMessage, viewedSessionId]);
  const switchTuiQuestion = useCallback((questionStep: QuestionStep) => {
    if (viewedSessionId) {
      sendMessage({ type: 'chat.tui-keys', sessionId: viewedSessionId, questionStep });
    }
  }, [sendMessage, viewedSessionId]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimerRef,
    accumulatedStreamRef,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect: handleWebSocketReconnect,
    onInputRefused: requestChatActivity,
    onAttachmentInputResult: settleAttachmentInput,
    requestLatestMessages,
    sessionStore,
    onTuiEvent: handleTuiEvent,
  });

  // Lets other modules (the quick settings Commands tab) hand text to the
  // composer: append it after a separating space, then focus the textarea with
  // the caret at the end once React has rendered the new value.
  const insertComposerText = useCallback((text: string) => {
    setInput((previous) => {
      const separator = previous && !/\s$/.test(previous) ? ' ' : '';
      return `${previous}${separator}${text}`;
    });
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const caretPosition = textarea.value.length;
      textarea.setSelectionRange(caretPosition, caretPosition);
    });
  }, [setInput, textareaRef]);

  usePaletteOpsRegister({ insertComposerText });

  const hasTuiPrompt = Boolean(viewedTui.prompt);
  const canCancelTuiPrompt = hasTuiPrompt && !viewedTui.prompt?.codexQuestionId && !viewedTui.prompt?.openCodeDialogId;
  useEffect(() => {
    if (!isActive || !canCancelTuiPrompt) return;
    const handlePromptEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      pressTuiKey('Escape');
    };
    document.addEventListener('keydown', handlePromptEscape);
    return () => document.removeEventListener('keydown', handlePromptEscape);
  }, [isActive, canCancelTuiPrompt, pressTuiKey]);

  useEffect(() => {
    if (!isActive || !canAbortSession || hasTuiPrompt) {
      return;
    }

    const handleGlobalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
        return;
      }

      event.preventDefault();
      handleAbortSession();
    };

    document.addEventListener('keydown', handleGlobalEscape, { capture: true });
    return () => {
      document.removeEventListener('keydown', handleGlobalEscape, { capture: true });
    };
  }, [isActive, canAbortSession, handleAbortSession, hasTuiPrompt]);

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  /**
   * Branches the conversation into a new session that ends at this message,
   * then opens it. The session being viewed is left exactly as it was.
   */
  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.transcriptAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { upToAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.message || `HTTP ${response.status}`);
      }
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      console.error('Error forking session:', error);
    }
  }, [onNavigateToSession, selectedSession?.id]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
  }), [pendingPermissionRequests, handlePermissionDecision]);

  // Lets markdown image paths in the transcript resolve against this project.
  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  const canReplyToQuestions = isActive && currentSessionId === viewedSessionId && !viewedTui.prompt && !editingAnchorId;
  const transcriptSessionValue = useMemo(() => ({
    sessionId: currentSessionId,
    prepareQuestionReply: canReplyToQuestions ? prepareQuestionReply : undefined,
  }), [currentSessionId, canReplyToQuestions, prepareQuestionReply]);

  // Mirrors ChatComposer's own visibility check so the message pane can
  // reserve enough bottom space to keep the floating status tab from
  // overlapping the last message.
  const composerActivity = readComposerActivity(sessionActivity);
  const hasActivityIndicator = Boolean(composerActivity && !viewedTui.prompt);

  const selectedProviderLabel = LLM_PROVIDER_NAMES[provider];

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }


  return (
    <PermissionContext.Provider value={permissionContextValue}>
      <div className="flex h-full min-h-0 flex-col">
        <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
          <TranscriptSessionContext.Provider value={transcriptSessionValue}>
            <ChatMessagesPane
              scrollContainerRef={scrollContainerRef}
              // Not redundant with the `scroll` listener. A first page is 20 rows,
              // tool results fold into their calls, and the "load earlier" link is
              // hidden while more pages exist — so a short transcript is often not
              // scrollable at all and never emits `scroll`. Wheel and touch are
              // then the only way to reach the top pager or the "load all" overlay.
              onWheel={handleScroll}
              onTouchMove={handleScroll}
              isLoadingSessionMessages={isLoadingSessionMessages}
              isProcessing={isProcessing}
              hasActivityIndicator={hasActivityIndicator}
              chatMessages={chatMessages}
              selectedSession={selectedSession}
              currentSessionId={currentSessionId}
              provider={provider}
              setProvider={setProvider}
              textareaRef={textareaRef}
              providerModels={providerModels}
              setProviderModel={setStoredProviderModel}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              providerModelsLoading={providerModelsLoading}
              isLoadingMoreMessages={isLoadingMoreMessages}
              hasMoreMessages={hasMoreMessages}
              totalMessages={totalMessages}
              sessionMessagesCount={chatMessages.length}
              visibleMessageCount={visibleMessageCount}
              visibleMessages={visibleMessages}
              loadEarlierMessages={loadEarlierMessages}
              loadAllMessages={loadAllMessages}
              allMessagesLoaded={allMessagesLoaded}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              showLoadAllOverlay={showLoadAllOverlay}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={handleGrantToolPermission}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              // Editing replaces the turn and everything after it, so it is only
              // offered when the session is idle — a half-truncated transcript with
              // a live stream writing into it is not recoverable.
              onEditMessage={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
              onForkFromMessage={supportsSessionForking ? handleForkFromMessage : undefined}
              onLoadFullTranscript={loadFullTranscript}
            />
          </TranscriptSessionContext.Provider>
        </MarkdownWorkspaceContext.Provider>

        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          {/* The composer's activity pill ("Brewing… / Stop") floats above it; keep these panels clear of it. */}
          <div className={hasActivityIndicator ? 'mb-9' : undefined}>
          {viewedSessionId && provider === 'codex' && !viewedTui.prompt && (
            <TranscriptSessionContext.Provider value={transcriptSessionValue}>
              <CodexQuestionHistory key={viewedSessionId} sessionId={viewedSessionId}
                saved={sessionStore.getSessionSlot(viewedSessionId)?.codexQuestionMessages} live={chatMessages} />
            </TranscriptSessionContext.Provider>
          )}
          {Boolean(viewedAgent?.pendingQuestionCount) && !viewedTui.prompt && (
            <button type="button" onClick={() => focusCodexQuestions('open')} disabled={!isConnected}
              className="mx-auto mb-1 flex max-w-full items-center gap-2 rounded-lg border border-primary/40 bg-card px-3 py-2 text-sm font-medium text-primary hover:bg-accent disabled:opacity-50">
              <MessageCircleQuestion size={16} aria-hidden />
              {t('interaction.openQuestions', { count: viewedAgent?.pendingQuestionCount })}
            </button>
          )}
          {viewedSessionId && (
            <SessionProcessesPanel key={`processes:${viewedSessionId}`} sessionId={viewedSessionId} refreshKey={chatMessages.length} />
          )}

          {viewedSessionId && (
            <SessionAgentsPanel
              key={`agents:${viewedSessionId}`}
              sessionId={viewedSessionId}
              onFileOpen={onFileOpen}
              createDiff={createDiff}
              selectedProject={selectedProject}
            />
          )}

          {viewedOutsideTmux && viewedSessionId && (
            <OutsideTmuxNotice
              agent={viewedOutsideTmux}
              hasPendingMessage={hasMessageAwaitingMove}
              onMove={async (options) => {
                await moveToTmux(viewedSessionId, options);
                setHasMessageAwaitingMove(false);
              }}
              onMoveAndSend={async (options) => {
                await moveToTmux(viewedSessionId, options);
                setHasMessageAwaitingMove(false);
                sendAfterMoveRef.current = true;
                handleSubmit({ preventDefault: () => undefined } as Parameters<typeof handleSubmit>[0]);
              }}
            />
          )}
          </div>

          {provider === 'pi' ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border p-3">
              <button type="button" className="rounded border border-border px-3 py-1.5" disabled={piLaunch === 'starting'}
                onClick={async () => {
                  if (viewedSessionId) { onOpenTerminal?.(viewedSessionId); return; }
                  if (!selectedProject || !onOpenTerminal) return;
                  setPiLaunch('starting');
                  try {
                    const model = currentProviderModel || providerModelCatalog.pi?.DEFAULT;
                    const projectPath = selectedProject.fullPath || selectedProject.path || '';
                    const response = await api.providers.createSession({
                      provider: 'pi', projectPath, model, initialMessage: 'Pi ' + (model || 'Agent'),
                    });
                    const payload = await response.json();
                    if (!response.ok || !payload.data?.sessionId) throw Error(payload.error?.message || 'Cannot create Pi session.');
                    const terminal = await api.providers.openAgentWindow(payload.data.sessionId);
                    if (!terminal.ok) {
                      const details = await terminal.json();
                      throw Error(details.error?.message || 'Cannot open Pi terminal.');
                    }
                    setPiLaunch('idle');
                    onOpenTerminal(payload.data.sessionId);
                  } catch (error) {
                    setPiLaunch(error instanceof Error ? error.message : 'Cannot open Pi terminal.');
                  }
                }}>{piLaunch === 'starting' ? 'Starting Pi…' : viewedSessionId ? 'Open Pi terminal' : 'Start Pi terminal'}</button>
              {!viewedSessionId && <button type="button" className="rounded border border-border px-3 py-1.5" onClick={showModelsModal}>
                {currentProviderModel || 'Choose Pi profile'}
              </button>}
              {piLaunch !== 'idle' && piLaunch !== 'starting' && <span role="alert">{piLaunch}</span>}
            </div>
          ) : <ChatComposer
          tuiPrompt={viewedTui.prompt}
          onCloseCodexQuestion={() => focusCodexQuestions('back')}
          onOpenTerminal={() => onOpenTerminal?.()}
          tuiAutoAnswerAt={viewedTui.autoAnswerAt}
          onTuiChoose={chooseTuiOption}
          onTuiKey={pressTuiKey}
          onTuiQuestionStep={switchTuiQuestion}
          hasLiveWindow={hasLiveWindow}
          permissionModeControl={viewedSessionId && (provider === 'opencode' || (provider === 'claude' || provider === 'antigravity') && hasLiveWindow)
            ? <PermissionModePicker key={viewedSessionId} isActive={provider !== 'opencode' || isActive} provider={provider} sessionId={viewedSessionId} onApplied={provider === 'opencode' ? refreshSelection : undefined} />
            : provider === 'opencode' && availablePermissionModes.length > 1
              ? <select aria-label="OpenCode agent" className="rounded border border-border bg-background px-1 py-0.5 text-xs" value={permissionMode}
                  onChange={event => selectPermissionMode(availablePermissionModes.find(mode => mode === event.target.value) ?? 'default')}>
                  {availablePermissionModes.map(mode => <option key={mode} value={mode}>{mode === 'default' ? 'OpenCode default' : mode}</option>)}
                </select>
              : null}
          activity={composerActivity}
          isLoading={isProcessing}
          onAbortSession={handleAbortSession}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          modelControl={(
            <ComposerModelButton
              provider={provider}
              lastReply={lastReply}
              followsClaudeModel={currentProviderModel === (providerModelCatalog[provider]?.DEFAULT ?? 'default')}
              selectedModelLabel={providerModelCatalog[provider]?.OPTIONS.find((option) => option.value === currentProviderModel)?.label ?? currentProviderModel}
              selectedEffort={currentProviderEffort}
              onClick={showModelsModal}
            />
          )}
          slashCommandsCount={slashCommandsCount}
          onToggleCommandMenu={handleToggleCommandMenu}
          hasInput={Boolean(input.trim())}
          onClearInput={handleClearInput}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          queuedDraft={queuedDraft}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          attachedFiles={attachedFiles}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          fileErrors={fileErrors}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
        />}
        </div>
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        providerModelsLoading={providerModelsLoading}
        lastReply={lastReply}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={modelSessionId}
        onSelectProviderModel={selectProviderModel}
        activeProviderEffort={currentProviderEffort}
        onSelectProviderEffort={selectProviderEffort}
      />
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
