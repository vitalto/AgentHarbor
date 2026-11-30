import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { releaseOpenCodeAttachments, stageOpenCodeAttachments } from '../opencode-attachments.js';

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
  // Replace by rename so its inode is distinct even on filesystems which recycle deleted inode numbers.
  const replacement = path.join(temp, 'replacement');
  await fs.writeFile(replacement, 'user edit');
  await fs.rename(replacement, stagedFile);
  await releaseOpenCodeAttachments(cwd, owner);
  assert.equal(await fs.readFile(stagedFile, 'utf8'), 'user edit');
  await fs.unlink(upload);
  await fs.symlink(stagedFile, upload);
  await assert.rejects(stageOpenCodeAttachments(cwd, owner, [selected]), /Selected note.txt/);
  assert.deepEqual(await fs.readdir(owner), []);
});
