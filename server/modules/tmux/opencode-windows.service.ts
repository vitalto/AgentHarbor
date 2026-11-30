import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse, type ParseError } from 'jsonc-parser';

import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import { findApplicationRoot } from '@/shared/index.js';
import type { OpenCodePendingDialog, OpenCodeSelection, OpenCodeSelectionSnapshot } from '@/shared/types.js';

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
  turn: number | null; cursor: number; model: { providerID: string; modelID: string; variant: string | null } | null;
};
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

/** Providers, chat and Terminal share these tmux operations. An isolated instance can rediscover existing tagged panes. */
export function createOpenCodeWindows(options: {
  tmux?: TmuxService; stateDir?: string; resolveProfile?: typeof resolveOpenCodeProfile;
} = {}) {
  const tmux = options.tmux ?? tmuxService;
  const stateRoot = () => path.resolve(options.stateDir ?? readAgentConfig().stateDir, 'opencode-tui');
  const resolveProfile = options.resolveProfile ?? resolveOpenCodeProfile;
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
    const end = Date.now() + 2500;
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
    for (const name of ['request', 'owner', 'snapshot.json', 'snapshot.json.tmp', 'events.json', 'events.json.tmp']) {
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
    attachments: ChatAttachmentDescriptor[] = [], selection?: OpenCodeSelection) {
    const text = input.replace(/\r\n?/g, '\n');
    if ((!text && !attachments.length) || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw Error('Unsupported control character or empty OpenCode prompt.');
    return exclusive(h, async () => {
      const start = await fresh(h);
      ready(h, start, emptyDraft);
      await composerFooter(h, start);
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
      beforeSubmit?.(beforeEnter.cursor, receiptDigest);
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
      await tmux.killPane(h.pane.paneId);
      await releaseOpenCodeAttachments(h.cwd, dir(h));
      await removeFiles(dir(h));
    });
  }
  async function listAppIds() {
    const ids = new Set<string>();
    for (const pane of await tmux.listPanes()) {
      if (pane.dead) continue;
      const raw = await tmux.readWindowOption(pane.windowId, tag).catch(() => null);
      if (!raw) continue;
      try {
        const owner = JSON.parse(raw);
        if (typeof owner.appId === 'string' && owner.paneId === pane.paneId) ids.add(owner.appId);
      } catch { /* Unrelated tmux metadata. */ }
    }
    return [...ids];
  }
  return { ensure, find, send, select, observe, dialog, chooseDialog, abort, close, listAppIds };
}

/** Shared by providers and terminal/websocket callers to serialize input to each owned pane. */
export const openCodeWindows = createOpenCodeWindows();
