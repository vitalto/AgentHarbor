#!/usr/bin/env node
// Full live E2E test: starts an isolated AgentHarbor server on port 17690 with real agy.exe in WSL tmux,
// verifies capabilities, auth, models, MCP, skills, session indexing, ah CLI, live window open/mode-switch/close.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const id = randomUUID().slice(0, 8);
const e2eDir = `/tmp/ah-live-e2e-${id}`;
const winState = `/mnt/c/Users/vital/AppData/Local/Temp/ah-live-state-${id}`;
const tmuxSess = `ah-e2e-${id}`;
const port = 17690;

fs.mkdirSync(e2eDir, { recursive: true });
fs.mkdirSync(winState, { recursive: true });

execFileSync('tmux', ['new-session', '-d', '-s', tmuxSess], { stdio: 'ignore' });

const serverLog = fs.openSync(path.join(e2eDir, 'server.log'), 'w');
const serverProc = spawn(process.execPath, [path.join(repoRoot, 'dist-server/server/index.js')], {
  cwd: repoRoot,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    HOST: '127.0.0.1',
    DATABASE_PATH: path.join(e2eDir, 'auth.db'),
    AH_TMUX_SESSION: tmuxSess,
    AH_STATE_DIR: winState,
    AH_CLAUDE_CMD: '/mnt/c/Users/vital/.local/bin/claude.exe',
    AH_ANTIGRAVITY_CMD: '/mnt/c/Users/vital/AppData/Local/agy/bin/agy.exe',
    AH_ANTIGRAVITY_HOME: '/mnt/c/Users/vital/.gemini/antigravity-cli',
    AH_ANTIGRAVITY_CONFIG_DIR: '/mnt/c/Users/vital/.gemini/config',
    WSL_DISTRO_NAME: 'Ubuntu',
  },
  stdio: ['ignore', serverLog, serverLog],
});

