import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';

const currentCopies = new Map<string, Promise<void>>();

function snapshotPath(appId: string): string {
  const file = piSessionFile(appId);
  return path.join(path.dirname(path.dirname(file)), 'pi-archive', path.basename(file));
}

async function copySnapshot(destination: string, source: string): Promise<void> {
  const [original, retained] = await Promise.all([stat(source), stat(destination).catch(() => null)]);
  if (retained && retained.size >= original.size) return;
  await mkdir(path.dirname(destination), { recursive: true });
  const staging = destination + '.' + randomUUID() + '.tmp';
  try {
    await copyFile(source, staging);
    if (!retained || (await stat(staging)).size > retained.size) await rename(staging, destination);
  } finally {
    await rm(staging, { force: true });
  }
}

/** Indexer retains imported JSONL independently of the source directory's future availability. */
export async function retainPiTranscript(appId: string, source: string): Promise<void> {
  const destination = snapshotPath(appId);
  const previous = currentCopies.get(destination) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => copySnapshot(destination, source));
  currentCopies.set(destination, next);
  try {
    await next;
  } finally {
    if (currentCopies.get(destination) === next) currentCopies.delete(destination);
  }
}

/** History, native export and resume can fall back to the last retained bytes of an imported file. */
export function resolvePiTranscript(appId: string, source: string): string {
  if (existsSync(source)) return source;
  const snapshot = snapshotPath(appId);
  return existsSync(snapshot) ? snapshot : source;
}
