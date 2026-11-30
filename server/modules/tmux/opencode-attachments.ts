import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getGlobalImageAssetsDir, isImageAttachmentDescriptor, type ChatAttachmentDescriptor } from '@/shared/image-attachments.js';

type Staging = {
  directory: string;
  dev: string;
  ino: string;
  files: Array<{ name: string; ino: string; modified: string }>;
};

/** The OpenCode terminal driver retains unfinished file mentions until the composer is empty or the pane closes. */
export async function releaseOpenCodeAttachments(cwd: string, owner: string) {
  const manifest = path.join(owner, 'attachments.json');
  const raw = await fs.readFile(manifest, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!raw) return;
  const stage: Staging = JSON.parse(raw);
  if (!/^ah-upload-[a-zA-Z0-9]{6}$/.test(stage.directory)) throw Error('Invalid OpenCode attachment directory.');
  const directory = path.join(cwd, stage.directory);
  const identity = await fs.lstat(directory, { bigint: true }).catch(() => null);
  if (identity?.isDirectory() && String(identity.dev) === stage.dev && String(identity.ino) === stage.ino) {
    for (const file of stage.files) {
      if (path.basename(file.name) !== file.name || file.name === '.' || file.name === '..') continue;
      const filename = path.join(directory, file.name);
      const current = await fs.lstat(filename, { bigint: true }).catch(() => null);
      if (current?.isFile() && String(current.ino) === file.ino && String(current.mtimeNs) === file.modified) await fs.unlink(filename);
    }
    await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOTEMPTY') throw error;
    });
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
  const identity = await fs.stat(directory, { bigint: true });
  const staging: Staging = { directory: path.basename(directory), dev: String(identity.dev), ino: String(identity.ino), files: [] };
  await fs.writeFile(path.join(owner, 'attachments.json'), JSON.stringify(staging), { flag: 'wx', mode: 0o600 })
    .catch(async error => { await fs.rmdir(directory); throw error; });
  try {
    for (const { source, display, name } of inputs) {
      try {
        const original = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!(await original.stat()).isFile()) throw Error();
          const filename = path.join(directory, name);
          await fs.writeFile(filename, await original.readFile(), { flag: 'wx', mode: 0o600 });
          const staged = await fs.lstat(filename, { bigint: true });
          staging.files.push({ name, ino: String(staged.ino), modified: String(staged.mtimeNs) });
          const manifest = path.join(owner, 'attachments.json');
          await fs.writeFile(manifest + '.tmp', JSON.stringify(staging), { flag: 'wx', mode: 0o600 });
          await fs.rename(manifest + '.tmp', manifest);
        } finally { await original.close(); }
      } catch { throw Error('Unavailable OpenCode attachment: ' + display); }
    }
    return inputs.map(file => ({ display: file.display, image: file.image, relative: staging.directory + '/' + file.name }));
  } catch (error) {
    await releaseOpenCodeAttachments(cwd, owner);
    throw error;
  }
}
