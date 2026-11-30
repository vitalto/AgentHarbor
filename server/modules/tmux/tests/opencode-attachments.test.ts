import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isExactOpenCodeFileOption, releaseOpenCodeAttachments, stageOpenCodeAttachments } from '../opencode-attachments.js';

test('OpenCode staging only cleans its own copy and rejects a substituted upload', { skip: process.platform === 'win32' }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-upload-test-'));
  const previous = process.env.HOME;
  process.env.HOME = temp;
  t.after(async () => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; await fs.rm(temp, { recursive: true, force: true }); });
  const uploads = path.join(temp, '.agentharbor', 'assets');
  const cwd = path.join(temp, 'project');
  const owner = path.join(temp, 'observer');
  await Promise.all([uploads, cwd, owner].map(directory => fs.mkdir(directory, { recursive: true })));
  const selected = { path: 'note.txt', name: 'Selected note.txt' };
  const upload = path.join(uploads, selected.path);
  await fs.writeFile(upload, 'original');
  const [copy] = await stageOpenCodeAttachments(cwd, owner, [selected]);
  const stagedFile = path.join(cwd, copy.relative);
  assert.equal(await fs.readFile(stagedFile, 'utf8'), 'original');
  // The old publisher could stop after writing the new manifest but before renaming it.
  const stat = await fs.stat(stagedFile, { bigint: true });
  const dirStat = await fs.stat(path.dirname(stagedFile), { bigint: true });
  const old = { directory: path.dirname(copy.relative), ino: String(dirStat.ino), dev: String(dirStat.dev), files: [] };
  const manifest = path.join(owner, 'attachments.json');
  await fs.writeFile(manifest, JSON.stringify(old));
  await fs.writeFile(manifest + '.tmp', JSON.stringify({ ...old, files: [
    { name: path.basename(stagedFile), ino: String(stat.ino), modified: String(stat.mtimeNs) },
  ] }));
  await releaseOpenCodeAttachments(cwd, owner);
  assert.deepEqual(await fs.readdir(cwd), []);
  assert.deepEqual(await fs.readdir(owner), []);

  // A foreign/replaced sidecar cannot block this pane's future uploads or get removed as AH's property.
  await fs.writeFile(manifest + '.tmp', 'user replacement');
  await assert.rejects(stageOpenCodeAttachments(cwd, owner, [selected, { path: 'missing.txt' }]), /missing.txt/);
  assert.deepEqual(await fs.readdir(cwd), []);
  // The original upload copy already exists when writing its identity fails.
  const append = t.mock.method(fs, 'appendFile', async () => { throw Error('fixture journal unavailable'); });
  await assert.rejects(stageOpenCodeAttachments(cwd, owner, [selected]), /Selected note.txt/);
  append.mock.restore();
  assert.deepEqual(await fs.readdir(cwd), []);
  assert.deepEqual(await fs.readdir(owner), ['attachments.json.tmp']);
  const [next] = await stageOpenCodeAttachments(cwd, owner, [selected]);
  const nextFile = path.join(cwd, next.relative);
  // Replace by rename so its inode is distinct even on filesystems which recycle deleted inode numbers.
  const replacement = path.join(temp, 'replacement');
  await fs.writeFile(replacement, 'user edit');
  await fs.rename(replacement, nextFile);
  await releaseOpenCodeAttachments(cwd, owner);
  assert.equal(await fs.readFile(nextFile, 'utf8'), 'user edit');
  await fs.unlink(upload);
  await fs.symlink(nextFile, upload);
  await assert.rejects(stageOpenCodeAttachments(cwd, owner, [selected]), /Selected note.txt/);
  assert.deepEqual(await fs.readdir(owner), ['attachments.json.tmp']);
  assert.equal(await fs.readFile(manifest + '.tmp', 'utf8'), 'user replacement');
});

test('OpenCode attachment retention deletes an expired owned staged copy only', { skip: process.platform === 'win32' }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-upload-retention-'));
  const previous = process.env.HOME;
  process.env.HOME = temp;
  t.after(async () => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; await fs.rm(temp, { recursive: true, force: true }); });
  const uploads = path.join(temp, '.agentharbor', 'assets');
  const cwd = path.join(temp, 'project');
  const observer = path.join(temp, 'observer');
  await Promise.all([uploads, cwd, observer].map(directory => fs.mkdir(directory, { recursive: true })));
  const upload = path.join(uploads, 'note.txt');
  await fs.writeFile(upload, 'original upload');
  const [copy] = await stageOpenCodeAttachments(cwd, observer, [{ path: 'note.txt' }]);
  const stagedFile = path.join(cwd, copy.relative);
  const unrelatedFile = path.join(path.dirname(stagedFile), 'user.txt');
  await fs.writeFile(unrelatedFile, 'belongs to the user');
  const manifest = path.join(observer, 'attachments.json');
  const day = 86_400_000;
  const now = (await fs.stat(manifest)).mtimeMs;
  await releaseOpenCodeAttachments(cwd, observer, { olderThan: now - day });
  assert.equal(await fs.readFile(stagedFile, 'utf8'), 'original upload');
  await releaseOpenCodeAttachments(cwd, observer, { olderThan: now + day });
  await assert.rejects(fs.access(stagedFile), { code: 'ENOENT' });
  assert.equal(await fs.readFile(unrelatedFile, 'utf8'), 'belongs to the user');
  assert.equal(await fs.readFile(upload, 'utf8'), 'original upload');
});

test('OpenCode picker requires one complete staged path in the result row above the composer', () => {
  const relative = 'ah-upload-Fx9as1/Fx9as1-2-Заметка_дня.txt';
  const row = (value: string) => '  ┃ ' + value + '   ┃';
  assert.equal(isExactOpenCodeFileOption(['', row(relative), '', 'composer'], 3, relative), true);
  for (const other of [relative.slice(1), 'other/' + relative, relative + '.bak', 'other/' + path.basename(relative)]) {
    assert.equal(isExactOpenCodeFileOption(['', row(other), '', 'composer'], 3, relative), false);
  }
  assert.equal(isExactOpenCodeFileOption([row('other'), row(relative), '', 'composer'], 3, relative), false);
});
