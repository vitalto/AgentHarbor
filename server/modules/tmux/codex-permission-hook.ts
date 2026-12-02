import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

import type { TuiPrompt } from '@/modules/tmux/tui-prompt.js';
import { readObjectRecord } from '@/shared/index.js';

const callbackPrefix = 'permission:';
const hookToken = 'AH_CODEX_PERMISSION_TOKEN';
const hookLaunchId = 'AH_CODEX_PERMISSION_LAUNCH_ID';
const hookPort = 'AH_CODEX_PERMISSION_PORT';
const hookTimeout = 'AH_CODEX_PERMISSION_TIMEOUT';

/** Used by the Codex hook listener and terminal monitor to settle the original hook exactly once. */
export function createCodexPermissionQueue() {
  const pending = new Map<string, {
    appId: string;
    command: string;
    deadline: number;
    isLive: () => Promise<boolean>;
    finish: (allow: boolean) => boolean;
  }>();

  return {
    wait(appId: string, command: string, timeout: number, isLive: () => Promise<boolean>, signal: AbortSignal) {
      if (signal.aborted) return Promise.resolve(false);
      const id = randomUUID();
      return new Promise<boolean>((resolve) => {
        const deadline = Date.now() + timeout;
        const finish = (allow: boolean) => {
          if (!pending.delete(id)) return false;
          clearTimeout(timer);
          signal.removeEventListener('abort', deny);
          const permitted = allow && !signal.aborted && Date.now() < deadline;
          resolve(permitted);
          return !allow || permitted;
        };
        const deny = () => { finish(false); };
        const timer = setTimeout(deny, timeout);
        pending.set(id, { appId, command, deadline, isLive, finish });
        signal.addEventListener('abort', deny, { once: true });
      });
    },
    prompt(appId: string): TuiPrompt | null {
      for (const [id, request] of pending) {
        if (request.appId !== appId || Date.now() >= request.deadline) continue;
        return {
          codexQuestionId: callbackPrefix + id,
          approvalExpiresAt: request.deadline,
          question: 'Allow Codex to run this command?',
          body: [request.command],
          options: ['Allow once', 'Deny'].map((label) => ({
            label, detail: null, selected: false, freeText: false, checked: null, confirmsSelection: false,
          })),
          questionTabs: false, safeguardPause: false, preview: [], unreadable: false,
        };
      }
      return null;
    },
    async choose(appId: string, callback: string, option: number) {
      if (!callback.startsWith(callbackPrefix) || (option !== 0 && option !== 1)) return false;
      const id = callback.slice(callbackPrefix.length);
      const request = pending.get(id);
      if (!request || request.appId !== appId) return false;
      const current = await request.isLive().catch(() => false);
      // Check the instance as well as the ID across the awaited ownership lookup.
      if (pending.get(id) !== request) return false;
      if (!current || Date.now() >= request.deadline) {
        request.finish(false);
        return false;
      }
      return request.finish(option === 0);
    },
  };
}

/** Shared by the Windows Codex launcher and terminal monitor. Each request owns its server-side timer. */
export const codexPermissions = createCodexPermissionQueue();

/** Routes a callback bearing an approval ID to the hook queue, with no terminal-key fallback. */
export function isCodexPermissionCallback(callback: string | undefined) {
  return Boolean(callback?.startsWith(callbackPrefix));
}

type Launch = { appId: string; secret: string; timeout: number; isLive: (sessionId: string) => Promise<boolean> };
const launches = new Map<string, Launch>();
let listener: Promise<number> | undefined;

function listen(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const launchId = req.headers.authorization ?? '';
      const launch = launches.get(launchId);
      if (!launch || req.method !== 'POST' || req.url !== '/permission') {
        res.writeHead(403).end();
        return;
      }
      const connection = new AbortController();
      res.once('close', () => connection.abort());
      try {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 256 * 1024) throw new Error('Invalid hook body');
          chunks.push(chunk);
        }
        const body = Buffer.concat(chunks);
        const expected = createHmac('sha256', launch.secret).update('request\n').update(body).digest();
        const signature = req.headers['x-ah-signature'];
        if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
          || !timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
          res.writeHead(403).end();
          return;
        }
        const input = readObjectRecord(JSON.parse(body.toString('utf8')));
        const id = input?.id;
        const sessionId = input?.sessionId;
        const command = input?.command;
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof sessionId !== 'string'
          || typeof command !== 'string' || !command.trim()) {
          res.writeHead(400).end();
          return;
        }
        const isLive = async () => launches.get(launchId) === launch && await launch.isLive(sessionId)
          && launches.get(launchId) === launch;
        const allow = await isLive() && await codexPermissions.wait(launch.appId, command,
          launch.timeout, isLive, connection.signal);
        const reply = JSON.stringify({ id, allow });
        if (!connection.signal.aborted) res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-AH-Signature': createHmac('sha256', launch.secret).update('response\n').update(reply).digest('hex'),
        }).end(reply);
      } catch {
        if (!connection.signal.aborted) res.writeHead(400).end();
      }
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Invalid permission listener address'));
      server.unref();
      resolve(address.port);
    });
  });
}

/** Provisions a loopback-only capability for one opt-in Codex pane launched by AgentHarbor. */
export async function registerCodexPermissionHook(appId: string, timeout: number, isLive: Launch['isLive']) {
  listener ??= listen().catch((error: unknown) => { listener = undefined; throw error; });
  const port = await listener;
  for (const [key, launch] of launches) {
    if (launch.appId === appId) launches.delete(key);
  }
  const launchId = randomUUID();
  const secret = randomUUID();
  launches.set(launchId, { appId, secret, timeout, isLive });
  return {
    env: { [hookLaunchId]: launchId, [hookToken]: secret, [hookPort]: String(port), [hookTimeout]: String(timeout) },
    forward: [hookLaunchId, hookToken, hookPort, hookTimeout],
    revoke: () => { launches.delete(launchId); },
  };
}
