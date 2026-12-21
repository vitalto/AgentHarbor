import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Pi reloads extensions on native /new. Publish the exact replacement identity
// even before the user sends its first message.
export default function sessionObserver(pi) {
  const status = process.env.AH_PI_SESSION_STATUS;
  if (!status) return;
  let busy = false;
  async function publish(ctx) {
    const file = ctx.sessionManager.getSessionFile();
    const header = ctx.sessionManager.getHeader();
    if (!file || !header || path.dirname(file) !== path.dirname(status)) return;
    const temp = status + '.' + process.pid + '.tmp';
    await writeFile(temp, JSON.stringify({ file, id: header.id, busy, timestamp: header.timestamp }));
    await rename(temp, status);
  }
  pi.on('session_start', async (_event, ctx) => { busy = false; await publish(ctx); });
  pi.on('agent_start', async (_event, ctx) => { busy = true; await publish(ctx); });
  pi.on('agent_end', async (_event, ctx) => { busy = false; await publish(ctx); });
  pi.on('session_shutdown', async (_event, ctx) => {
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
