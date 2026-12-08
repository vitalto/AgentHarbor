/** Pure helpers for the Antigravity patcher plugin. */

import { spawn as nodeSpawn } from 'node:child_process';

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

export const MAX_OUTPUT_BYTES = 8 * 1024;
export const COMMAND_TIMEOUT_MS = 120_000;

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
