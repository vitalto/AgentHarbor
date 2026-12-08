# Antigravity Patcher Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an AgentHarbor plugin that downloads `agy-manager` from GitHub and patches the Antigravity CLI on a button press, with status, restore, and no terminal window.

**Architecture:** App-slot plugin (`plugins/antigravity-patcher`) with a local HTTP server that AgentHarbor starts and proxies under `/api/plugins/antigravity-patcher/rpc/*`. Pure helpers (paths, status parsing, download, discovery) live in `patcher-store.mjs`; endpoint logic in `patcher-app.mjs`; `server.mjs` only wires HTTP. The page is plain DOM like `plugins/pages`.

**Tech Stack:** Node 22 ESM, `node:test`, global `fetch`, no new dependencies. Python 3 for `manager.py`.

**Spec:** `docs/superpowers/specs/2026-12-08-antigravity-patcher-plugin-design.md`

## Global Constraints

- No new npm dependencies.
- Patching is manual only; no auto-patch on boot, page load, or session launch.
- Never run commands through a shell; always `spawn(command, argsArray)`.
- One patch/restore command at a time; serialize requests.
- Command timeout 120 s, output capped at 8 KB.
- The plugin never patches a test copy during automated tests; live patch checks use a copy of `agy.exe`.
- Plugin data lives in `~/.agentharbor/plugin-data/antigravity-patcher/`.
- `manager.py` source: `https://raw.githubusercontent.com/QNIX-Dev/eligibility-antigravity-patcher/main/manager.py`.

## Review Focus

- `agy.exe` is running while Patch is pressed: the patcher fails on the locked file; the page must show the error, stay responsive, and re-enable buttons.
- GitHub is unreachable on first open: the page must show a download error and an Update script retry, not a blank state.
- `agy.exe` is installed outside `%LOCALAPPDATA%`: a custom path in settings must be used.
- Rapid repeated clicks: requests must serialize, so two patches never write the same file concurrently.
- Large binary on slow disk: a hung command must be killed at the timeout and reported as timed out.

---

### Task 1: Plugin scaffold and test wiring

**Files:**
- Create: `plugins/antigravity-patcher/manifest.json`
- Create: `plugins/antigravity-patcher/icon.svg`
- Create: `plugins/antigravity-patcher/README.md`
- Modify: `package.json` (`test` and `lint` scripts)

**Interfaces:**
- Produces: installed plugin name `antigravity-patcher`, slot `app`, server entry `server.mjs`, UI entry `index.js`.

- [ ] **Step 1: Create `manifest.json`**

```json
{
  "name": "antigravity-patcher",
  "displayName": "Antigravity Patcher",
  "version": "0.1.0",
  "description": "Patch the Antigravity CLI eligibility gate, using a copy of agy-manager downloaded from GitHub.",
  "author": "vitalto",
  "icon": "icon.svg",
  "type": "module",
  "slot": "app",
  "entry": "index.js",
  "server": "server.mjs"
}
```

- [ ] **Step 2: Create `icon.svg`**

A 24x24 wrench outline using `currentColor`, no `<style>` or script tags (those are stripped by the host).

- [ ] **Step 3: Create `README.md`**

Install with `ln -s /path/to/agentharbor/plugins/antigravity-patcher ~/.agentharbor/plugins/antigravity-patcher`, restart or reload, open the sidebar page. Buttons: Patch, Restore, Refresh, Update script. Settings: custom `agy.exe` path and Python path.

- [ ] **Step 4: Extend npm scripts**

In `package.json`, change the test glob `plugins/pages/*.test.mjs` to `plugins/*/*.test.mjs`, and the lint target `plugins/pages/` to `plugins/`.

- [ ] **Step 5: Verify**

Run: `npm test`
Expected: existing tests pass with the wider glob (no new tests yet).

- [ ] **Step 6: Commit**

```bash
git add plugins/antigravity-patcher package.json
git commit -m "feat(plugin): scaffold Antigravity patcher plugin"
```

---

### Task 2: Path, status, and argument helpers

**Files:**
- Create: `plugins/antigravity-patcher/patcher-store.mjs`
- Test: `plugins/antigravity-patcher/patcher-store.test.mjs`

**Interfaces:**
- Produces:
  - `toWslPath(value: string): string | null`
  - `toWindowsPath(value: string): string | null`
  - `parseStatus(output: string): { state: 'patched' | 'unpatched' | 'not-found' | 'unknown'; target: string | null }`
  - `buildManagerArgs(input: { scriptPath: string; agyPath: string | null; action: 'status' | 'patch' | 'restore' }): string[]`

