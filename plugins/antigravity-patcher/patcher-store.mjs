/** Pure helpers for the Antigravity patcher plugin. */

import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

export const MAX_OUTPUT_BYTES = 8 * 1024;
export const COMMAND_TIMEOUT_MS = 120_000;
export const DOWNLOAD_TIMEOUT_MS = 20_000;
export const SCRIPT_FILENAME = 'manager.py';
export const SCRIPT_URL = 'https://raw.githubusercontent.com/QNIX-Dev/eligibility-antigravity-patcher/main/manager.py';

export function toWslPath(value) {
  if (typeof value !== 'string') return null;
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(value);
  if (!match) return null;
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`;
}

export function toWindowsPath(value) {
  if (typeof value !== 'string') return null;
  const match = /^\/mnt\/([A-Za-z])\/(.*)$/.exec(value);
  if (!match) return null;
  return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, '\\')}`;
}

export function parseStatus(output) {
  const text = String(output ?? '').replace(ANSI_ESCAPE, '');
  const target = /^\s*target:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? null;
  const state = /status:\s*(patched|unpatched)\b/.exec(text)?.[1]
    ?? (/\bnot found\b/.test(text) ? 'not-found' : 'unknown');
  return { state, target };
}

export function buildManagerArgs({ scriptPath, agyPath, action }) {
  return [
    scriptPath,
    ...(agyPath ? ['--path-cli', agyPath] : []),
    action,
    'cli',
  ];
}

export function capOutput(text, maxBytes = MAX_OUTPUT_BYTES) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= maxBytes) return buffer.toString('utf8');
  return `... (truncated)\n${buffer.subarray(buffer.length - maxBytes).toString('utf8')}`;
}

export function runCommand({
  command,
  args,
  timeoutMs = COMMAND_TIMEOUT_MS,
  maxBytes = MAX_OUTPUT_BYTES,
  spawnImpl = nodeSpawn,
  cwd,
}) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    let timedOut = false;
    let child;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output: capOutput(chunks.join(''), maxBytes), timedOut });
    };

    try {
      child = spawnImpl(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: null, output: capOutput(error?.message ?? String(error), maxBytes), timedOut: false });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (data) => chunks.push(data.toString()));
    child.stderr?.on('data', (data) => chunks.push(data.toString()));
    child.on('error', (error) => chunks.push(error?.message ?? String(error)));
    child.on('close', (code) => finish(code));
  });
}

function scriptPath(dir) {
  return path.join(dir, SCRIPT_FILENAME);
}

export async function downloadScript({ dir, fetchImpl = fetch, timeoutMs = DOWNLOAD_TIMEOUT_MS }) {
  let response;
  try {
    response = await fetchImpl(SCRIPT_URL, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    const reason = error?.cause?.message ?? error?.cause?.code ?? error?.message ?? String(error);
    throw new Error(timedOut
      ? `manager.py download timed out after ${Math.round(timeoutMs / 1000)} s`
      : `manager.py download failed: ${reason}`);
  }
  if (!response.ok) throw new Error(`manager.py download failed (${response.status})`);
  const text = await response.text();
  await fs.promises.mkdir(dir, { recursive: true });
  const target = scriptPath(dir);
  const temporary = `${target}.tmp`;
  await fs.promises.writeFile(temporary, text, 'utf8');
  await fs.promises.rename(temporary, target);
  return { path: target };
}

export async function ensureScript({ dir, fetchImpl = fetch }) {
  const target = scriptPath(dir);
  if (fs.existsSync(target)) return { path: target, downloaded: false };
  const downloaded = await downloadScript({ dir, fetchImpl });
  return { ...downloaded, downloaded: true };
}

function normalizeConfig(value) {
  return {
    agyPath: typeof value?.agyPath === 'string' ? value.agyPath.trim() : '',
    pythonPath: typeof value?.pythonPath === 'string' ? value.pythonPath.trim() : '',
  };
}

export function readConfig(configPath) {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  } catch {
    return { agyPath: '', pythonPath: '' };
  }
}

export function writeConfig(configPath, input) {
  const config = normalizeConfig({ ...readConfig(configPath), ...input });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return config;
}

export function agyFromWhereOutput(output) {
  const lines = String(output ?? '').split(/\r?\n/).map((line) => line.trim());
  return lines.find((line) => /agy(\.exe)?$/i.test(line) && !/^INFO:/i.test(line)) ?? null;
}

export function defaultAgyCandidates({ platform, env, userNames = [] }) {
  if (platform === 'win32') {
    return env?.LOCALAPPDATA
      ? [path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')]
      : [];
  }
  if (platform === 'linux') {
    return userNames.map((name) => `/mnt/c/Users/${name}/AppData/Local/agy/bin/agy.exe`);
  }
  return [];
}

export async function findAgyPath({
  platform,
  env,
  userNames = [],
  existsSync = fs.existsSync,
  run,
}) {
  const command = platform === 'linux' ? 'cmd.exe' : 'where';
  const args = platform === 'linux' ? ['/c', 'where', 'agy.exe'] : ['agy.exe'];
  let candidate = null;
  try {
    const result = await run(command, args);
    if (result?.code === 0) candidate = agyFromWhereOutput(result.output);
  } catch {
    candidate = null;
  }

  const exists = (value) => {
    if (!value) return false;
    const local = platform === 'linux' ? toWslPath(value) : value;
    return Boolean(local) && existsSync(local);
  };

  if (exists(candidate)) return candidate;
  return defaultAgyCandidates({ platform, env, userNames }).find(exists) ?? null;
}
