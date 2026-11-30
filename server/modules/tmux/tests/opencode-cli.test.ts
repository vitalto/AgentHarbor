import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveOpenCodeProfile } from '@/modules/tmux/index.js';

test('discovers the effective profile with the PATH CLI and preserves native selectors', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-opencode-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'cli with spaces');
  await mkdir(bin);
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    AH_OPENCODE_CMD: '',
    XDG_DATA_HOME: path.join(root, 'data folder'),
    XDG_CONFIG_HOME: path.join(root, 'config folder'),
    OPENCODE_DB: 'client history.db',
  };
  const script = path.join(bin, 'debug-paths.cjs');
  await writeFile(script, `
    const path = require('node:path');
    if (process.argv.slice(2).join(' ') !== 'debug paths') process.exit(2);
    const data = path.join(process.env.XDG_DATA_HOME, 'opencode');
    console.log('data       ' + data);
    console.log('config     ' + path.join(process.env.XDG_CONFIG_HOME, 'opencode'));
    console.log('db         ' + path.join(data, process.env.OPENCODE_DB));
  `);
  const executable = path.join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  await writeFile(executable, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });

  const profile = await resolveOpenCodeProfile({ cwd: root, env });
  assert.equal(profile?.executable, 'opencode');
  assert.equal(profile.paths.data, path.join(root, 'data folder', 'opencode'));
  assert.equal(profile.paths.config, path.join(root, 'config folder', 'opencode'));
  assert.equal(profile.paths.database, path.join(root, 'data folder', 'opencode', 'client history.db'));
  assert.equal(profile.env.OPENCODE_DB, 'client history.db');
  assert.equal(profile.env.XDG_CONFIG_HOME, env.XDG_CONFIG_HOME);
  assert.equal(profile.toLocalPath(profile.paths.database), profile.paths.database);

  const explicit = await resolveOpenCodeProfile({ cwd: root, env: { ...env, AH_OPENCODE_CMD: executable } });
  assert.equal(explicit?.executable, executable);
  assert.deepEqual(explicit.paths, profile.paths);
  assert.equal(await resolveOpenCodeProfile({ cwd: root, env: { ...env, AH_OPENCODE_CMD: path.join(bin, 'missing') } }), null);
});

test('the Windows CLI keeps native profile paths and receives only valid WSL path translation', {
  skip: !process.env.AH_TEST_OPENCODE_WINDOWS_EXE,
}, async (t) => {
  const executable = process.env.AH_TEST_OPENCODE_WINDOWS_EXE!;
  const distro = process.env.WSL_DISTRO_NAME;
  assert.ok(distro);
  const root = await mkdtemp(path.join('/mnt/c/Users/Public', 'ah-opencode-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = await resolveOpenCodeProfile({ env: {
    ...process.env,
    AH_OPENCODE_CMD: executable,
    XDG_DATA_HOME: path.join(root, 'data folder'),
    XDG_CONFIG_HOME: path.join(root, 'config folder'),
    OPENCODE_CONFIG_DIR: path.join(root, 'override config'),
    OPENCODE_CLI_CONFIG_CONTENT: '{"prompt":{"paste":"full"}}',
    OPENCODE_DB: 'C:\\Users\\Public\\open code history.db',
    WSL_DISTRO_NAME: distro + '-other',
    WSLENV: 'OPENCODE_DB/p:XDG_DATA_HOME/u:AH_EXAMPLE',
  } });
  assert.ok(profile);
  assert.equal(profile.windowsInterop, true);
  assert.equal(profile.paths.database.toLowerCase(), 'c:\\users\\public\\open code history.db');
  assert.equal(profile.toLocalPath(profile.paths.database), '/mnt/c/Users/Public/open code history.db');
  assert.equal(profile.toLocalPath(profile.paths.data), path.join(root, 'data folder', 'opencode'));
  assert.equal(profile.toLocalPath(profile.paths.config), path.join(root, 'override config'));
  assert.equal(profile.toLocalPath(`\\\\wsl.localhost\\${distro.toUpperCase()}\\home\\fixture`), '/home/fixture');
  assert.equal(profile.toLocalPath(`//wsl$/${distro.toLowerCase()}/home/fixture`), '/home/fixture');
  const foreign = `\\\\wsl.localhost\\${distro}-other\\home\\fixture`;
  assert.equal(profile.toLocalPath(foreign), foreign);
  assert.match(profile.toNativePath(root), /^C:\\Users\\Public\\ah-opencode-profile-/i);
  assert.equal(profile.env.OPENCODE_DB, 'C:\\Users\\Public\\open code history.db');
  assert.match(profile.env.WSLENV ?? '', /(?:^|:)OPENCODE_DB(?::|$)/);
  assert.match(profile.env.WSLENV ?? '', /(?:^|:)OPENCODE_CONFIG_DIR\/p(?::|$)/);
  assert.match(profile.env.WSLENV ?? '', /(?:^|:)OPENCODE_CLI_CONFIG_CONTENT(?::|$)/);
  assert.match(profile.env.WSLENV ?? '', /(?:^|:)XDG_DATA_HOME\/p(?::|$)/);
  assert.match(profile.env.WSLENV ?? '', /(?:^|:)AH_EXAMPLE(?::|$)/);
});
