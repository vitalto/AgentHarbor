import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { sessionsDb } from '@/modules/database/index.js';
import {
  readAntigravityTranscriptUsage,
  resolveAntigravityTranscriptPath,
} from '@/modules/providers/list/antigravity/antigravity-session-store.js';
import {
  findAntigravityWindow,
  getAntigravityCliConfig,
  readAntigravityTelemetry,
} from '@/modules/tmux/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

const exec = promisify(execFile);

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
const LABEL_EFFORT_SUFFIX = /\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
const CATALOG_CACHE_TTL_MS = 30_000;

const FALLBACK_MODELS: ProviderModelOption[] = [
  {
    value: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    effort: {
      default: 'medium',
      values: [
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
        { value: 'xhigh' },
      ],
    },
  },
  {
    value: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    effort: {
      default: 'medium',
      values: [
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    },
  },
  {
    value: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    effort: {
      default: 'medium',
      values: [
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
        { value: 'xhigh' },
      ],
    },
  },
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  {
    value: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    effort: {
      default: 'medium',
      values: [
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    },
  },
  {
    value: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    effort: {
      default: 'medium',
      values: [
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    },
  },
];

let cachedCatalog: { key: string; expiresAt: number; definition: ProviderModelsDefinition } | null = null;

/**
 * Parses `agy models` stdout (`<id>\t<Display Name>`) into grouped `ProviderModelOption[]`
 * with reasoning-effort variants folded under their base model id.
 * Used by `AntigravityProviderModels` and its unit tests.
 */
export function parseAntigravityModelsOutput(stdout: string): ProviderModelsDefinition {
  const grouped = new Map<string, { label: string; efforts: Set<string>; rawFirst: string }>();
  const order: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('\t')) continue;
    const [rawId, ...labelParts] = trimmed.split('\t');
    const id = rawId.trim();
    const rawLabel = labelParts.join('\t').trim();
    if (!id || !rawLabel) continue;

    const effortMatch = EFFORT_SUFFIX.exec(id);
    if (effortMatch && !id.toLowerCase().includes('orchestrator')) {
      const baseId = id.slice(0, effortMatch.index);
      const effort = effortMatch[1].toLowerCase();
      const baseLabel = rawLabel.replace(LABEL_EFFORT_SUFFIX, '').trim() || rawLabel;
      const existing = grouped.get(baseId);
      if (existing) {
        existing.efforts.add(effort);
      } else {
        grouped.set(baseId, { label: baseLabel, efforts: new Set([effort]), rawFirst: id });
        order.push(baseId);
      }
    } else {
      if (!grouped.has(id)) {
        grouped.set(id, { label: rawLabel, efforts: new Set(), rawFirst: id });
        order.push(id);
      }
    }
  }

  if (order.length === 0) {
    return {
      PARTIAL: true,
      OPTIONS: FALLBACK_MODELS,
      DEFAULT: FALLBACK_MODELS[0].value,
    };
  }

  const options: ProviderModelOption[] = order.map((baseId) => {
    const entry = grouped.get(baseId)!;
    if (entry.efforts.size === 0) {
      return { value: baseId, label: entry.label };
    }
    const sorted = EFFORT_ORDER.filter((level) => entry.efforts.has(level));
    const defaultEffort = entry.efforts.has('medium') ? 'medium' : sorted[0];
    return {
      value: baseId,
      label: entry.label,
      effort: {
        default: defaultEffort,
        values: sorted.map((value) => ({ value })),
      },
    };
  });

  return {
    OPTIONS: options,
    DEFAULT: options[0].value,
  };
}

/** Splits an Antigravity model id like `gemini-4-neon-medium` into `{ model, effort }`. */
export function splitAntigravityModelEffort(rawModel: string): ProviderCurrentActiveModel {
  const trimmed = rawModel.trim();
  const match = EFFORT_SUFFIX.exec(trimmed);
  if (match && !trimmed.toLowerCase().includes('orchestrator')) {
    return {
      model: trimmed.slice(0, match.index),
      effort: match[1].toLowerCase(),
    };
  }
  return { model: trimmed };
}

/**
 * Antigravity CLI model catalog and active-model lookup adapter.
 * Used by `AntigravityProvider` via `providerRegistry`.
 */
export class AntigravityProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const { executable, home, env } = getAntigravityCliConfig();
    const cacheKey = `${executable}\0${home}`;
    if (cachedCatalog && cachedCatalog.key === cacheKey && cachedCatalog.expiresAt > Date.now()) {
      return cachedCatalog.definition;
    }

    try {
      const { stdout } = await exec(executable, ['models'], { env, timeout: 10_000, windowsHide: true });
      const definition = parseAntigravityModelsOutput(stdout);
      cachedCatalog = { key: cacheKey, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, definition };
      return definition;
    } catch {
      return {
        PARTIAL: true,
        OPTIONS: FALLBACK_MODELS,
        DEFAULT: FALLBACK_MODELS[0].value,
      };
    }
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (sessionId) {
      const live = await findAntigravityWindow(sessionId).catch(() => null);
      const telemetry = live ? (await readAntigravityTelemetry(live.telemetryPath) ?? live.telemetry) : null;
      if (telemetry?.model?.id) {
        const catalog = await this.getSupportedModels();
        const rawId = telemetry.model.id.trim();
        const strippedLabel = rawId.replace(LABEL_EFFORT_SUFFIX, '').trim();
        const matched = catalog.OPTIONS.find(
          (opt) => opt.value === rawId
            || opt.label.toLowerCase() === rawId.toLowerCase()
            || opt.label.toLowerCase() === strippedLabel.toLowerCase(),
        );
        const parsed = matched ? { model: matched.value } : splitAntigravityModelEffort(rawId);
        return {
          model: parsed.model,
          ...(telemetry.model.effort ? { effort: telemetry.model.effort } : parsed.effort ? { effort: parsed.effort } : {}),
        };
      }

      const row = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
      const nativeId = row?.provider_session_id ?? sessionId;
      const transcriptPath = row?.jsonl_path || resolveAntigravityTranscriptPath(nativeId);
      if (transcriptPath) {
        const usage = await readAntigravityTranscriptUsage(transcriptPath).catch(() => null);
        if (usage?.model) {
          return splitAntigravityModelEffort(usage.model);
        }
      }
    }

    const { home } = getAntigravityCliConfig();
    try {
      const raw = await fsp.readFile(path.join(home, 'settings.json'), 'utf8');
      const settings = readObjectRecord(JSON.parse(raw));
      if (typeof settings?.model === 'string' && settings.model.trim()) {
        const catalog = await this.getSupportedModels();
        const match = catalog.OPTIONS.find(
          (opt) => opt.value === settings.model || opt.label.toLowerCase() === settings.model.toLowerCase(),
        );
        if (match) return { model: match.value };
        return splitAntigravityModelEffort(settings.model);
      }
    } catch {
      // Fall through to catalog default.
    }

    const catalog = await this.getSupportedModels();
    return { model: catalog.DEFAULT };
  }
}
