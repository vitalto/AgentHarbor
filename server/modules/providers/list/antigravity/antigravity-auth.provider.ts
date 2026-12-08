import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { getAntigravityCliConfig } from '@/modules/tmux/index.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type { LLMProvider, ProviderAuthStatus } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

const exec = promisify(execFile);
const PROVIDER: LLMProvider = 'antigravity';

async function readSettingsJson(home: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fsp.readFile(path.join(home, 'settings.json'), 'utf8');
    return readObjectRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function readGoogleAccountEmail(home: string): Promise<string | null> {
  try {
    const accountsPath = path.join(path.dirname(home), 'google_accounts.json');
    const raw = await fsp.readFile(accountsPath, 'utf8');
    const parsed = readObjectRecord(JSON.parse(raw));
    if (typeof parsed?.active === 'string' && parsed.active.trim()) {
      return parsed.active.trim();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Reports Antigravity CLI installation and authentication status for Settings and Onboarding.
 * Used by `AntigravityProvider` via `providerRegistry`.
 */
export class AntigravityProviderAuth implements IProviderAuth {
  async getStatus(): Promise<ProviderAuthStatus> {
    const { executable, home, env } = getAntigravityCliConfig();

    try {
      await exec(executable, ['--version'], { env, timeout: 6000, windowsHide: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return {
          provider: PROVIDER,
          installed: false,
          authenticated: false,
          email: null,
          method: null,
          error: 'Antigravity CLI (agy) was not found.',
        };
      }
    }

    const settings = await readSettingsJson(home);
    if (settings?.modelProvider === 'gemini' && env.GEMINI_API_KEY?.trim()) {
      return {
        provider: PROVIDER,
        installed: true,
        authenticated: true,
        email: null,
        method: 'api_key',
      };
    }

    if (/^(1|true)$/i.test(env.AGY_ADC_AUTH ?? '')) {
      return {
        provider: PROVIDER,
        installed: true,
        authenticated: true,
        email: null,
        method: 'adc',
      };
    }

    try {
      const { stdout } = await exec(executable, ['usage', '--json'], { env, timeout: 10_000, windowsHide: true });
      const parsed = readObjectRecord(JSON.parse(stdout));
      if (parsed?.status === 'SUCCESS') {
        const email = await readGoogleAccountEmail(home);
        return {
          provider: PROVIDER,
          installed: true,
          authenticated: true,
          email,
          method: 'google',
        };
      }
    } catch {
      // Fall back to `agy models` or local Google account metadata.
    }

    try {
      const { stdout } = await exec(executable, ['models'], { env, timeout: 10_000, windowsHide: true });
      if (stdout.includes('\t')) {
        const email = await readGoogleAccountEmail(home);
        return {
          provider: PROVIDER,
          installed: true,
          authenticated: true,
          email,
          method: 'google',
        };
      }
    } catch {
      // Fall back to checking local Google account metadata.
    }

    const email = await readGoogleAccountEmail(home);
    if (email) {
      return {
        provider: PROVIDER,
        installed: true,
        authenticated: true,
        email,
        method: 'google',
      };
    }

    return {
      provider: PROVIDER,
      installed: true,
      authenticated: false,
      email: null,
      method: null,
      error: 'Sign in to Antigravity CLI in Terminal.',
    };
  }
}
