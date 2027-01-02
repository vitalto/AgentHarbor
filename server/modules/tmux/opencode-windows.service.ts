import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse, type ParseError } from 'jsonc-parser';

import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import { findApplicationRoot } from '@/shared/index.js';
import type { OpenCodeBackgroundTask, OpenCodeNativeModel, OpenCodePendingDialog, OpenCodeRuntimeSnapshot, OpenCodeSelection, OpenCodeSelectionSnapshot } from '@/shared/types.js';

import { isExactOpenCodeFileOption, releaseOpenCodeAttachments, stageOpenCodeAttachments } from './opencode-attachments.js';
import { readAgentConfig } from './agent-config.js';
import { chooseOpenCodeDialog } from './opencode-dialog-control.js';
import { readOpenCodeDialog } from './opencode-dialog.js';
import { openCodeTerminalEnvironment, resolveOpenCodeProfile, withOpenCodeTerminalLaunch, type OpenCodeProfile } from './opencode-cli.js';
import { chooseOpenCodeSelection } from './opencode-selection.js';
import { tmuxService, type AgentPane, type TmuxService } from './tmux.service.js';

type Target = { appId: string; cwd: string; sessionId: string | null };
type Holder = Target & {
  pane: AgentPane; generation: string; nativeCwd: string; windows: boolean; initialSessionId: string | null;
};
type Event = { seq: number; type: string; sessionID: string; data: Record<string, unknown> };
type Snapshot = {
  generation: string; paneId: string; pid: number; at: number; cwd: string; challenge: string;
  route: string; routeEpoch: number; sessionID: string | null; firstSession: string | null;
  dialog?: OpenCodePendingDialog | null; focused?: string | null;
  editor: { y: number; height: number } | null; draft: string | null; activity: 'active' | 'idle' | 'waiting' | 'unknown';
  lastUser: { id: string; digest: string } | null;
  receipt: { seq: number; id: string; sessionID: string; digest: string } | null;
  selection?: OpenCodeSelectionSnapshot | null;
  agent?: string | null;
  turn: number | null; cursor: number; model: OpenCodeNativeModel | null;
  runtime?: OpenCodeRuntimeSnapshot | null;
};
type RuntimeGuard = (snapshot: Snapshot) => boolean;
type ObserverOwnership = { appId: string; generation: string; cwd: string; socket: string; windowId: string; paneId: string; panePid: number };
const tag = '@agentharbor-opencode';
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const emptyDraft = digest('');
// Several readers can use the same on-disk observer (including during server reinitialization).
const pendingSamples = new Map<string, Promise<Snapshot>>();
const sleep = () => delay(35);
const appRoot = findApplicationRoot(fileURLToPath(new URL('.', import.meta.url)));

function samePath(a: string, b: string, windows: boolean) {
  return windows ? path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
}

function jsonConfig(text: string) {
  const errors: ParseError[] = [];
  const config = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !config || Array.isArray(config) || typeof config !== 'object') throw Error('Invalid OpenCode CLI configuration.');
  return config as Record<string, unknown>;
}