async function req(method, route, body, token) {
  const res = await fetch(`http://127.0.0.1:${port}/api${route}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

try {
  let healthy = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) {
        healthy = true;
        break;
      }
    } catch {
      // Wait for boot.
    }
    await delay(250);
  }
  assert.ok(healthy, 'Isolated AgentHarbor server failed to boot');

  // 1. Register & create API key
  const reg = await req('POST', '/auth/register', { username: 'e2e', password: 'e2e-password-123' });
  assert.equal(reg.status, 200, `register failed: ${JSON.stringify(reg)}`);
  const jwt = reg.json.token;

  const keyRes = await req('POST', '/settings/api-keys', { keyName: 'e2e' }, jwt);
  assert.ok(keyRes.status === 200 || keyRes.status === 201, `api key failed: ${JSON.stringify(keyRes)}`);
  const apiKey = keyRes.json.apiKey?.apiKey ?? keyRes.json.data?.apiKey ?? keyRes.json.apiKey;
  assert.ok(apiKey, `missing apiKey in ${JSON.stringify(keyRes.json)}`);

  const ahEnv = { ...process.env, AH_URL: `http://127.0.0.1:${port}`, AH_API_KEY: apiKey };
  const ah = (...args) => execFileSync(process.execPath, [path.join(repoRoot, 'bin/ah.mjs'), ...args], { env: ahEnv, encoding: 'utf8' });

  // 2. Register project
  const proj = await req('POST', '/projects/create-project', { path: '/mnt/d/Develop/AgentHarbor' }, jwt);
  assert.ok(proj.status === 200 || proj.status === 201, `project failed: ${JSON.stringify(proj)}`);

  // 3. Capabilities
  const caps = await req('GET', '/providers/capabilities', null, jwt);
  const agyCap = caps.json.data.providers.find((p) => p.provider === 'antigravity');
  assert.ok(agyCap, 'antigravity missing from capabilities');
  assert.deepEqual(agyCap.permissionModes, ['default', 'acceptEdits', 'auto', 'plan']);
  console.log('[e2e] 1. capabilities OK');

  // 4. Auth status
  const auth = await req('GET', '/providers/antigravity/auth/status', null, jwt);
  assert.equal(auth.json.data.installed, true);
  assert.equal(auth.json.data.authenticated, true);
  console.log('[e2e] 2. auth status OK:', auth.json.data);

  // 5. Models via ah CLI
  const modelsOut = ah('models', '--provider', 'antigravity');
  assert.match(modelsOut, /gemini-4-neon/);
  console.log(`[e2e] 3. ah models --provider antigravity OK (${modelsOut.trim().split('\n').length} models)`);

  // 6. MCP & Skills
  const mcp = await req('GET', '/providers/antigravity/mcp/servers?workspacePath=/mnt/d/Develop/AgentHarbor', null, jwt);
  assert.equal(mcp.status, 200);
  const skills = await req('GET', '/providers/antigravity/skills?workspacePath=/mnt/d/Develop/AgentHarbor', null, jwt);
  assert.equal(skills.status, 200);
  assert.ok(skills.json.data.skills.length > 0, 'expected skills discovered');
  console.log(`[e2e] 4. MCP & Skills OK (skills: ${skills.json.data.skills.length})`);

  // 7. Indexed Antigravity sessions + ah read + ah usage
  const recent = await req('GET', '/providers/sessions/recent?limit=30', null, jwt);
  const agySessions = recent.json.data.conversations.filter((c) => c.provider === 'antigravity');
  assert.ok(agySessions.length > 0, 'expected indexed antigravity conversations');
  const sampleId = agySessions[0].sessionId;
  const readOut = ah('read', sampleId, '--last', '2');
  assert.ok(readOut.trim().length > 0, 'ah read should output messages');
  const usageOut = ah('usage', sampleId);
  assert.match(usageOut, /tokens/);
  console.log(`[e2e] 5. indexed sessions (${agySessions.length}), ah read & ah usage OK: ${usageOut.trim()}`);

  // 8. Create session, open live agy.exe tmux window, verify ah ls, switch mode with Shift+Tab, close window
  const created = await req('POST', '/providers/sessions', {
    provider: 'antigravity',
    projectPath: '/mnt/d/Develop/AgentHarbor',
    initialMessage: 'E2E live test',
  }, jwt);
  assert.ok(created.status === 200 || created.status === 201, `create session failed: ${JSON.stringify(created)}`);
  const newId = created.json.data.sessionId;

  const opened = await req('POST', `/providers/sessions/${newId}/window`, null, jwt);
  assert.equal(opened.status, 201, `open window failed: ${JSON.stringify(opened)}`);
  console.log('[e2e] 6. opened live agy.exe tmux window:', opened.json.data);

  await delay(2500);
  const lsOut = ah('ls');
  assert.ok(lsOut.includes(newId), `ah ls should include live antigravity session: ${lsOut}`);
  console.log('[e2e] 7. ah ls OK:', lsOut.trim());

  const modeBefore = await req('GET', `/providers/sessions/${newId}/permission-mode`, null, jwt);
  console.log('[e2e] 8. permission mode before:', modeBefore.json.data);
  const modeAfter = await req('POST', `/providers/sessions/${newId}/permission-mode`, { mode: 'plan' }, jwt);
  assert.equal(modeAfter.status, 200);
  assert.equal(modeAfter.json.data.mode, 'plan', `expected mode switched to plan, got: ${JSON.stringify(modeAfter.json)}`);
  console.log('[e2e] 9. permission mode switched via Shift+Tab -> plan OK!');

  const closed = await req('DELETE', `/providers/sessions/${newId}/window`, null, jwt);
  assert.equal(closed.status, 200);
  console.log('[e2e] 10. closed live agy.exe window OK!');
  console.log('[e2e] ALL LIVE AGENTHARBOR + AGY SCENARIOS PASSED!');
} catch (error) {
  console.error('[e2e] FAILED:', error);
  try {
    console.error('--- SERVER LOG ---\n' + fs.readFileSync(path.join(e2eDir, 'server.log'), 'utf8'));
  } catch {
    // Ignore.
  }
  process.exitCode = 1;
} finally {
  serverProc.kill('SIGTERM');
  try {
    execFileSync('tmux', ['kill-session', '-t', tmuxSess], { stdio: 'ignore' });
  } catch {
    // Ignore.
  }
  fs.rmSync(e2eDir, { recursive: true, force: true });
  fs.rmSync(winState, { recursive: true, force: true });
}
