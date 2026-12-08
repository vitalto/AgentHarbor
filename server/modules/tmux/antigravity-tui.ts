import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  getAntigravityTelemetryDir,
  pasteAntigravityText,
} from '@/modules/tmux/antigravity-cli.js';
import { tmuxService } from '@/modules/tmux/tmux.service.js';
import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

export type AntigravityTelemetrySnapshot = {
  cwd?: string;
  session_id?: string;
  conversation_id?: string;
  conversation_title?: string;
  transcript_path?: string;
  model?: {
    id?: string;
    display_name?: string;
    effort?: string;
  } | null;
  context_window?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    used_percentage?: number;
    remaining_percentage?: number;
    current_usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    } | null;
  } | null;
  agent_state?: string;
  cycle_mode?: string;
  subagents?: Array<{ name?: string; role?: string; status?: string }>;
  pending_input_count?: number;
  tool_confirmation_pending?: boolean;
  task_count?: number;
  email?: string;
  plan_tier?: string;
  version?: string;
  paneId?: string;
  appSessionId?: string;
  updatedAt?: number;
};

export type AntigravityActivity = 'idle' | 'working' | 'waiting';

export type AntigravityParsedPrompt = {
  kind: 'permission' | 'trust' | 'question' | 'review';
  question: string;
  options: Array<{ index: number; label: string; selected: boolean }>;
  unreadable?: boolean;
};

const writingPanes = new Set<string>();

/** Reports whether AgentHarbor is currently typing into an Antigravity pane. Used by idle-reaper. */
export function isWritingAntigravityInput(paneId: string): boolean {
  return writingPanes.has(paneId);
}

/** Reads a single Antigravity pane telemetry JSON snapshot. Used by the tmux window driver and runtime. */
export async function readAntigravityTelemetry(filePath: string): Promise<AntigravityTelemetrySnapshot | null> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = readObjectRecord(JSON.parse(raw));
    return parsed as AntigravityTelemetrySnapshot | null;
  } catch {
    return null;
  }
}

/** Lists all telemetry snapshots stored under `AH_STATE_DIR/antigravity-panes`. Used by antigravity-windows.service. */
export async function listAntigravityTelemetrySnapshots(
  stateDir?: string,
): Promise<Array<{ filePath: string; snapshot: AntigravityTelemetrySnapshot }>> {
  const dir = getAntigravityTelemetryDir(stateDir);
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const results: Array<{ filePath: string; snapshot: AntigravityTelemetrySnapshot }> = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    const snapshot = await readAntigravityTelemetry(filePath);
    if (snapshot) {
      results.push({ filePath, snapshot });
    }
  }
  return results;
}

/** Maps Antigravity's `agent_state` + `tool_confirmation_pending` to AgentHarbor's tri-state activity. */
export function deriveAntigravityActivity(snapshot: AntigravityTelemetrySnapshot | null): AntigravityActivity {
  if (!snapshot) return 'idle';
  if (snapshot.tool_confirmation_pending || snapshot.agent_state === 'reviewing' || snapshot.agent_state === 'authenticating') {
    return 'waiting';
  }
  if (snapshot.agent_state === 'working' || snapshot.agent_state === 'tool_use' || snapshot.agent_state === 'initializing') {
    return 'working';
  }
  return 'idle';
}