- [ ] **Step 1: Write failing tests**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildManagerArgs, parseStatus, toWindowsPath, toWslPath } from './patcher-store.mjs';

test('translates Windows drive paths to WSL mount paths', () => {
  assert.equal(toWslPath('C:\\Users\\me\\agy.exe'), '/mnt/c/Users/me/agy.exe');
  assert.equal(toWslPath('D:/Tools/agy.exe'), '/mnt/d/Tools/agy.exe');
  assert.equal(toWslPath('/usr/bin/agy'), null);
  assert.equal(toWslPath('\\\\server\\share\\agy.exe'), null);
});

test('translates WSL mount paths back to Windows paths', () => {
  assert.equal(toWindowsPath('/mnt/c/Users/me/agy.exe'), 'C:\\Users\\me\\agy.exe');
  assert.equal(toWindowsPath('C:\\Users\\me\\agy.exe'), null);
});

test('parses patched, unpatched, and missing status output', () => {
  assert.deepEqual(
    parseStatus('  target: C:\\x\\agy.exe\n  [ok] status: unpatched\n'),
    { state: 'unpatched', target: 'C:\\x\\agy.exe' },
  );
  assert.deepEqual(parseStatus('  [ok] status: patched\n'), { state: 'patched', target: null });
  assert.deepEqual(parseStatus('  [!!] not found (use --path-cli to point at it)\n'), { state: 'not-found', target: null });
  assert.deepEqual(parseStatus(''), { state: 'unknown', target: null });
});

