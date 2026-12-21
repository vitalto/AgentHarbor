import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

const statusReplaceDelays = [25, 75, 150, 300, 600];

// Pi reloads extensions on native /new. Publish the exact replacement identity
// even before the user sends its first message.
export default function sessionObserver(pi) {
  const status = process.env.AH_PI_SESSION_STATUS;
  if (!status) return;
  const inbox = status + '.request.json';
  let busy = false;
  let timer;
  let pending;
  let request;
  let writes = Promise.resolve();

  function publish(ctx) {
    const file = ctx.sessionManager.getSessionFile();
    const header = ctx.sessionManager.getHeader();
    if (!file || !header || path.dirname(file) !== path.dirname(status)) return writes;
    const temp = status + '.' + process.pid + '.tmp';
    const snapshot = JSON.stringify({ file, id: header.id, busy: busy || Boolean(pending), timestamp: header.timestamp, chat: true, effortSelection: true, thinkingLevel: pi.getThinkingLevel(), request });
    const write = writes.then(async () => {
      await writeFile(temp, snapshot);
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temp, status);
          return;
        } catch (error) {
          // A reader can temporarily block atomic replacement on Windows.
          if (attempt === statusReplaceDelays.length || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
          await delay(statusReplaceDelays[attempt]);
        }
      }
    });
    writes = write.catch(() => {});
    return write;
  }

  async function receive(ctx) {
    if (pending && ctx.isIdle() && Date.now() >= pending.deadline) {
      request = { id: pending.id, phase: 'rejected', error: 'Pi did not start a turn for this message.' };
      pending = undefined;
      await publish(ctx);
    }
    const raw = await readFile(inbox, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!raw || !timer) return;
    await rm(inbox, { force: true });
    const next = JSON.parse(raw);
    if (next.sessionId !== ctx.sessionManager.getHeader()?.id) return;
    if (next.abort) {
      if (request?.id === next.id && request.phase === 'running') ctx.abort();
      return;
    }
    if (Date.now() >= next.expiresAt) return;
    if (busy || pending || !ctx.isIdle()) {
      request = { id: next.id, phase: 'rejected', error: 'Pi is already working on a message in Shell.' };
      await publish(ctx);
      return;
    }
    if (next.effort) {
      const previous = pi.getThinkingLevel();
      pi.setThinkingLevel(next.effort);
      if (pi.getThinkingLevel() !== next.effort) {
        pi.setThinkingLevel(previous);
        request = { id: next.id, phase: 'rejected', error: 'This Pi model does not support the selected reasoning effort.' };
        await publish(ctx);
        return;
      }
    }
    pending = { ...next, deadline: Date.now() + 5_000 };
    // Use Pi's native submission path without replacing text in the Shell editor.
    pi.sendUserMessage(next.prompt);
  }

  pi.on('session_start', async (_event, ctx) => {
    busy = false;
    await publish(ctx);
    const poll = async () => {
      try { await receive(ctx); }
      catch (error) { ctx.ui.notify(String(error), 'error'); }
      finally { if (timer) timer = setTimeout(poll, 200); }
    };
    timer = setTimeout(poll, 200);
  });
  pi.on('before_agent_start', async (event, ctx) => {
    busy = true;
    if (pending && event.prompt === pending.prompt) {
      request = { id: pending.id, phase: 'running' };
      pending = undefined;
    }
    await publish(ctx);
  });
  pi.on('agent_settled', async (event, ctx) => {
    busy = false;
    if (request?.phase === 'running') request = { ...request, phase: 'settled', aborted: event.aborted };
    await publish(ctx);
  });
  pi.on('thinking_level_select', async (_event, ctx) => { await publish(ctx); });
  pi.on('session_shutdown', async (_event, ctx) => {
    clearTimeout(timer);
    timer = undefined;
    const file = ctx.sessionManager.getSessionFile();
    const header = ctx.sessionManager.getHeader();
    if (!file || !header || path.dirname(file) !== path.dirname(status)) return;
    // Pi creates the file exclusively on first flush. Persist an empty dialogue
    // only once the old runtime is shutting down and will no longer write.
    await writeFile(file, JSON.stringify(header) + '\n', { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  });
}
