import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  deriveAntigravityActivity,
  formatAntigravityPromptWithAttachments,
  mapAntigravityCycleModeToPermissionMode,
  mapPermissionModeToAntigravityFlag,
  parseAntigravityTuiPrompt,
  readAntigravityTelemetryTokenUsage,
} from '@/modules/tmux/antigravity-tui.js';

describe('antigravity-tui parsing and state helpers', () => {
  it('derives tri-state activity from telemetry snapshots', () => {
    assert.equal(deriveAntigravityActivity(null), 'idle');
    assert.equal(deriveAntigravityActivity({ agent_state: 'idle' }), 'idle');
    assert.equal(deriveAntigravityActivity({ agent_state: 'working' }), 'working');
    assert.equal(deriveAntigravityActivity({ agent_state: 'tool_use' }), 'working');
    assert.equal(deriveAntigravityActivity({ agent_state: 'reviewing' }), 'waiting');
    assert.equal(deriveAntigravityActivity({ agent_state: 'working', tool_confirmation_pending: true }), 'waiting');
  });

  it('maps execution modes symmetrically between AgentHarbor and agy CLI', () => {
    assert.equal(mapAntigravityCycleModeToPermissionMode(undefined), 'default');
    assert.equal(mapAntigravityCycleModeToPermissionMode('accept-edits'), 'acceptEdits');
    assert.equal(mapAntigravityCycleModeToPermissionMode('auto'), 'auto');
    assert.equal(mapAntigravityCycleModeToPermissionMode('plan'), 'plan');

    assert.equal(mapPermissionModeToAntigravityFlag('default'), undefined);
    assert.equal(mapPermissionModeToAntigravityFlag('acceptEdits'), 'accept-edits');
    assert.equal(mapPermissionModeToAntigravityFlag('auto'), 'auto');
    assert.equal(mapPermissionModeToAntigravityFlag('plan'), 'plan');
  });

  it('parses file-edit and folder-trust confirmation prompts from pane text', () => {
    const editScreen = [
      'Create file: src/foo.ts',
      'Allow creation of this file?',
      '> 1. Yes, allow creation',
      '  2. No, deny creation',
    ].join('\n');
    const prompt = parseAntigravityTuiPrompt(editScreen, { tool_confirmation_pending: true, agent_state: 'idle' });
    assert.ok(prompt);
    assert.equal(prompt.kind, 'permission');
    assert.equal(prompt.question, 'Allow creation of this file?');
    assert.equal(prompt.options.length, 2);
    assert.equal(prompt.options[0].selected, true);
    assert.equal(prompt.options[1].index, 2);

    const trustScreen = [
      'Do you trust this workspace?',
      '› 1. Yes, trust folder',
      '  2. No, exit',
    ].join('\n');
    const trust = parseAntigravityTuiPrompt(trustScreen, null);
    assert.ok(trust);
    assert.equal(trust.kind, 'trust');
    assert.equal(trust.options.length, 2);
  });

  it('formats attachment paths as @-mentions and reads context_window token usage', () => {
    assert.equal(
      formatAntigravityPromptWithAttachments('Inspect this', ['src/a.ts', 'docs/my file.png']),
      '@src/a.ts @"docs/my file.png"\nInspect this',
    );
    assert.deepEqual(
      readAntigravityTelemetryTokenUsage({
        context_window: {
          context_window_size: 1048576,
          current_usage: { input_tokens: 40000, cache_read_input_tokens: 10000 },
        },
      }),
      { used: 50000, total: 1048576 },
    );
  });
});