test('builds manager.py arguments with an explicit target', () => {
  assert.deepEqual(
    buildManagerArgs({ scriptPath: '/p/manager.py', agyPath: 'C:\\x\\agy.exe', action: 'patch' }),
    ['/p/manager.py', '--path-cli', 'C:\\x\\agy.exe', 'patch', 'cli'],
  );
  assert.deepEqual(
    buildManagerArgs({ scriptPath: '/p/manager.py', agyPath: null, action: 'status' }),
    ['/p/manager.py', 'status', 'cli'],
  );
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: FAIL, module exports not found.

- [ ] **Step 3: Implement the helpers**

Implement in `patcher-store.mjs`:

- `toWslPath`: match `^([A-Za-z]):[\\/](.*)$`, lowercase the drive, convert backslashes to `/`, return `/mnt/<drive>/<rest>`. Return `null` for anything else.
- `toWindowsPath`: match `^/mnt/([a-zA-Z])/(.*)$`, return `<DRIVE>:\\<rest with / -> \\>`. Return `null` otherwise.
- `parseStatus`: strip ANSI escapes, match `status:\s*(patched|unpatched)\b` first, then `not found`; `target:` from `/target:\s*(.+)$/m`.
- `buildManagerArgs`: `[scriptPath, ...(agyPath ? ['--path-cli', agyPath] : []), action, 'cli']`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add plugins/antigravity-patcher/patcher-store.mjs plugins/antigravity-patcher/patcher-store.test.mjs
git commit -m "feat(plugin): add patcher path and status helpers"
```

---

### Task 3: Command runner with timeout and output cap

**Files:**
- Modify: `plugins/antigravity-patcher/patcher-store.mjs`
- Test: `plugins/antigravity-patcher/patcher-store.test.mjs`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `capOutput(text: string, maxBytes?: number): string`
  - `runCommand(input: { command: string; args: string[]; timeoutMs?: number; maxBytes?: number; spawnImpl?: typeof import('node:child_process').spawn; cwd?: string }): Promise<{ code: number | null; output: string; timedOut: boolean }>`

- [ ] **Step 1: Write failing tests**

```js
import { capOutput, runCommand } from './patcher-store.mjs';

test('caps output from the end and marks truncation', () => {
  assert.equal(capOutput('abcdefghij', 4), '... (truncated)\nghij');
  assert.equal(capOutput('short', 100), 'short');
});

test('runs a command and collects stdout and stderr', async () => {
  const result = await runCommand({
    command: process.execPath,
    args: ['-e', 'console.log("out"); console.error("err")'],
  });
  assert.equal(result.code, 0);
  assert.match(result.output, /out/);
  assert.match(result.output, /err/);
  assert.equal(result.timedOut, false);
});

test('kills a hung command at the timeout', async () => {
  const result = await runCommand({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 5000)'],
    timeoutMs: 100,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: FAIL, `capOutput`/`runCommand` not exported.

- [ ] **Step 3: Implement**

- `MAX_OUTPUT_BYTES = 8 * 1024`, `COMMAND_TIMEOUT_MS = 120_000` exported.
- `capOutput` slices the last `maxBytes` (byte-aware via `Buffer`), prefixes `... (truncated)\n` when cut.
- `runCommand` spawns with `stdio: ['ignore', 'pipe', 'pipe']`, appends both streams, buffers as strings, resolves on `close`, and on timeout sends `SIGKILL`, sets `timedOut: true`, `code: null`. Guard against double resolve.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add plugins/antigravity-patcher/patcher-store.mjs plugins/antigravity-patcher/patcher-store.test.mjs
git commit -m "feat(plugin): add timed command runner"
```

---

### Task 4: Script download and settings

**Files:**
- Modify: `plugins/antigravity-patcher/patcher-store.mjs`
- Test: `plugins/antigravity-patcher/patcher-store.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `SCRIPT_URL: string`, `SCRIPT_FILENAME = 'manager.py'`
  - `readConfig(configPath: string): { agyPath: string; pythonPath: string }`
  - `writeConfig(configPath: string, input: Partial<{ agyPath: string; pythonPath: string }>): { agyPath: string; pythonPath: string }`
  - `ensureScript(input: { dir: string; fetchImpl?: typeof fetch }): Promise<{ path: string; downloaded: boolean }>`
  - `downloadScript(input: { dir: string; fetchImpl?: typeof fetch }): Promise<{ path: string }>`

- [ ] **Step 1: Write failing tests**

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureScript, readConfig, writeConfig } from './patcher-store.mjs';

test('downloads manager.py once and reuses it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, text: async () => 'print(1)\n' }; };
  const first = await ensureScript({ dir, fetchImpl });
  const second = await ensureScript({ dir, fetchImpl });
  assert.equal(first.downloaded, true);
  assert.equal(second.downloaded, false);
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(first.path, 'utf8'), 'print(1)\n');
});

test('reports a failed download with the HTTP status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  const fetchImpl = async () => ({ ok: false, status: 503, text: async () => '' });
  await assert.rejects(() => ensureScript({ dir, fetchImpl }), /download failed \(503\)/i);
});

test('round-trips settings and writes owner-only config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  const configPath = path.join(dir, 'config.json');
  assert.deepEqual(readConfig(configPath), { agyPath: '', pythonPath: '' });
  writeConfig(configPath, { agyPath: ' C:\\x\\agy.exe ', pythonPath: '' });
  assert.deepEqual(readConfig(configPath), { agyPath: 'C:\\x\\agy.exe', pythonPath: '' });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: FAIL, exports missing.

- [ ] **Step 3: Implement**

- `ensureScript` creates `dir`, returns `{ path, downloaded: false }` when `manager.py` exists; otherwise calls `downloadScript`.
- `downloadScript` fetches `SCRIPT_URL`, throws `manager.py download failed (<status>)` on non-2xx, writes to `manager.py.tmp` then renames. Create `dir` with `{ recursive: true }`.
- `readConfig`/`writeConfig` normalize to exactly `{ agyPath, pythonPath }`, trim strings, write `{ mode: 0o600 }`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add plugins/antigravity-patcher/patcher-store.mjs plugins/antigravity-patcher/patcher-store.test.mjs
git commit -m "feat(plugin): download manager.py and store settings"
```

---

### Task 5: Locate the installed agy.exe

**Files:**
- Modify: `plugins/antigravity-patcher/patcher-store.mjs`
- Test: `plugins/antigravity-patcher/patcher-store.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `agyFromWhereOutput(output: string): string | null`
  - `defaultAgyCandidates(input: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; userNames?: string[] }): string[]`
  - `findAgyPath(input: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; userNames?: string[]; existsSync?: (p: string) => boolean; run: (command: string, args: string[]) => Promise<{ code: number | null; output: string }> }): Promise<string | null>`

- [ ] **Step 1: Write failing tests**

```js
import { agyFromWhereOutput, defaultAgyCandidates, findAgyPath } from './patcher-store.mjs';

test('reads the first path from where output', () => {
  assert.equal(agyFromWhereOutput('C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe\r\n'), 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.equal(agyFromWhereOutput('INFO: Could not find files\n'), null);
});

test('offers Windows and WSL fallback candidates', () => {
  assert.deepEqual(
    defaultAgyCandidates({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } }),
    ['C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe'],
  );
  assert.deepEqual(
    defaultAgyCandidates({ platform: 'linux', env: {}, userNames: ['me', 'you'] }),
    ['/mnt/c/Users/me/AppData/Local/agy/bin/agy.exe', '/mnt/c/Users/you/AppData/Local/agy/bin/agy.exe'],
  );
});

test('falls back to a standard install path when where fails', async () => {
  const found = await findAgyPath({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    run: async () => ({ code: 1, output: 'not found' }),
    existsSync: (p) => p.endsWith('agy.exe'),
  });
  assert.equal(found, 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: FAIL, exports missing.

- [ ] **Step 3: Implement**

- `findAgyPath`: on `linux` run `cmd.exe` with `['/c', 'where', 'agy.exe']`, on `win32` run `where` with `['agy.exe']`. Parse the output, return the first existing path. If the command fails or the path does not exist, check `defaultAgyCandidates` in order with `existsSync`.
- `defaultAgyCandidates` as tested.
- Never throw when `cmd.exe` is missing; catch and fall through.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test plugins/antigravity-patcher/patcher-store.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add plugins/antigravity-patcher/patcher-store.mjs plugins/antigravity-patcher/patcher-store.test.mjs
git commit -m "feat(plugin): locate Antigravity CLI"
```

---

### Task 6: Endpoint logic and HTTP server

**Files:**
- Create: `plugins/antigravity-patcher/patcher-app.mjs`
- Create: `plugins/antigravity-patcher/server.mjs`
- Test: `plugins/antigravity-patcher/patcher-app.test.mjs`

**Interfaces:**
- Consumes: all `patcher-store.mjs` exports.
- Produces:
  - `createPatcherApp(input: { dataDir: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; spawnImpl?: typeof import('node:child_process').spawn; fetchImpl?: typeof fetch; run?: (command: string, args: string[]) => Promise<{ code: number | null; output: string; timedOut?: boolean }>; findAgy?: (input: object) => Promise<string | null> })`
  - `app.handle(request: { method: string; path: string; body?: unknown }): Promise<{ status: number; payload: unknown }>`
  - `server.mjs` starts `http.createServer` on `127.0.0.1:0`, prints `{"ready":true,"port":<n>}`.

- [ ] **Step 1: Write failing tests**

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPatcherApp } from './patcher-app.mjs';

function makeApp(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-app-'));
  const calls = [];
  const app = createPatcherApp({
    dataDir,
    platform: 'linux',
    env: {},
    fetchImpl: async () => ({ ok: true, text: async () => 'print(1)\n' }),
    findAgy: async () => 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
    run: async (command, args) => {
      calls.push({ command, args });
      return { code: 0, output: args.includes('patch') ? '  [ok] CLI patched\n' : '  target: C:\\x\\agy.exe\n  [ok] status: unpatched\n', timedOut: false };
    },
    ...overrides,
  });
  return { app, calls, dataDir };
}

test('GET /state downloads the script, finds agy, and reports status', async () => {
  const { app, calls } = makeApp();
  const { status, payload } = await app.handle({ method: 'GET', path: '/state' });
  assert.equal(status, 200);
  assert.equal(payload.scriptInstalled, true);
  assert.equal(payload.agyPath, 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.equal(payload.state.state, 'unpatched');
  assert.equal(calls[0].args.at(-2), 'status');
});

test('POST /action patch runs patch cli and refreshes status', async () => {
  const { app, calls } = makeApp();
  const { payload } = await app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } });
  assert.match(payload.output, /CLI patched/);
  assert.equal(calls.filter((c) => c.args.includes('patch')).length, 1);
});

