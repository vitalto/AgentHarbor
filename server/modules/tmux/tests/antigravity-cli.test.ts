import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getAntigravityCliConfig,
  resolveAntigravityLogin,
  writeAntigravitySessionSettings,
} from '@/modules/tmux/antigravity-cli.js';
import { findApplicationRoot } from '@/shared/utils.js';

const ORIGINAL_ENV = {
  AH_ANTIGRAVITY_CMD: process.env.AH_ANTIGRAVITY_CMD,
  AH_ANTIGRAVITY_HOME: process.env.AH_ANTIGRAVITY_HOME,
  AH_ANTIGRAVITY_CONFIG_DIR: process.env.AH_ANTIGRAVITY_CONFIG_DIR,
  AH_ANTIGRAVITY_ARGS: process.env.AH_ANTIGRAVITY_ARGS,
  AH_STATE_DIR: process.env.AH_STATE_DIR,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe('antigravity-cli profile and telemetry helper', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    restoreEnv();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves custom CLI env overrides and parses extra args', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-cli-'));
    tempDirs.push(root);
    process.env.AH_ANTIGRAVITY_CMD = '/custom/bin/agy';
    process.env.AH_ANTIGRAVITY_HOME = path.join(root, 'antigravity-cli');
    process.env.AH_ANTIGRAVITY_CONFIG_DIR = path.join(root, 'config');
    process.env.AH_ANTIGRAVITY_ARGS = '--sandbox --model "Gemini 4 Neon"';

    const config = getAntigravityCliConfig();
    assert.equal(config.executable, '/custom/bin/agy');
    assert.equal(config.home, path.join(root, 'antigravity-cli'));
    assert.equal(config.configDir, path.join(root, 'config'));
    assert.deepEqual(config.extraArgs, ['--sandbox', '--model', 'Gemini 4 Neon']);
  });

  it('writes session-only settings referencing the staged telemetry script', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-state-'));
    tempDirs.push(stateDir);
    process.env.AH_STATE_DIR = stateDir;

    const result = await writeAntigravitySessionSettings({
      key: 'pane-1',
      paneId: '%42',
      appSessionId: 'app-sess-1',
    });

    assert.ok(fs.existsSync(result.settingsPath));
    assert.ok(fs.existsSync(path.join(stateDir, 'antigravity-telemetry.mjs')));
    const parsed = JSON.parse(fs.readFileSync(result.settingsPath, 'utf8'));
    assert.equal(parsed.title.type, 'command');
    assert.equal(parsed.title.enabled, true);
    assert.match(parsed.title.command, /antigravity-telemetry\.mjs/);
    assert.match(parsed.title.command, /app-sess-1/);
  });

  it('telemetry helper writes atomic JSON snapshot and prints a sanitized window title', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-tele-'));
    tempDirs.push(dir);
    const outPath = path.join(dir, 'pane.json');
    const scriptPath = path.join(
      findApplicationRoot(path.dirname(fileURLToPath(import.meta.url))),
      'bin',
      'agentharbor-antigravity-telemetry.mjs',
    );
    const payload = {
      conversation_id: 'conv-123',
      conversation_title: 'Fix\nAuth\tBug',
      agent_state: 'working',
      cycle_mode: 'plan',
      model: { id: 'gemini-4-neon-medium', display_name: 'Gemini 4 Neon (Medium)', effort: 'medium' },
    };

    const run = spawnSync(process.execPath, [scriptPath, outPath, '%7', 'app-7'], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });

    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), 'Fix Auth Bug');
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(saved.conversation_id, 'conv-123');
    assert.equal(saved.agent_state, 'working');
    assert.equal(saved.cycle_mode, 'plan');
    assert.equal(saved.paneId, '%7');
    assert.equal(saved.appSessionId, 'app-7');
    assert.equal(typeof saved.updatedAt, 'number');
  });

  it('produces a stable login profile id', () => {
    const first = resolveAntigravityLogin();
    const second = resolveAntigravityLogin();
    assert.equal(first.profileId, second.profileId);
    assert.equal(first.profileId.length, 12);
  });
});
