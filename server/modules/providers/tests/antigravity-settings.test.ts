import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { AntigravityProviderAuth } from '@/modules/providers/list/antigravity/antigravity-auth.provider.js';
import { AntigravityMcpProvider } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import {
  parseAntigravityModelsOutput,
  splitAntigravityModelEffort,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { AntigravitySkillsProvider } from '@/modules/providers/list/antigravity/antigravity-skills.provider.js';

const ORIGINAL_ENV = {
  AH_ANTIGRAVITY_CMD: process.env.AH_ANTIGRAVITY_CMD,
  AH_ANTIGRAVITY_HOME: process.env.AH_ANTIGRAVITY_HOME,
  AH_ANTIGRAVITY_CONFIG_DIR: process.env.AH_ANTIGRAVITY_CONFIG_DIR,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
};

function restoreEnv() {
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

describe('Antigravity models, auth, MCP, and skills facets', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    restoreEnv();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses agy models output and folds reasoning-effort variants under base models', () => {
    const sample = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'gemini-4-neon-low\tGemini 4 Neon (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    ].join('\n');

    const catalog = parseAntigravityModelsOutput(sample);
    assert.equal(catalog.DEFAULT, 'gemini-4-neon');
    assert.equal(catalog.OPTIONS.length, 3);
    assert.deepEqual(catalog.OPTIONS[0].effort?.values.map((v) => v.value), ['low', 'medium', 'high', 'xhigh']);
    assert.equal(catalog.OPTIONS[0].effort?.default, 'medium');
    assert.equal(catalog.OPTIONS[1].value, 'gemini-pro-orchestrator-neon');
    assert.equal(catalog.OPTIONS[1].effort, undefined);

    assert.deepEqual(splitAntigravityModelEffort('gemini-4-neon-xhigh'), { model: 'gemini-4-neon', effort: 'xhigh' });
    assert.deepEqual(splitAntigravityModelEffort('gemini-pro-orchestrator-neon'), { model: 'gemini-pro-orchestrator-neon' });
  });

  it('reports not-installed status cleanly when agy binary is missing', async () => {
    process.env.AH_ANTIGRAVITY_CMD = '/nonexistent/path/to/agy-missing';
    const auth = new AntigravityProviderAuth();
    const status = await auth.getStatus();
    assert.equal(status.installed, false);
    assert.equal(status.authenticated, false);
  });

  it('reads and writes user and project MCP configs while preserving unmanaged fields', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-mcp-'));
    tempDirs.push(root);
    const configDir = path.join(root, 'config');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(path.join(workspace, '.agents'), { recursive: true });
    process.env.AH_ANTIGRAVITY_CONFIG_DIR = configDir;

    fs.writeFileSync(
      path.join(configDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          remote: {
            serverUrl: 'https://example.com/mcp',
            headers: { Authorization: 'Bearer token' },
            timeoutSeconds: 600,
          },
        },
      }),
      'utf8',
    );

    const mcp = new AntigravityMcpProvider();
    const initial = await mcp.listServers({ workspacePath: workspace });
    assert.equal(initial.user.length, 1);
    assert.equal(initial.user[0].name, 'remote');
    assert.equal(initial.user[0].transport, 'http');
    assert.equal(initial.user[0].url, 'https://example.com/mcp');

    await mcp.upsertServer({
      name: 'remote',
      scope: 'user',
      transport: 'http',
      url: 'https://example.com/mcp/v2',
      headers: { Authorization: 'Bearer token2' },
      workspacePath: workspace,
    });

    const rawSaved = JSON.parse(fs.readFileSync(path.join(configDir, 'mcp_config.json'), 'utf8'));
    assert.equal(rawSaved.mcpServers.remote.serverUrl, 'https://example.com/mcp/v2');
    assert.equal(rawSaved.mcpServers.remote.timeoutSeconds, 600);

    await mcp.upsertServer({
      name: 'local-tool',
      scope: 'project',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      workspacePath: workspace,
    });

    const after = await mcp.listServers({ workspacePath: workspace });
    assert.equal(after.project.length, 1);
    assert.equal(after.project[0].name, 'local-tool');
    assert.equal(after.project[0].transport, 'stdio');
  });

  it('discovers global and workspace skills with slash command prefix', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-skills-'));
    tempDirs.push(root);
    const configDir = path.join(root, 'config');
    const workspace = path.join(root, 'workspace');
    process.env.AH_ANTIGRAVITY_CONFIG_DIR = configDir;

    const userSkillDir = path.join(configDir, 'skills', 'global-helper');
    const projectSkillDir = path.join(workspace, '.agents', 'skills', 'repo-helper');
    fs.mkdirSync(userSkillDir, { recursive: true });
    fs.mkdirSync(projectSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(userSkillDir, 'SKILL.md'),
      '---\nname: global-helper\ndescription: Global test skill\n---\nBody\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projectSkillDir, 'SKILL.md'),
      '---\nname: repo-helper\ndescription: Repo test skill\n---\nBody\n',
      'utf8',
    );

    const skills = new AntigravitySkillsProvider();
    const list = await skills.listSkills({ workspacePath: workspace });
    assert.equal(list.length, 2);
    assert.ok(list.some((s) => s.command === '/global-helper' && s.scope === 'user'));
    assert.ok(list.some((s) => s.command === '/repo-helper' && s.scope === 'project'));
  });
});