test('custom agy path from PUT /config is used instead of discovery', async () => {
  const { app, calls } = makeApp();
  await app.handle({ method: 'PUT', path: '/config', body: { agyPath: '/opt/agy.exe', pythonPath: '' } });
  await app.handle({ method: 'GET', path: '/state' });
  const statusCall = calls.find((c) => c.args.includes('status'));
  assert.equal(statusCall.args[2], '/opt/agy.exe');
});

test('requests serialize instead of running concurrently', async () => {
  let active = 0;
  let maxActive = 0;
  const { app } = makeApp({
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { code: 0, output: 'status: unpatched\n' };
    },
  });
  await Promise.all([
    app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } }),
    app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } }),
  ]);
  assert.equal(maxActive, 1);
});

test('timeout is reported as an error payload, not an exception', async () => {
  const { app } = makeApp({ run: async () => ({ code: null, output: '', timedOut: true }) });
  const { payload } = await app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } });
  assert.match(payload.error, /timed out/i);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test plugins/antigravity-patcher/patcher-app.test.mjs`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `patcher-app.mjs`**

- `app.handle` routes:
  - `GET /state`: ensure script, resolve config, find agy if no configured path, run `status cli`, return `{ agyPath, python, scriptPath, scriptInstalled, configured, output, state }`.
  - `POST /action`: validate `action` in `patch|restore`; run `patch cli` or `restore cli`; on success re-run status; return `{ action, output, state, code, timedOut }`; on timeout `{ error: 'Patch command timed out' }`.
  - `POST /script`: `downloadScript`, return `{ scriptInstalled: true }`.
  - `PUT /config`: `writeConfig`, return `{ configured }`.
  - Unknown route: 404 `{ error: 'Unknown route <method> <path>' }`.
- Serialize all routes through a promise queue.
- Python: `configured.pythonPath || (platform === 'win32' ? 'python' : 'python3')`. If Linux and the interpreter ends in `.exe`, translate script and agy paths with `toWindowsPath`; otherwise translate agy with `toWslPath`.
- Wrap errors as `{ error: message }`, status 200 (host turns non-2xx into a bare "RPC error").

- [ ] **Step 4: Implement `server.mjs`**

Read `AH_PATCHER_DATA_DIR` or `path.join(os.homedir(), '.agentharbor', 'plugin-data', 'antigravity-patcher')`; read JSON bodies up to 64 KB; call `app.handle`; always answer 200 with JSON; print the ready line. Exit on listen error.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test plugins/antigravity-patcher/patcher-app.test.mjs`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add plugins/antigravity-patcher/patcher-app.mjs plugins/antigravity-patcher/patcher-app.test.mjs plugins/antigravity-patcher/server.mjs
git commit -m "feat(plugin): add patcher server endpoints"
```

---

### Task 7: Plugin page

**Files:**
- Create: `plugins/antigravity-patcher/index.js`

**Interfaces:**
- Consumes: `hostApi.rpc(method, path, body)` from AgentHarbor (`GET /state`, `POST /action`, `POST /script`, `PUT /config`).
- Produces: `mount(container, hostApi)` and `unmount()`.

- [ ] **Step 1: Build the page**

Plain DOM, AgentHarbor theme variables (`hsl(var(--background))`, `--foreground`, `--border`, `--muted-foreground`, `--radius`), like `plugins/pages/index.js`. Content:

- Header: title, status badge (`patched` green, `unpatched` amber, `not found` gray, `unknown` red), Refresh button.
- Target row: the resolved `agy.exe` path.
- Actions: **Patch** (primary), **Restore** (secondary), disabled while busy or when status is `not-found`.
- Output block: last command output in `<pre>`, hidden when empty.
- Settings `<details>`: `agy.exe` path, Python path, Save, and **Update script**. Saves via `PUT /config`, then refreshes state.
- On mount: `GET /state`; on error show the message and an Update script button.
- Strings in English and Russian, chosen from `navigator.language.startsWith('ru')`.
- Busy state disables all buttons and shows "Patching..." / "Restoring..." / "Downloading...".

- [ ] **Step 2: Manual check with the plugin server**

Run locally:

```bash
AH_PATCHER_DATA_DIR=$(mktemp -d) node plugins/antigravity-patcher/server.mjs
curl -s http://127.0.0.1:<port>/state
```

Expected: JSON with `agyPath`, `scriptInstalled: true`, `state`, no stack trace.

- [ ] **Step 3: Commit**

```bash
git add plugins/antigravity-patcher/index.js
git commit -m "feat(plugin): add Antigravity patcher page"
```

---

### Task 8: Install and verify live

**Files:**
- Modify: none in the repo (deployment only).

- [ ] **Step 1: Run the repository checks**

Run: `npm test`, `npm run lint`, `npm run typecheck`
Expected: all pass.

- [ ] **Step 2: Install into the running server**

In WSL, make the plugin visible to `/home/vital/agentharbor` (pull the commit there first), then:

```bash
ln -s /home/vital/agentharbor/plugins/antigravity-patcher ~/.agentharbor/plugins/antigravity-patcher
```

Reload the AgentHarbor page and open the Antigravity Patcher item in the sidebar.

- [ ] **Step 3: Live status check**

The page should show the real `agy.exe` path and `unpatched` (or `patched`). If it shows a download error, the Update script button must retry.

- [ ] **Step 4: Safe patch/restore check on a copy**

Copy `agy.exe` and its absence of `.agybak` into a temp dir, set the plugin's `agy.exe` path to the copy, press Patch, expect `CLI patched`, press Restore, expect `restored`. Reset the path setting to empty.

- [ ] **Step 5: Report**

Tell the user the plugin is installed and that patching the real `agy.exe` requires closing the open `agy` window first; after patching, restart the session.