async function launchEnv(profile: OpenCodeProfile, dir: string, target: Target) {
  const configDir = profile.toLocalPath(profile.paths.config);
  const disk = await fs.readFile(path.join(configDir, 'cli.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  const inline = jsonConfig(profile.env.OPENCODE_CLI_CONFIG_CONTENT || '{}');
  const diskConfig = jsonConfig(disk);
  const plugins = inline.plugins ?? diskConfig.plugins ?? [];
  if (!Array.isArray(plugins)) throw Error('Invalid OpenCode CLI plugin list.');
  const windows = profile.windowsInterop || process.platform === 'win32';
  const observer = pathToFileURL(profile.toNativePath(path.join(appRoot, 'bin', 'agentharbor-opencode-tui-observer')), { windows }).href + '/';
  const env = openCodeTerminalEnvironment(profile);
  env.TERM = 'xterm-256color';
  env.AH_OPENCODE_OBSERVER_DIR = dir;
  env.AH_OPENCODE_SESSION_ID = target.sessionId ?? '';
  env.AH_OPENCODE_APP_SESSION_ID = target.appId;
  env.OPENCODE_CLI_CONFIG_CONTENT = JSON.stringify({ ...inline, plugins: [...plugins.filter(p => p !== observer), observer],
    prompt: { ...Object(diskConfig.prompt), ...Object(inline.prompt), paste: 'full' } });
  if (profile.windowsInterop) {
    const keys = ['AH_OPENCODE_APP_SESSION_ID', 'AH_OPENCODE_OBSERVER_DIR', 'AH_OPENCODE_SESSION_ID', 'OPENCODE_CLI_CONFIG_CONTENT', 'TMUX_PANE', 'TERM'];
    env.WSLENV = [...(env.WSLENV ?? '').split(':').filter(e => e && !keys.includes(e.split('/')[0])), ...keys.map(
      k => k === 'AH_OPENCODE_OBSERVER_DIR' && dir.startsWith('/') && !dir.startsWith('//') ? k + '/p' : k,
    )].join(':');
  }
  return env;
}

async function readSnapshotFile<T>(filename: string, limit: number): Promise<T> {
  const file = await fs.open(filename, 'r');
  try {
    const { size } = await file.stat();
    if (size > limit) throw Error('OpenCode observer data exceeds its bound.');
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, 0);
    if (bytesRead !== size) throw Error('Incomplete OpenCode observer data.');
    return JSON.parse(buffer.toString('utf8'));
  } finally {
    await file.close();
  }
}

function meta(h: Holder) {
  return { appId: h.appId, cwd: h.cwd, generation: h.generation, nativeCwd: h.nativeCwd, windows: h.windows,
    initialSessionId: h.initialSessionId, paneId: h.pane.paneId, panePid: h.pane.panePid };
}

function onRoute(h: Holder, s: Snapshot) {
  if (h.sessionId) return s.route === 'session' && s.sessionID === h.sessionId && (h.initialSessionId ?? s.firstSession) === h.sessionId;
  return s.route === 'home' && s.sessionID === null && s.firstSession === null;
}

function safeRuntimeComposer(h: Holder, s: Snapshot) {
  return onRoute(h, s) && s.activity === 'idle' && s.draft === emptyDraft && s.runtime
    && !s.runtime.nativeRetry && !s.runtime.pending && !s.runtime.overflow;
}

function canStopTask(s: Snapshot, task: OpenCodeBackgroundTask) {
  return Boolean(s.runtime && !s.runtime.overflow && !s.runtime.pending && !s.runtime.nativeRetry && s.runtime.work.length === 1
    && (s.activity === 'idle' || s.activity === 'active') && s.draft === emptyDraft && !s.dialog
    && task.owner === s.sessionID && task.title && (task.kind === 'shell' && /^sh_[\w-]+$/.test(task.id)
      || task.kind === 'subagent' && /^ses_[\w-]+$/.test(task.id)));
}

function pickerHeader(rows: string[]) {
  return rows.findIndex((row, i) => i >= rows.length - 13 && /^\s*┃\s+Subagents\s+Shell\s+Terminals\s+esc\s*$/u.test(row));
}

function pickerMatches(rows: string[], task: OpenCodeBackgroundTask, allowEmpty = false) {
  const header = pickerHeader(rows);
  if (header < 0) return false;
  const shell = task.kind === 'shell';
  const action = shell ? /^output enter\s+kill ctrl\+d\s+tabs ←\/→$/u
    : /^interrupt ctrl\+d\s+show inactive ctrl\+a\s+tabs ←\/→$/u;
  const empty = shell ? /^tabs ←\/→$/u : /^show inactive ctrl\+a\s+tabs ←\/→$/u;
  const footerText = (row: string) => row.trim().replace(/^┃\s*/u, '');
  const footer = rows.findIndex((row, i) => i > header && i >= rows.length - 5 && /^\s*┃/u.test(row)
    && (action.test(footerText(row)) || allowEmpty && empty.test(footerText(row))));
  if (footer < 0) return false;
  const options = rows.slice(header + 1, footer).map(row => /^\s*┃\s+(.+?)\s*$/u.exec(row)?.[1]).filter(Boolean);
  if (options.length !== 1) return false;
  if (empty.test(footerText(rows[footer]))) return options[0] === (shell ? 'No shell commands' : 'No active subagents');
  return (shell ? options[0] : options[0]?.replace(/\s{2,}Running$/u, '')) === task.title;
}

/** Providers, chat and Terminal share these tmux operations. An isolated instance can rediscover existing tagged panes. */
export function createOpenCodeWindows(options: {
  tmux?: TmuxService; stateDir?: string; resolveProfile?: typeof resolveOpenCodeProfile; observerTimeoutMs?: number;
} = {}) {
  const tmux = options.tmux ?? tmuxService;
  const stateRoot = () => path.resolve(options.stateDir ?? readAgentConfig().stateDir, 'opencode-tui');
  const resolveProfile = options.resolveProfile ?? resolveOpenCodeProfile;
  // The Windows TUI observer and the WSL server exchange files across DrvFs, which can
  // stall for a few seconds while the host or a pane is busy. A short deadline turns
  // those transient stalls into false "observer is unavailable" failures.
  const observerTimeoutMs = options.observerTimeoutMs ?? 10_000;
  const opening = new Map<string, { cwd: Promise<string>; sessionId: string | null; result: Promise<Holder> }>();
  const controlling = new Set<string>();
  const dir = (h: Holder) => {
    if (!uuid.test(h.generation)) throw Error('Invalid OpenCode pane generation.');
    return path.join(stateRoot(), h.generation);
  };
  async function snapshot(h: Holder): Promise<Snapshot | null> {
    try {
      const s = await readSnapshotFile<Snapshot>(path.join(dir(h), 'snapshot.json'), 16 * 1024);
      return s.generation === h.generation && s.paneId === h.pane.paneId && Number.isSafeInteger(s.pid) && s.pid > 0
        && Math.abs(Date.now() - s.at) < 7000 && samePath(s.cwd, h.nativeCwd, h.windows) ? s : null;
    } catch { return null; }
  }
  async function assertOwned(h: Holder) {
    const pane = (await tmux.listPanes()).find(p => p.paneId === h.pane.paneId && p.windowId === h.pane.windowId
      && p.panePid === h.pane.panePid && !p.dead);
    if (!pane || await tmux.readWindowOption(pane.windowId, tag) !== JSON.stringify(meta(h))) throw Error('OpenCode pane ownership changed.');
  }
  async function requestSnapshot(h: Holder, model?: string) {
    await assertOwned(h);
    // A new sample after this request distinguishes a live editor from a stale but recent snapshot.
    const nonce = model === undefined ? randomUUID() : JSON.stringify([randomUUID(), model]);
    await fs.writeFile(path.join(dir(h), 'request'), nonce);
    const end = Date.now() + observerTimeoutMs;
    do {
      const s = await snapshot(h);
      if (s?.challenge === nonce) return s;
      await sleep();
    } while (Date.now() < end);
    throw Error('OpenCode observer is unavailable.');
  }
  async function fresh(h: Holder, sharePending = false, model?: string) {
    const key = dir(h);
    let sample = pendingSamples.get(key);
    // A control must sample after it was requested. Observers may share a pending
    // challenge, including one started by a control, without overwriting its nonce.
    while (sample && !sharePending) {
      await sample.catch(() => {});
      sample = pendingSamples.get(key);
    }
    if (!sample) {
      sample = requestSnapshot(h, model).finally(() => pendingSamples.delete(key));
      pendingSamples.set(key, sample);
    }
    const state = await sample;
    await assertOwned(h);
    return state;
  }
  async function locate(target: Target): Promise<Holder | null> {
    let found: Holder | null = null;
    for (const pane of await tmux.listPanes()) {
      const raw = await tmux.readWindowOption(pane.windowId, tag);
      if (!raw) continue;
      let m;
      try { m = JSON.parse(raw); } catch { continue; }
      if (!m || typeof m !== 'object') continue;
      if (m.appId !== target.appId || m.paneId !== pane.paneId) continue;
      const h: Holder = { ...target, pane, nativeCwd: m.nativeCwd, windows: m.windows, initialSessionId: m.initialSessionId, generation: m.generation };
      if (pane.dead || raw !== JSON.stringify(meta(h)) || !samePath(pane.cwd, target.cwd, false)) throw Error('OpenCode pane ownership changed.');
      if (found) throw Error('Ambiguous OpenCode pane ownership.');
      found = h;
    }
    return found;
  }
  async function find(target: Target) {
    return findCanonical({ ...target, cwd: await fs.realpath(target.cwd) });
  }
  async function findCanonical(target: Target) {
    const h = await locate(target);
    if (!h) return null;
    const s = await fresh(h, true);
    const { firstSession, receipt, lastUser } = s;
    if (!h.sessionId && !h.initialSessionId && firstSession && s.sessionID === firstSession && receipt?.sessionID === firstSession
      && lastUser && receipt.id === lastUser.id && receipt.digest === lastUser.digest) {
      h.sessionId = firstSession;
    }
    if (!onRoute(h, s)) throw Error('OpenCode terminal switched sessions.');
    return h;
  }
  async function removeFiles(location: string) {
    for (const name of ['request', 'owner', 'snapshot.json', 'snapshot.json.tmp', 'events.json', 'events.json.tmp', 'ownership.json']) {
      await fs.rm(path.join(location, name), { force: true });
    }
    await fs.rmdir(location).catch(() => {});
  }
  async function open(target: Target): Promise<Holder> {
    const existing = await findCanonical(target);
    if (existing) return existing;
    const cwd = target.cwd;
    const profile = await resolveProfile({ cwd });
    if (!profile) throw Error('OpenCode CLI profile unavailable.');
    const windows = profile.windowsInterop || process.platform === 'win32';
    const nativeCwd = profile.toNativePath(cwd);
    if (target.sessionId) {
      // --session also creates absent IDs. Verify an existing exact, unarchived session in this project first.
      const { createOpenCodeSessionStore } = await import('@/modules/providers/index.js');
      const stored = await createOpenCodeSessionStore(profile).readSession(target.sessionId);
      if (!stored.ok || !stored.value || stored.value.timeArchived || !samePath(stored.value.directory, nativeCwd, windows)) {
        throw Error('OpenCode session unavailable in this project.');
      }
    }
    const generation = randomUUID();
    const location = path.join(stateRoot(), generation);
    await fs.mkdir(stateRoot(), { recursive: true, mode: 0o700 });
    await fs.mkdir(location, { mode: 0o700 });
    let h: Holder | undefined;
    try {
      await fs.writeFile(path.join(location, 'request'), '', { mode: 0o600 });
      const args = [profile.executable, '--standalone', ...(target.sessionId ? ['--session', target.sessionId] : [])];
      h = await withOpenCodeTerminalLaunch(args, await launchEnv(profile, location, target), async (command) => {
        const pane = await tmux.newWindow({ cwd, name: 'opencode-' + target.appId, command });
        // Retain the pane for cleanup if it never consumes the launcher.
        h = { ...target, cwd, pane, generation, windows, nativeCwd, initialSessionId: target.sessionId };
        return h;
      });
      await tmux.setWindowOption(h.pane.windowId, tag, JSON.stringify(meta(h)));
      const end = Date.now() + 15_000;
      do {
        const s = await snapshot(h);
        if (s && onRoute(h, s) && (s.draft !== null && await composerFooter(h, s).then(() => true, () => false)
          || target.sessionId && (s.activity === 'active' || s.activity === 'waiting'))) {
          await assertOwned(h);
          const ownership: ObserverOwnership = { appId: h.appId, generation, cwd, socket: JSON.stringify(tmux.socketArgs()), windowId: h.pane.windowId,
            paneId: h.pane.paneId, panePid: h.pane.panePid };
          await fs.writeFile(path.join(location, 'ownership.json'), JSON.stringify(ownership), { flag: 'wx', mode: 0o600 });
          return h;
        }
        await delay(60);
      } while (Date.now() < end);
      throw Error('OpenCode did not open the requested project and session.');
    } catch (error) {
      if (h) {
        const launched = h;
        const pane = (await tmux.listPanes()).find(p => p.windowId === launched.pane.windowId && p.paneId === launched.pane.paneId && p.panePid === launched.pane.panePid);
        if (pane) await tmux.killPane(pane.paneId);
      }
      await removeFiles(location);
      throw error;
    }
  }
  async function ensure(target: Target) {
    const pending = opening.get(target.appId);
    if (pending) {
      if (pending.sessionId !== target.sessionId) throw Error('Conflicting OpenCode session launch.');
      const [original, incoming] = await Promise.all([pending.cwd, fs.realpath(target.cwd)]);
      if (!samePath(original, incoming, process.platform === 'win32')) throw Error('Conflicting OpenCode project directory.');
      return pending.result;
    }
    const cwd = fs.realpath(target.cwd);
    const result = cwd.then(canonical => open({ ...target, cwd: canonical })).finally(() => opening.delete(target.appId));
    opening.set(target.appId, { cwd, sessionId: target.sessionId, result });
    return result;
  }
  async function exclusive<T>(h: Holder, work: () => Promise<T>) {
    if (controlling.has(h.generation)) throw Error('OpenCode terminal input already in progress.');
    controlling.add(h.generation);
    try { return await work(); } finally { controlling.delete(h.generation); }
  }
  async function composerFooter(h: Holder, s: Pick<Snapshot, 'editor'>) {
    // The renderer focuses the same textarea in Shell mode. Match its physical rows to the
    // chat agent/model line before delivering anything into the native terminal.
    const rows = await tmux.capturePane(h.pane.paneId);
    if (!s.editor || !Number.isSafeInteger(s.editor.y) || !Number.isSafeInteger(s.editor.height)) throw Error('OpenCode composer is not focused.');
    const modelRow = s.editor.y + s.editor.height + 1;
    if (!/^\s*┃\s+\S.* · .+/.test(rows[modelRow] ?? '') || !/^\s*╹▀/.test(rows[modelRow + 1] ?? '')) throw Error('OpenCode chat composer is not visible.');
    return rows[modelRow + 2] ?? '';
  }
  function ready(h: Holder, s: Snapshot, expected: string, epoch?: number) {
    if (!onRoute(h, s) || (epoch !== undefined && epoch !== s.routeEpoch)) throw Error('OpenCode terminal switched sessions.');
    if (s.activity !== 'idle' || s.draft !== expected) throw Error('OpenCode composer is busy or its draft changed.');
  }
  async function applySelection(h: Holder, start: Snapshot, selection: OpenCodeSelection) {
    ready(h, start, emptyDraft);
    return chooseOpenCodeSelection(selection, {
      async read() {
        const sample = await fresh(h, false, selection.model ?? '');
        if (!onRoute(h, sample) || sample.routeEpoch !== start.routeEpoch || sample.turn !== start.turn || sample.cursor !== start.cursor) {
          throw Error('OpenCode session changed during selection.');
        }
        return sample;
      },
      async keys(keys) { await assertOwned(h); await tmux.sendKeys(h.pane.paneId, keys); },
      async paste(text) { await assertOwned(h); await tmux.pasteText(h.pane.paneId, text); },
      async composer(sample) {
        if (sample.draft !== emptyDraft || sample.activity !== 'idle') throw Error('OpenCode composer is busy or has a draft.');
        await composerFooter(h, sample);
      },
    });
  }
  async function select(h: Holder, selection: OpenCodeSelection, restore?: { lastUser: string | null }) {
    return exclusive(h, async () => {
      const start = await fresh(h);
      if (restore && (start.lastUser?.id ?? null) !== restore.lastUser) throw Error('OpenCode conversation changed before restoring the selection.');
      const { model, effort, agent } = await applySelection(h, start, selection);
      return { model, effort, agent, lastUser: start.lastUser?.id ?? null };
    });
  }
  async function send(h: Holder, input: string, beforeSubmit?: (beforeCursor: number, receiptDigest: string) => void,
    attachments: ChatAttachmentDescriptor[] = [], selection?: OpenCodeSelection, runtimeGuard?: RuntimeGuard) {
    const text = input.replace(/\r\n?/g, '\n');
    if ((!text && !attachments.length) || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw Error('Unsupported control character or empty OpenCode prompt.');
    if (runtimeGuard && (attachments.length || selection || /[\n\t]/.test(text))) throw Error('Invalid OpenCode Runtime prompt.');
    return exclusive(h, async () => {
      if (attachments.length) {
        // A detached mobile viewer can leave the file picker's exact paths truncated.
        await assertOwned(h);
        await tmux.restoreShrunkWindow(h.pane.windowId);
      }
      const start = await fresh(h);
      ready(h, start, emptyDraft);
      await composerFooter(h, start);
      if (runtimeGuard && (!safeRuntimeComposer(h, start) || !runtimeGuard(start))) throw Error('OpenCode Runtime input changed before paste.');
      const applied = selection && await applySelection(h, start, selection);
      await releaseOpenCodeAttachments(h.cwd, dir(h));
      const files = attachments.length ? await stageOpenCodeAttachments(h.cwd, dir(h), attachments) : [];
      let prefix = '';
      let imageCount = 0;
      const uris: string[] = [];
      const verify = async (value: string) => {
        const state = await fresh(h);
        ready(h, state, digest(value), start.routeEpoch);
        await composerFooter(h, state);
        if (runtimeGuard && !runtimeGuard(state)) throw Error('OpenCode Runtime input changed before paste.');
        return state;
      };
      const waitForDraft = async (before: string, after: string) => {
        const end = Date.now() + 2500;
        let draft = await fresh(h);
        while (draft.draft === digest(before) && Date.now() < end) {
          ready(h, draft, digest(before), start.routeEpoch);
          draft = await fresh(h);
        }
        ready(h, draft, digest(after), start.routeEpoch);
      };
      for (const file of files) {
        const native = (h.windows ? path.win32 : path.posix).join(h.nativeCwd, file.relative);
        uris.push(pathToFileURL(native, { windows: h.windows }).href);
        try {
          await verify(prefix);
          if (file.image) {
            await tmux.pasteText(h.pane.paneId, native);
            const next = prefix + '[Image ' + (++imageCount) + '] ';
            await waitForDraft(prefix, next);
            prefix = next;
          } else {
            // A bracketed path paste is plain text. An actual @ key opens OpenCode's file picker.
            await tmux.sendKeys(h.pane.paneId, ['@']);
            await waitForDraft(prefix, prefix + '@');
            // OpenCode 2.4 caches its project listing for ten seconds and refreshes it on another search.
            // Add letters periodically so a warm pane can find the new copy without deleting any composer text.
            const name = [...path.posix.basename(file.relative)];
            const terms = [name.slice(0, -6).join(''), ...name.slice(-6)];
            let query = prefix + '@';
            const checkOption = async () => {
              const state = await verify(query);
              if (state.turn !== start.turn || state.lastUser?.id !== start.lastUser?.id) throw Error('OpenCode conversation changed during attachment selection.');
              return isExactOpenCodeFileOption(await tmux.capturePane(h.pane.paneId), state.editor!.y, file.relative);
            };
            for (const part of terms) {
              await verify(query);
              await tmux.sendKeys(h.pane.paneId, [part], true);
              await waitForDraft(query, query + part);
              query += part;
              const until = Date.now() + 2500;
              let found = await checkOption();
              while (!found && Date.now() < until) {
                await sleep();
                found = await checkOption();
              }
              if (found) break;
            }
            await assertOwned(h);
            if (!await checkOption()) throw Error('Exact file picker row unavailable.');
            await tmux.sendKeys(h.pane.paneId, ['Enter']);
            const mention = prefix + '@' + file.relative + ' ';
            await waitForDraft(query, mention);
            prefix = mention;
          }
        } catch (error) {
          throw Error('OpenCode did not accept attachment ' + file.display + '. ' + (error instanceof Error ? error.message : ''));
        }
      }
      if (text) {
        await verify(prefix);
        await tmux.pasteText(h.pane.paneId, text);
        await waitForDraft(prefix, prefix + text);
      }
      const submittedText = prefix + text;
      const expected = digest(submittedText);
      const receiptDigest = uris.length ? digest('\0' + JSON.stringify([submittedText, uris])) : expected;
      // Native v2 Linux can show the complete resumed draft before its input handler accepts Enter.
      await delay(250);
      const beforeEnter = await fresh(h, false, applied ? selection?.model ?? '' : undefined);
      applied?.verify(beforeEnter);
      ready(h, beforeEnter, expected, start.routeEpoch);
      await composerFooter(h, beforeEnter);
      await assertOwned(h);
      try {
        if (runtimeGuard && !runtimeGuard(beforeEnter)) throw Error('OpenCode Runtime input changed before submission.');
        beforeSubmit?.(beforeEnter.cursor, receiptDigest);
      } catch (error) {
        if (runtimeGuard) await clearRuntimeDraft(h, start, expected).catch(() => undefined);
        throw error;
      }
      await tmux.sendKeys(h.pane.paneId, ['Enter']);
      const timeout = Date.now() + 8000;
      do {
        const s = await snapshot(h);
        if (s) {
          const receipt = s.receipt;
          const destination = h.sessionId ?? s.firstSession;
          if (s.sessionID && ((destination && s.sessionID !== destination) || s.routeEpoch !== start.routeEpoch + (h.sessionId ? 0 : 1))) throw Error('OpenCode terminal switched sessions.');
          if (s.route === 'session' && destination && s.sessionID === destination && receipt && receipt.seq > beforeEnter.cursor
            && receipt.sessionID === destination && receipt.digest === receiptDigest && s.lastUser?.id === receipt.id && s.lastUser.digest === receiptDigest) {
            await assertOwned(h);
            h.sessionId = destination;
            if (files.length) await releaseOpenCodeAttachments(h.cwd, dir(h));
            return { sessionId: destination, messageId: receipt.id, receiptCursor: receipt.seq };
          }
        }
        await sleep();
      } while (Date.now() < timeout);
      throw Error('OpenCode submission has no confirmed native receipt.');
    });
  }
  async function clearRuntimeDraft(h: Holder, start: Snapshot, injected: string) {
    const s = await fresh(h);
    ready(h, s, injected, start.routeEpoch);
    if (s.lastUser?.id !== start.lastUser?.id || s.turn !== start.turn || s.cursor !== start.cursor) return;
    await composerFooter(h, s);
    await assertOwned(h);
    // The automatic prompt is one line, pasted into an empty native composer.
    await tmux.sendKeys(h.pane.paneId, ['C-u']);
    const end = Date.now() + 500;
    while (Date.now() < end) {
      const current = await fresh(h);
      if (!onRoute(h, current) || current.draft !== injected) return;
    }
  }
  async function observe(h: Holder, after = 0, options: { sharePending?: boolean; selection?: boolean } = {}) {
    const s = await fresh(h, !options.selection && options.sharePending !== false, options.selection ? '' : undefined);
    if (!onRoute(h, s)) throw Error('OpenCode terminal switched sessions.');
    let events: Event[] = [];
    if (s.cursor > after) {
      const log = await readSnapshotFile<{ generation: string; events: Event[] }>(path.join(dir(h), 'events.json'), 256 * 1024);
      if (log.generation !== h.generation || !Array.isArray(log.events)) throw Error('OpenCode event log unavailable.');
      events = log.events;
    }
    return { ...s, gap: s.cursor > after && (!events.length || events[0].seq > after + 1),
      events: events.filter(e => e.seq > after && e.seq <= s.cursor && e.sessionID === s.sessionID) };
  }
  async function dialog(h: Holder, s: Snapshot) {
    if (s.activity !== 'waiting') return null;
    if (!onRoute(h, s)) throw Error('OpenCode terminal switched sessions.');
    const { lines } = await tmux.inspectPane(h.pane.paneId);
    return readOpenCodeDialog(s, lines);
  }
  async function chooseDialog(h: Holder, id: string, index: number, text?: string) {
    return exclusive(h, () => chooseOpenCodeDialog(id, index, text, async (cursor = Number.MAX_SAFE_INTEGER) => {
      const state = await observe(h, cursor, { sharePending: false });
      const view = await dialog(h, state);
      return { state, view };
    }, async name => { await assertOwned(h); await tmux.sendKeys(h.pane.paneId, [name]); },
    async value => { await assertOwned(h); await tmux.pasteText(h.pane.paneId, value); }));
  }
  async function abort(h: Holder) {
    return exclusive(h, async () => {
      const start = await fresh(h);
      const active = (s: Snapshot) => {
        if (!h.sessionId || !onRoute(h, s) || s.routeEpoch !== start.routeEpoch || s.activity !== 'active' || s.draft !== emptyDraft
          || s.turn !== start.turn || s.lastUser?.id !== start.lastUser?.id) throw Error('OpenCode turn is not active on the expected route.');
      };
      active(start);
      const armed = async (state: Snapshot) => /^\s*[^a-z\d/\\]*esc again to interrupt(?:\s|$)/iu.test(await composerFooter(h, state));
      if (!/^\s*[^a-z\d/\\]*esc interrupt(?:\s|$)/iu.test(await composerFooter(h, start))) throw Error('OpenCode did not offer a keyboard interrupt.');
      await assertOwned(h);
      await tmux.sendKeys(h.pane.paneId, ['Escape']);
      const timeout = Date.now() + 1500;
      while (!await armed(start) && Date.now() < timeout) await sleep();
      const confirmation = await fresh(h);
      active(confirmation);
      if (!await armed(confirmation)) throw Error('OpenCode did not confirm the interrupt key.');
      await assertOwned(h);
      await tmux.sendKeys(h.pane.paneId, ['Escape']);
      const end = Date.now() + 4000;
      do {
        const live = await observe(h, start.cursor);
        if (live.events.some(e => e.type === 'session.execution.interrupted')) return;
        await sleep();
      } while (Date.now() < end);
      throw Error('OpenCode interruption was not observed.');
    });
  }
  async function close(h: Holder) {
    return exclusive(h, async () => {
      if (!onRoute(h, await fresh(h))) throw Error('OpenCode terminal switched sessions.');
      await killOwnedPane(h);
    });
  }
  async function killOwnedPane(h: Holder) {
    await assertOwned(h);
    await tmux.killPane(h.pane.paneId);
    await releaseOpenCodeAttachments(h.cwd, dir(h));
    await removeFiles(dir(h));
  }
  async function closeWhenIdle(h: Holder, eligible: (snapshot: Snapshot) => boolean | Promise<boolean>) {
    const idle = (state: Snapshot) => safeRuntimeComposer(h, state) && state.runtime?.work.length === 0;
    return exclusive(h, async () => {
      const start = await fresh(h);
      if (!idle(start) || await tmux.countViewers(h.pane.windowId, true) || !await eligible(start)) return false;
      const end = await fresh(h);
      if (!idle(end) || end.routeEpoch !== start.routeEpoch || end.cursor !== start.cursor || end.turn !== start.turn
        || end.lastUser?.id !== start.lastUser?.id || !await eligible(end)) return false;
      await composerFooter(h, end);
      if (await tmux.countViewers(h.pane.windowId, true)) return false;
      await killOwnedPane(h);
      return true;
    });
  }
  async function stopBackgroundTask(h: Holder, id: string) {
    return exclusive(h, async () => {
      const start = await fresh(h);
      const task = start.runtime?.work.find(item => item.id === id);
      if (!onRoute(h, start) || !task || !canStopTask(start, task)) return false;
      const footer = await composerFooter(h, start);
      if (!new RegExp(`↓\\s+1\\s+${task.kind}(?:\\s|$)`, 'u').test(footer)) return false;
      await assertOwned(h);
      await tmux.sendKeys(h.pane.paneId, ['Down']);
      const windowUnchanged = (s: Snapshot) => onRoute(h, s) && s.routeEpoch === start.routeEpoch &&
        s.lastUser?.id === start.lastUser?.id && !s.dialog && s.runtime && !s.runtime.overflow;
      const currentTask = (s: Snapshot) => windowUnchanged(s) && !s.runtime!.pending && !s.runtime!.nativeRetry
        && s.runtime!.work.length === 1 && s.runtime!.work[0].id === task.id && s.runtime!.work[0].kind === task.kind
        && s.runtime!.work[0].title === task.title && s.runtime!.work[0].owner === task.owner;
      try {
        const pickerDeadline = Date.now() + 1200;
        do {
          const s = await fresh(h);
          if (!currentTask(s)) return false;
          if (s.draft === null && pickerMatches(await tmux.capturePane(h.pane.paneId), task)) {
            // A different native item can replace the selected row even if it has exactly the same title.
            const beforeKey = await fresh(h);
            if (!currentTask(beforeKey) || beforeKey.draft !== null || beforeKey.focused !== s.focused
              || !pickerMatches(await tmux.capturePane(h.pane.paneId), task)) return false;
            await assertOwned(h);
            await tmux.sendKeys(h.pane.paneId, ['C-d']);
            const stopDeadline = Date.now() + 4000;
            do {
              const after = await fresh(h);
              if (!windowUnchanged(after)) return false;
              if (!after.runtime!.work.some(item => item.id === task.id)) return true;
              await sleep();
            } while (Date.now() < stopDeadline);
            return false;
          }
          await sleep();
        } while (Date.now() < pickerDeadline);
        return false;
      } finally {
        // Dismiss only the same tool category we opened, including its known empty native state.
        const after = await fresh(h).catch(() => null);
        if (after && windowUnchanged(after) && after.draft === null) {
          const rows = await tmux.capturePane(h.pane.paneId).catch(() => []);
          if (pickerMatches(rows, task, true)) {
            const restore = await fresh(h).catch(() => null);
            if (restore && windowUnchanged(restore) && restore.draft === null && restore.focused === after.focused
              && pickerMatches(await tmux.capturePane(h.pane.paneId).catch(() => []), task, true)) {
              await tmux.sendKeys(h.pane.paneId, ['Escape']).catch(() => undefined);
            }
          }
        }
      }
    });
  }
  async function pruneStaging(h: Holder, olderThan: number) {
    return exclusive(h, async () => {
      const s = await fresh(h);
      if (!safeRuntimeComposer(h, s) || s.runtime?.work.length) return;
      await composerFooter(h, s);
      await releaseOpenCodeAttachments(h.cwd, dir(h), { olderThan });
    });
  }
  async function pruneClosedObservers(olderThan: number) {
    const entries = await fs.readdir(stateRoot(), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (!entries.length) return;
    const live = await tmux.listPanes(true, true);
    const socket = JSON.stringify(tmux.socketArgs());
    for (const entry of entries) {
      if (!entry.isDirectory() || !uuid.test(entry.name) || controlling.has(entry.name)) continue;
      const location = path.join(stateRoot(), entry.name);
      const filename = path.join(location, 'ownership.json');
      const stat = await fs.lstat(filename).catch(() => null);
      if (!stat?.isFile() || stat.mtimeMs > olderThan) continue;
      const ownership = await readSnapshotFile<ObserverOwnership>(filename, 4096).catch(() => null);
      if (!ownership || ownership.generation !== entry.name || ownership.socket !== socket || !path.isAbsolute(ownership.cwd)
        || !/^@\d+$/.test(ownership.windowId) || !/^%\d+$/.test(ownership.paneId) || !Number.isSafeInteger(ownership.panePid)
        || typeof ownership.appId !== 'string' || live.some(pane => !pane.dead && pane.paneId === ownership.paneId && pane.panePid === ownership.panePid)) continue;
      // The pane is absent and can no longer reference these files. Expiry still uses the staged journal's own age.
      const manifest = await fs.lstat(path.join(location, 'attachments.json')).catch(() => null);
      if (manifest && (!manifest.isFile() || manifest.mtimeMs > olderThan)) continue;
      await releaseOpenCodeAttachments(ownership.cwd, location, { olderThan });
      await removeFiles(location);
    }
  }
  async function listAppIds(strict = false) {
    const ids = new Set<string>();
    const windows = new Map<string, Promise<string | null>>();
    for (const pane of await tmux.listPanes(strict, strict)) {
      if (pane.dead) continue;
      let reading = windows.get(pane.windowId);
      if (!reading) {
        reading = tmux.readWindowOption(pane.windowId, tag).catch(error => { if (strict) throw error; return null; });
        windows.set(pane.windowId, reading);
      }
      const raw = await reading;
      if (!raw) continue;
      try {
        const owner = JSON.parse(raw);
        if (!owner || typeof owner.appId !== 'string' || typeof owner.paneId !== 'string') throw Error();
        if (owner.paneId === pane.paneId) {
          if (strict && (!uuid.test(owner.generation) || owner.panePid !== pane.panePid || typeof owner.nativeCwd !== 'string'
            || typeof owner.cwd !== 'string' || typeof owner.windows !== 'boolean'
            || (owner.initialSessionId !== null && typeof owner.initialSessionId !== 'string'))) throw Error();
          ids.add(owner.appId);
        }
      } catch { if (strict) throw Error('OpenCode pane ownership metadata is unavailable.'); }
    }
    return [...ids];
  }
  return { ensure, find, send, select, observe, dialog, chooseDialog, abort, close, listAppIds, closeWhenIdle,
    stopBackgroundTask, canStopTask, pruneStaging, pruneClosedObservers };
}

/** Shared by providers and terminal/websocket callers to serialize input to each owned pane. */
export const openCodeWindows = createOpenCodeWindows();
