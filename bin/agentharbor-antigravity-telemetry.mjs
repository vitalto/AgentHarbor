#!/usr/bin/env node
// Writes Antigravity CLI `title` JSON telemetry to a per-pane state file and prints a clean terminal title.
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const destination = process.argv[2] || process.env.AH_ANTIGRAVITY_TELEMETRY_FILE || '';
const rawPaneArg = process.argv[3] && process.argv[3] !== '-' ? process.argv[3] : '';
const paneId = rawPaneArg || process.env.AH_PANE_ID || process.env.TMUX_PANE || '';
const appSessionId = process.argv[4] || process.env.AH_APP_SESSION_ID || '';

let title = 'Antigravity';
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw) {
    const payload = JSON.parse(raw);
    const preferred = typeof payload?.conversation_title === 'string' && payload.conversation_title.trim()
      ? payload.conversation_title.trim()
      : typeof payload?.cwd === 'string' && payload.cwd.trim()
        ? path.basename(payload.cwd.replace(/[\\/]+$/, '')) || 'Antigravity'
        : 'Antigravity';
    title = preferred.replace(/[\r\n\t\x00-\x1f]+/g, ' ').trim() || 'Antigravity';
    if (destination) {
      mkdirSync(path.dirname(destination), { recursive: true });
      const record = {
        ...payload,
        ...(paneId ? { paneId } : {}),
        ...(appSessionId ? { appSessionId } : {}),
        updatedAt: Date.now(),
      };
      const temporary = `${destination}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
        renameSync(temporary, destination);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  }
} catch {
  // Telemetry must never fail or block the Antigravity TUI.
}

process.stdout.write(`${title}\n`);