/** Maps Antigravity's `cycle_mode` to AgentHarbor's shared permission mode id. */
export function mapAntigravityCycleModeToPermissionMode(cycleMode?: string): 'default' | 'acceptEdits' | 'auto' | 'plan' {
  switch ((cycleMode ?? '').trim().toLowerCase()) {
    case 'accept-edits':
      return 'acceptEdits';
    case 'auto':
      return 'auto';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

/** Maps AgentHarbor's shared permission mode id to Antigravity's `--mode` CLI flag value. */
export function mapPermissionModeToAntigravityFlag(mode?: string): string | undefined {
  switch ((mode ?? '').trim()) {
    case 'acceptEdits':
    case 'accept-edits':
      return 'accept-edits';
    case 'auto':
      return 'auto';
    case 'plan':
      return 'plan';
    default:
      return undefined;
  }
}

/**
 * Parses numbered confirmation, folder-trust, or review menus from captured Antigravity pane text.
 * Used by the Antigravity runtime monitor to surface clickable `tui_prompt` dialogs in chat.
 */
export function parseAntigravityTuiPrompt(
  screenText: string,
  telemetry: AntigravityTelemetrySnapshot | null,
): AntigravityParsedPrompt | null {
  const lines = screenText.split(/\r?\n/).map((line) => line.trimEnd());
  const options: Array<{ index: number; label: string; selected: boolean }> = [];
  let firstOptionLine = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s*([>›❯])?\s*(\d+)\.\s+(.+?)\s*$/.exec(lines[i]);
    if (match) {
      if (firstOptionLine === -1) firstOptionLine = i;
      options.push({
        index: Number(match[2]),
        label: match[3].trim(),
        selected: Boolean(match[1]),
      });
    }
  }

  const isTrust = /trust\s+this\s+(?:workspace|folder)|do\s+you\s+trust/i.test(screenText);
  const isWaiting = Boolean(
    telemetry?.tool_confirmation_pending
    || telemetry?.agent_state === 'reviewing'
    || isTrust,
  );

  if (!isWaiting && options.length === 0) return null;

  let question = '';
  if (firstOptionLine > 0) {
    for (let i = firstOptionLine - 1; i >= Math.max(0, firstOptionLine - 6); i -= 1) {
      const candidate = lines[i].trim();
      if (candidate && !/^[─━═-]+$/.test(candidate)) {
        question = candidate;
        break;
      }
    }
  }

  if (options.length === 0) {
    if (!isWaiting) return null;
    return {
      kind: telemetry?.agent_state === 'reviewing' ? 'review' : 'permission',
      question: question || 'Antigravity is waiting for confirmation in Terminal.',
      options: [],
      unreadable: true,
    };
  }

  const kind: AntigravityParsedPrompt['kind'] = isTrust
    ? 'trust'
    : telemetry?.agent_state === 'reviewing'
      ? 'review'
      : telemetry?.tool_confirmation_pending
        ? 'permission'
        : 'question';

  return {
    kind,
    question: question || (isTrust ? 'Trust this workspace?' : 'Confirm action'),
    options,
  };
}

/** Formats attachment paths as `@path` mentions prefixed to the prompt text. */
export function formatAntigravityPromptWithAttachments(text: string, attachmentPaths: string[]): string {
  const mentions = attachmentPaths
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (/\s/.test(p) ? `@"${p}"` : `@${p}`));
  if (mentions.length === 0) return text;
  const body = text.trim();
  return body ? `${mentions.join(' ')}\n${body}` : mentions.join(' ');
}

/**
 * Pastes a user prompt (and optional attachment paths) into an Antigravity tmux pane and submits it.
 * Used by the Antigravity runtime and retry services.
 */
export async function typeAntigravityInput(
  paneId: string,
  text: string,
  attachmentPaths: string[] = [],
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  if (options.signal?.aborted) throw new Error('Antigravity input aborted before paste.');
  const payload = formatAntigravityPromptWithAttachments(text, attachmentPaths);
  writingPanes.add(paneId);
  try {
    await pasteAntigravityText(paneId, payload);
    // Allow bracketed paste to settle in the TUI input buffer before Enter.
    await delay(180);
    if (options.signal?.aborted) throw new Error('Antigravity input aborted before submit.');
    await tmuxService.sendKeys(paneId, ['Enter'], false);
  } finally {
    writingPanes.delete(paneId);
  }
}

/** Extracts token budget `{ used, total }` from a live telemetry snapshot when available. */
export function readAntigravityTelemetryTokenUsage(
  snapshot: AntigravityTelemetrySnapshot | null,
): { used: number; total: number } | null {
  const cw = snapshot?.context_window as AnyRecord | null | undefined;
  if (!cw) return null;
  const current = readObjectRecord(cw.current_usage);
  const used = current
    ? (Number(current.input_tokens ?? 0) || 0) + (Number(current.cache_read_input_tokens ?? 0) || 0)
    : (Number(cw.total_input_tokens ?? 0) || 0);
  const total = Number(cw.context_window_size ?? 0) || 0;
  if (used <= 0 && total <= 0) return null;
  return { used, total };
}
