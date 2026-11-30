import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'jsonc-parser';

import { resolveOpenCodeLogin, resolveOpenCodeProfile } from '@/modules/tmux/index.js';

import { OpenCodeMcpProvider } from '../list/opencode/opencode-mcp.provider.js';
import { OpenCodeProviderAuth, OpenCodeProviderModels } from '../list/opencode/opencode-settings.js';
import { OpenCodeSkillsProvider } from '../list/opencode/opencode-skills.provider.js';

const executable = process.env.AH_TEST_OPENCODE_CLI;
const nativeTest = { skip: !executable };

async function fixture(t: TestContext) {
  const windowsInterop = process.platform === 'linux' && executable?.endsWith('.exe');
  const temp = windowsInterop ? process.env.AH_TEST_OPENCODE_WIN_TEMP : os.tmpdir();
  assert.ok(temp, 'AH_TEST_OPENCODE_WIN_TEMP must point to Windows TEMP via WSL.');
  const root = await mkdtemp(path.join(temp, 'ah-opencode-settings-'));
  // Windows OpenCode needs a Windows profile, even for a project on the WSL filesystem.
  const projectRoot = windowsInterop ? await mkdtemp(path.join(os.tmpdir(), 'ah-opencode-project-')) : root;
  let stopService: (() => void) | undefined;
  t.after(async () => {
    try { stopService?.(); } finally {
      for (const dir of new Set([root, projectRoot])) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const workspacePath = path.join(projectRoot, 'workspace');
  const userConfig = path.join(root, 'config', 'opencode');
  const home = path.join(root, 'home');
  await Promise.all([workspacePath, userConfig, home].map((dir) => mkdir(dir, { recursive: true })));
  const env = {
    PATH: process.env.PATH,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    TERM: 'xterm-256color',
    AH_OPENCODE_CMD: executable,
    OPENCODE_TEST_HOME: home,
    OPENCODE_DB: path.join(root, 'opencode.db'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    XDG_CONFIG_HOME: path.dirname(userConfig),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'),
  };
  const profile = await resolveOpenCodeProfile({ cwd: workspacePath, env });
  assert.ok(profile);
  assert.equal(profile.toLocalPath(profile.paths.config).replaceAll('\\', '/').toLowerCase(), userConfig.replaceAll('\\', '/').toLowerCase());
  const write = async (base: string, relative: string, contents: string) => {
    const file = path.join(base, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
    return file;
  };
  const execNative = (...args: string[]) => execFileSync(profile.executable, args, {
    cwd: workspacePath, env: profile.env, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const native = (...args: string[]) => execNative('--standalone', ...args);
  const warm = () => {
    assert.equal(execNative('service', 'status').trim(), 'stopped');
    stopService = () => { execNative('service', 'stop'); };
    execNative('models');
  };
  return { env, workspacePath, userConfig, home, write, native, execNative, warm, profile };
}

test('OpenCode projects installed native model IDs, per-model variants and capabilities without credential values', nativeTest, async (t) => {
  const { env, workspacePath, userConfig, write, native } = await fixture(t);
  const model = 'harbor-local/mock';
  await write(userConfig, 'opencode.jsonc', JSON.stringify({
    providers: {
      'harbor-local': {
        name: 'Harbor Fixture',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'fixture-value' },
        models: { mock: { name: 'Harbor Test Model', variants: [{ id: 'eco', headers: { Authorization: 'fixture-value' } }] } },
      },
    },
  }));
  await write(workspacePath, 'opencode.jsonc', JSON.stringify({
    model,
    providers: { 'harbor-local': { models: {
      mock: {
        capabilities: { tools: true, input: ['text', 'image'], output: ['text'], reasoning: { supported: true } },
        variants: [{ id: 'deep', settings: { reasoningEffort: 'high' } }],
      },
      hidden: { disabled: true, name: 'Hidden Fixture' },
    } } },
  }));
  assert.match(native('models').trim() || native('models'), /(?:^|\r?\n)harbor-local\/mock(?:\r?\n|$)/);
  assert.match(native('auth', 'list'), /No authenticated integrations/);
  const models = new OpenCodeProviderModels(env);
  const result = await models.getModelCatalog({ workspacePath });
  assert.equal(result.models.DEFAULT, model);
  assert.deepEqual(result.models.OPTIONS.find((option) => option.value === model), {
    value: model, label: 'Harbor Test Model', effort: { values: [{ value: 'eco' }, { value: 'deep' }] },
  });
  assert.deepEqual(result.capabilities[model], {
    tools: true, input: ['text', 'image'], output: ['text'], reasoning: true,
  });
  assert.ok(!result.models.OPTIONS.some((option) => option.value === 'harbor-local/hidden'));
  assert.ok(!JSON.stringify(result).includes('fixture-value'));
  assert.deepEqual(await new OpenCodeProviderAuth(env).getStatus({ workspacePath }), {
    installed: true, authenticated: true, email: null, method: 'configured',
  });
});

test('OpenCode distinguishes a missing executable from an installed CLI without a configured account', nativeTest, async (t) => {
  const { env, workspacePath } = await fixture(t);
  const status = await new OpenCodeProviderAuth(env).getStatus({ workspacePath });
  assert.equal(status.installed, true);
  assert.equal(status.authenticated, false);
  assert.equal(status.method, null);
  const missing = { ...env, AH_OPENCODE_CMD: path.join(workspacePath, 'missing-opencode') };
  assert.equal((await new OpenCodeProviderAuth(missing).getStatus({ workspacePath })).installed, false);
  const catalog = await new OpenCodeProviderModels(missing).getSupportedModels({ workspacePath });
  assert.deepEqual(catalog, { DEFAULT: 'default', OPTIONS: [], PARTIAL: true });
});

test('OpenCode detects an integration stored through the native credential input without returning account data', nativeTest, async (t) => {
  const { env, native, profile, workspacePath } = await fixture(t);
  const now = Date.now();
  const imported = spawnSync(profile.executable, ['--standalone', 'auth', 'import'], {
    env: profile.env, cwd: workspacePath, timeout: 15_000, stdio: ['pipe', 'ignore', 'ignore'],
    input: JSON.stringify([{
      id: 'fixture', integrationID: 'openai', label: 'Fixture', value: { type: 'key', key: 'fixture-only' },
      connectorID: 'openai', methodID: 'api', active: true, timeCreated: now, timeUpdated: now,
    }]),
  });
  assert.equal(imported.status, 0);
  assert.match(native('auth', 'list'), /OpenAI\s+Fixture\s+stored/);
  const status = await new OpenCodeProviderAuth(env).getStatus({ workspacePath });
  assert.deepEqual(status, { installed: true, authenticated: true, email: null, method: 'integration' });
});

test('OpenCode discovers generated variants from a warmed native profile service', {
  skip: !executable || process.platform !== 'linux' || executable.endsWith('.exe'),
}, async (t) => {
  const { env, workspacePath, write, warm } = await fixture(t);
  const model = 'harbor-local/mock';
  await write(workspacePath, 'opencode.jsonc', JSON.stringify({
    model,
    providers: { 'harbor-local': {
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'fixture-only' },
      models: { mock: {
        name: 'Fixture',
        capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
        variants: [{ id: 'eco' }],
      } },
    } },
  }));
  warm();
  const catalog = await new OpenCodeProviderModels(env).getModelCatalog({ workspacePath });
  assert.equal(catalog.models.DEFAULT, model);
  assert.deepEqual(catalog.models.OPTIONS.find(({ value }) => value === model)?.effort?.values, [
    { value: 'low' }, { value: 'high' }, { value: 'eco' },
  ]);
  assert.ok(!JSON.stringify(catalog).includes('fixture-only'));
});

test('OpenCode persists stdio and HTTP MCP in native user and project scopes and keeps JSONC comments', nativeTest, async (t) => {
  const { env, workspacePath, userConfig, write, native, execNative, warm } = await fixture(t);
  const userFile = await write(userConfig, 'opencode.jsonc', [
    '{', '  // user comment',
    '  "mcp": {', '    "timeout": { "startup": 1000 },', '    "servers": {',
    '      "existing": { "type": "local", "command": ["no-op"],', '        // retain native settings',
    '        "disabled": true, "cwd": ".", "codemode": false },',
    '    },', '  },', '}', '',
  ].join('\n'));
  const mcp = new OpenCodeMcpProvider(env);
  await mcp.upsertServer({
    name: 'existing', scope: 'user', workspacePath, transport: 'stdio', command: 'no-op', args: ['two words'],
  });
  await mcp.upsertServer({
    name: 'remote-tools', scope: 'project', workspacePath, transport: 'http',
    url: 'http://127.0.0.1:9/mcp', disabled: true, oauth: false,
  });
  const userText = await readFile(userFile, 'utf8');
  assert.match(userText, /\/\/ user comment/);
  assert.match(userText, /\/\/ retain native settings/);
  assert.deepEqual(parse(userText).mcp, {
    timeout: { startup: 1000 },
    servers: { existing: { type: 'local', command: ['no-op', 'two words'], disabled: true, cwd: '.', codemode: false } },
  });
  const grouped = await mcp.listServers({ workspacePath });
  assert.deepEqual(grouped.user.map(({ name, command, args, disabled }) => ({ name, command, args, disabled })), [
    { name: 'existing', command: 'no-op', args: ['two words'], disabled: true },
  ]);
  assert.deepEqual(grouped.project.map(({ name, url, disabled, oauth }) => ({ name, url, disabled, oauth })), [
    { name: 'remote-tools', url: 'http://127.0.0.1:9/mcp', disabled: true, oauth: false },
  ]);
  if (process.platform === 'linux' && !executable?.endsWith('.exe')) {
    warm();
    const listing = execNative('mcp', 'list');
    assert.match(listing, /existing.*disabled/i);
    assert.match(listing, /remote-tools.*disabled/i);
  }
  const listing = native('debug', 'config').split(/\r?\n/);
  assert.ok(listing.some((line) => line.includes('"existing"')));
  assert.ok(listing.some((line) => line.includes('"remote-tools"')));
  assert.equal((await mcp.removeServer({ name: 'remote-tools', scope: 'project', workspacePath })).removed, true);
  assert.doesNotMatch(native('debug', 'config'), /remote-tools/);
});

test('OpenCode MCP keeps native credentials private and preserves them when the same endpoint is edited', nativeTest, async (t) => {
  const { env, workspacePath, write } = await fixture(t);
  const file = await write(workspacePath, 'opencode.jsonc', JSON.stringify({
    mcp: { servers: { remote: {
      type: 'remote', url: 'http://127.0.0.1:9/mcp?token=fixture-only', disabled: true,
      headers: { Authorization: 'Bearer fixture-only', Explicit: '{env:VISIBLE_NAME}' },
      oauth: { client_secret: 'fixture-only' },
    } } },
  }));
  const mcp = new OpenCodeMcpProvider(env);
  const [server] = await mcp.listServersForScope('project', { workspacePath });
  assert.equal(server.url, 'http://127.0.0.1:9/mcp');
  assert.deepEqual(server.headers, { Explicit: '{env:VISIBLE_NAME}' });
  assert.ok(!JSON.stringify(server).includes('fixture-only'));
  await mcp.upsertServer({ ...server, workspacePath, previousName: server.name, headers: {} });
  const after = parse(await readFile(file, 'utf8')).mcp.servers.remote;
  assert.deepEqual(after.headers, { Authorization: 'Bearer fixture-only' });
  assert.deepEqual(after.oauth, { client_secret: 'fixture-only' });
  assert.equal(after.url, 'http://127.0.0.1:9/mcp?token=fixture-only');
  await mcp.upsertServer({ ...server, workspacePath, previousName: server.name, headers: {}, url: 'http://127.0.0.1:8/mcp' });
  assert.ok(!(await readFile(file, 'utf8')).includes('fixture-only'));
});

test('OpenCode resolves skill precedence by native paths, invokes @id, and supports flat and nested skills', nativeTest, async (t) => {
  const { env, workspacePath, userConfig, home, write, execNative, warm } = await fixture(t);
  const content = (name: string) => '---\nname: ' + name + '\ndescription: Short description\n---\nBody';
  await write(home, '.agents/skills/shared/SKILL.md', content('Compatibility'));
  await write(userConfig, 'skills/shared/SKILL.md', content('Global'));
  await write(workspacePath, '.claude/skills/shared/SKILL.md', content('Project compatibility'));
  await write(workspacePath, '.opencode/skills/group/shared/SKILL.md', content('Project native'));
  await write(workspacePath, '.opencode/skills/group/shared/support/SKILL.md', content('Not a skill'));
  await write(workspacePath, '.opencode/skills/flat.md', content('Flat display label'));
  await write(workspacePath, '.opencode/skills/group/not-flat.md', content('Not a skill'));
  await write(workspacePath, 'opencode.jsonc', '{"skills":["./more-skills"]}');
  const winner = await write(workspacePath, 'more-skills/shared.md', content('Explicit display label'));
  const adapter = new OpenCodeSkillsProvider(env);
  const skills = await adapter.listSkills({ workspacePath });
  assert.deepEqual(skills.filter(({ sourcePath }) => sourcePath.startsWith(path.dirname(workspacePath) + path.sep))
    .map(({ command, name, scope }) => ({ command, name, scope })).sort((a, b) => a.command.localeCompare(b.command)), [
    { command: '@flat', name: 'Flat display label', scope: 'project' },
    { command: '@shared', name: 'Explicit display label', scope: 'project' },
  ]);
  assert.equal(skills.find(({ command }) => command === '@shared')?.sourcePath, winner);
  const [installed] = await adapter.addSkills({ entries: [{ directoryName: 'native-id', content: content('Displayed Skill') }] });
  assert.equal(installed.command, '@native-id');
  assert.equal((await adapter.removeSkill({ directoryName: 'native-id' })).removed, true);
  if (process.platform === 'linux' && !executable?.endsWith('.exe')) {
    warm();
    const route = '/api/skill?location%5Bdirectory%5D=' + encodeURIComponent(workspacePath);
    const { data } = JSON.parse(execNative('api', 'GET', route)) as { data: { id: string; name: string; path: string }[] };
    assert.deepEqual(data.filter(({ id }) => id === 'shared' || id === 'flat').map(({ id, name, path: file }) => ({ id, name, file }))
      .sort((a, b) => a.id.localeCompare(b.id)), [
      { id: 'flat', name: 'Flat display label', file: path.join(workspacePath, '.opencode/skills/flat.md') },
      { id: 'shared', name: 'Explicit display label', file: winner },
    ]);
  }
});

test('OpenCode prepares the exact CLI and profile for an interactive terminal login', nativeTest, async (t) => {
  const { env, workspacePath, native } = await fixture(t);
  const inlineConfig = '{"experimental":{"fixture":"local-settings"}}';
  const login = await resolveOpenCodeLogin({ cwd: workspacePath, env: { ...env, OPENCODE_CLI_CONFIG_CONTENT: inlineConfig } });
  assert.ok(login);
  assert.ok(login.command.includes(executable!));
  assert.match(login.command, /'--standalone' 'auth' 'login'$/);
  assert.ok(!login.command.includes(inlineConfig));
  assert.equal(login.env.OPENCODE_CLI_CONFIG_CONTENT, inlineConfig);
  assert.equal(login.env.OPENCODE_DB, env.OPENCODE_DB);
  assert.match(native('auth', 'login', '--help'), /connect an integration/i);
});
