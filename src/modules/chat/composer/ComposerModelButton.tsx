import { memo } from 'react';
import { CpuIcon } from 'lucide-react';

import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import { formatAnsweringModelLabel } from '@/modules/chat/utils/modelLabel';
import type { LLMProvider, SessionLastReply } from '@/shared/types';

type ComposerModelButtonProps = {
  provider: LLMProvider;
  lastReply: SessionLastReply;
  /** The model choice is the catalog default, which leaves the pick to Claude. */
  followsClaudeModel: boolean;
  selectedModelLabel: string;
  selectedEffort: string;
  catalogEffort?: string;
  onClick: () => void;
};

/**
 * Rendered by chat's ChatComposer: the model and effort the next message goes
 * out with, opening the /models picker on click. A "default" choice leaves the
 * pick to Claude's own settings, so the button shows what the last reply
 * actually ran with instead of the word "default".
 */
function ComposerModelButton({
  provider,
  lastReply,
  followsClaudeModel,
  selectedModelLabel,
  selectedEffort,
  catalogEffort,
  onClick,
}: ComposerModelButtonProps) {
  const followsClaudeEffort = selectedEffort === DEFAULT_EFFORT_VALUE;
  const modelText = followsClaudeModel && provider !== 'opencode'
    ? formatAnsweringModelLabel(lastReply.model ?? undefined) ?? selectedModelLabel
    : selectedModelLabel;
  const piDefault = lastReply.liveEffort === undefined ? catalogEffort : lastReply.liveEffort;
  let effortText = followsClaudeEffort ? (provider === 'opencode' ? null : lastReply.effort) : selectedEffort;
  if (provider === 'pi') {
    const level = followsClaudeEffort ? piDefault : selectedEffort;
    effortText = level ? `Effort ${level}${followsClaudeEffort ? ' (Default)' : ''}` : 'Effort Default';
  }
  const lastReplyText = lastReply.model
    ? `Last reply: ${lastReply.model}${lastReply.effort ? `, ${lastReply.effort} effort` : ''}.`
    : 'No reply yet.';

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="composer-model-button"
      className="inline-flex h-8 min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      title={`Change model and reasoning effort. ${provider === 'pi' ? effortText : lastReplyText}`}
      aria-label="Change model and reasoning effort"
      aria-description={provider === 'pi' ? effortText ?? undefined : undefined}
    >
      <CpuIcon className="h-3.5 w-3.5 shrink-0 text-primary" />
      <span className="truncate font-medium text-foreground">{modelText}</span>
      {effortText && <span className="shrink-0">· {effortText}</span>}
    </button>
  );
}

export default memo(ComposerModelButton);
