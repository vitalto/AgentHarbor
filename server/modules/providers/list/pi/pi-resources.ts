import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { inspectPiLauncherResources, legacyPiResourcesDirectory } from '@/modules/providers/list/pi/pi-bridge.js';
import { AppError, readJsonConfig, readStringArray } from '@/shared/utils.js';

/** Resolves the resource directory used by the same launcher as standalone la. */
export async function piResourcesDirectory(): Promise<string> {
  return (await inspectPiLauncherResources())?.resourceDirectory ?? legacyPiResourcesDirectory();
}

/** Replaces a complete resource file so concurrent terminal starts see either version. */
export async function writePiResourceJson(file: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(pending, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

const extensionName = /^[a-z\d][a-z\d._-]*$/i;
const extensionFile = /^[a-z\d][a-z\d._-]*\.(?:js|ts)$/i;

/** Lists local extension entrypoints without importing or executing them. */
export async function listPiExtensions(root?: string) {
  if (!root) {
    const catalog = await inspectPiLauncherResources();
    if (catalog) {
      return {
        directory: path.join(catalog.resourceDirectory, 'extensions'),
        extensions: catalog.additionalExtensions.map(({ name, enabled }) => ({ name, enabled })),
        launcherExtensions: catalog.extensions,
      };
    }
    root = legacyPiResourcesDirectory();
  }
  const directory = path.join(root, 'extensions');
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const config = await readJsonConfig(path.join(root, 'extensions.json'));
  const enabled = new Set(readStringArray(config.enabled));
  const extensions: Array<{ name: string; enabled: boolean }> = [];
  for (const entry of entries) {
    if (entry.isFile() && extensionFile.test(entry.name)) {
      extensions.push({ name: entry.name, enabled: enabled.has(entry.name) });
    } else if (entry.isDirectory() && extensionName.test(entry.name)) {
      for (const index of ['index.ts', 'index.js']) {
        const stats = await lstat(path.join(directory, entry.name, index)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        if (stats?.isFile()) {
          extensions.push({ name: entry.name + '/' + index, enabled: enabled.has(entry.name + '/' + index) });
          break;
        }
      }
    }
  }
  return { directory, extensions: extensions.sort((a, b) => a.name.localeCompare(b.name)), launcherExtensions: [] };
}

/** Saves the complete enabled selection from the installed extension list. */
export async function savePiExtensions(enabled: unknown, root?: string) {
  const { directory, extensions } = await listPiExtensions(root);
  const installed = new Set(extensions.map(extension => extension.name));
  if (!Array.isArray(enabled) || !enabled.every((name: unknown) => typeof name === 'string' && installed.has(name))) {
    throw new AppError('Select extensions installed in the Pi extensions directory.', {
      code: 'INVALID_PI_EXTENSIONS', statusCode: 400,
    });
  }
  await writePiResourceJson(path.join(path.dirname(directory), 'extensions.json'), { enabled: [...new Set(enabled)] });
  return listPiExtensions(root);
}
