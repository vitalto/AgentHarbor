import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getGlobalImageAssetsDir, isImageAttachmentDescriptor, type ChatAttachmentDescriptor } from '@/shared/image-attachments.js';

type OwnedFile = { name: string; ino: string; created?: string; modified?: string };
type Staging = { directory: string; dev: string; ino: string; files: OwnedFile[] };

/** The native picker places the final result two rows above the focused composer. */
export function isExactOpenCodeFileOption(rows: string[], editorY: number, relative: string) {
  const option = (row: string | undefined) => /^\s*┃\s*([^┃]+?)\s*┃/.exec(row ?? '')?.[1].trim();
  return option(rows[editorY - 2]) === relative && !option(rows[editorY - 3]);
}

async function removeOwnedCopies(cwd: string, stage: Staging) {
  if (!/^ah-upload-[a-zA-Z0-9]{6}$/.test(stage.directory)) throw Error('Invalid OpenCode attachment directory.');
  const directory = path.join(cwd, stage.directory);
  const identity = await fs.lstat(directory, { bigint: true }).catch(() => null);
  if (!identity?.isDirectory() || String(identity.dev) !== stage.dev || String(identity.ino) !== stage.ino) return;
  // The last record is the completed copy; an earlier record covers a crash during publication.
  for (const file of new Map(stage.files.map(entry => [entry.name, entry])).values()) {
    if (path.basename(file.name) !== file.name || file.name === '.' || file.name === '..') continue;
    const filename = path.join(directory, file.name);
    const current = await fs.lstat(filename, { bigint: true }).catch(() => null);
    if (current?.isFile() && String(current.ino) === file.ino
      && (!file.created || file.created === String(current.birthtimeNs))
      && (file.modified === undefined || file.modified === String(current.mtimeNs))) await fs.unlink(filename);
  }
  await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOTEMPTY') throw error;
  });
}

// Read the previous publisher's interrupted rename only if its header and existing file list match this stage.
async function recoverLegacyManifest(filename: string, stage: Staging) {
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size > 64n * 1024n) return;
    let pending: Staging;
    try { pending = JSON.parse(await handle.readFile('utf8')); } catch { return; }
    if (!pending || pending.directory !== stage.directory || pending.dev !== stage.dev || pending.ino !== stage.ino
      || !Array.isArray(pending.files) || pending.files.length !== stage.files.length + 1
      || !pending.files.every(file => file && typeof file.name === 'string' && typeof file.ino === 'string' && typeof file.modified === 'string')
      || !stage.files.every((file, i) => file.name === pending.files[i].name && file.ino === pending.files[i].ino && file.modified === pending.files[i].modified)) return;
    stage.files = pending.files;
    const current = await fs.lstat(filename, { bigint: true }).catch(() => null);
    if (current?.ino === stat.ino && current.dev === stat.dev && current.mtimeNs === stat.mtimeNs) return stat;
  } finally { await handle.close(); }
}

/** The OpenCode terminal driver retains unfinished file mentions until they are accepted, cleared or the pane closes. */
export async function releaseOpenCodeAttachments(cwd: string, owner: string, options: { olderThan?: number } = {}) {
  const manifest = path.join(owner, 'attachments.json');
  const handle = await fs.open(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!handle) return;
  let raw: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 64 * 1024) throw Error('Invalid OpenCode attachment journal.');
    if (options.olderThan !== undefined && stat.mtimeMs > options.olderThan) return;
    raw = await handle.readFile('utf8');
  } finally { await handle.close(); }
  const [header, ...records] = raw.split('\n');
  const stage: Staging = JSON.parse(header);
  // Only a newline-terminated journal entry has committed. An interrupted append leaves the previous entry intact.
  for (const record of records.slice(0, -1)) if (record) stage.files.push(JSON.parse(record));
  const pending = records.length ? null : await recoverLegacyManifest(manifest + '.tmp', stage);
  await removeOwnedCopies(cwd, stage);
  if (pending) {
    const current = await fs.lstat(manifest + '.tmp', { bigint: true }).catch(() => null);
    if (current?.ino === pending.ino && current.dev === pending.dev && current.mtimeNs === pending.mtimeNs) await fs.unlink(manifest + '.tmp');
  }
  await fs.unlink(manifest);
}

/** Stages verified upload-store children for the OpenCode driver's native path paste and project-only mention menu. */
export async function stageOpenCodeAttachments(cwd: string, owner: string, descriptors: ChatAttachmentDescriptor[]) {
  const root = await fs.realpath(getGlobalImageAssetsDir()).catch(() => null);
  const inputs = descriptors.map((descriptor, index) => {
    const display = descriptor.name || path.basename(descriptor.path);
    const image = isImageAttachmentDescriptor(descriptor);
    // Keep an exact, short picker row on narrow terminals. The web transcript retains the full original name.
    const extension = path.extname(display || descriptor.path).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
    const stem = [...path.basename(display, path.extname(display))].slice(0, 20).join('')
      .replace(image ? /[^\p{L}\p{N} _.()-]/gu : /[^\p{L}\p{N}_.-]/gu, '_');
    const name = (index + 1) + '-' + (stem || 'file') + extension;
    const source = path.resolve(getGlobalImageAssetsDir(), descriptor.path);
    if (!root || path.dirname(source) !== path.resolve(getGlobalImageAssetsDir())) throw Error('Unavailable OpenCode attachment: ' + display);
    return { display, image, name, source: path.join(root, path.basename(source)) };
  });
  const directory = await fs.mkdtemp(path.join(cwd, 'ah-upload-')).catch(() => {
    throw Error('Cannot stage OpenCode attachment in this project: ' + inputs[0].display);
  });
  // The picker refreshes the project index when its query changes. Give each ordinary upload a unique basename.
  for (const file of inputs) if (!file.image) file.name = path.basename(directory).slice(-6) + '-' + file.name;
  const identity = await fs.stat(directory, { bigint: true });
  const staging: Staging = { directory: path.basename(directory), dev: String(identity.dev), ino: String(identity.ino), files: [] };
  const manifest = path.join(owner, 'attachments.json');
  await fs.writeFile(manifest, JSON.stringify(staging) + '\n', { flag: 'wx', mode: 0o600 })
    .catch(async error => { await fs.rmdir(directory); throw error; });
  try {
    for (const { source, display, name } of inputs) {
      try {
        const original = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!(await original.stat()).isFile()) throw Error();
          const filename = path.join(directory, name);
          const copy = await fs.open(filename, 'wx', 0o600);
          try {
            const created = await copy.stat({ bigint: true });
            const file: OwnedFile = { name, ino: String(created.ino), created: String(created.birthtimeNs) };
            staging.files.push(file);
            const append = () => fs.appendFile(manifest, JSON.stringify(file) + '\n',
              { flag: constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW });
            await append();
            await copy.writeFile(await original.readFile());
            file.modified = String((await copy.stat({ bigint: true })).mtimeNs);
            await append();
          } finally { await copy.close(); }
        } finally { await original.close(); }
      } catch { throw Error('Unavailable OpenCode attachment: ' + display); }
    }
    return inputs.map(file => ({ display: file.display, image: file.image, relative: staging.directory + '/' + file.name }));
  } catch (error) {
    // A failed journal write still has its owned file handle identity in memory.
    await removeOwnedCopies(cwd, staging);
    await fs.unlink(manifest);
    throw error;
  }
}
