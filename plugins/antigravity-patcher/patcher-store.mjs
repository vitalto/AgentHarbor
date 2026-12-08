/** Pure helpers for the Antigravity patcher plugin. */

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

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
