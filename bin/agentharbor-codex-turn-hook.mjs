import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';

const events = new Set(['UserPromptSubmit', 'Stop', 'Interrupt']);
const destination = process.env.AH_CODEX_TURN_STATUS;

// This channel stays on loopback even if the user's Node runtime enables HTTP proxies.
function askAgentHarbor(port, timeout, launchId, token, body) {
  return new Promise((resolve, reject) => {
    const sign = (direction, data) => createHmac('sha256', token).update(direction + '\n').update(data).digest();
    const outgoing = request({
      hostname: '127.0.0.1', port, path: '/permission', method: 'POST', agent: false,
      signal: AbortSignal.timeout(timeout + 5000),
      headers: { Authorization: launchId, 'Content-Type': 'application/json',
        'X-AH-Signature': sign('request', body).toString('hex') },
    }, async (response) => {
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > 4096) throw new Error('Invalid permission response');
          chunks.push(chunk);
        }
        const reply = Buffer.concat(chunks);
        const signature = response.headers['x-ah-signature'];
        if (response.statusCode !== 200 || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
          || !timingSafeEqual(sign('response', reply), Buffer.from(signature, 'hex'))) {
          resolve(null);
          return;
        }
        resolve(JSON.parse(reply.toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

async function respondToPermission(input) {
  const { tool_name: tool, session_id: sessionId, tool_input: payload } = input;
  // Codex uses the same Bash payload for network approvals, with a network-access description.
  if (tool !== 'Bash' || (typeof payload?.description === 'string' && payload.description.startsWith('network-access '))) return;
  const id = randomUUID();
  let allow = false;
  try {
    const port = Number(process.env.AH_CODEX_PERMISSION_PORT);
    const timeout = Number(process.env.AH_CODEX_PERMISSION_TIMEOUT);
    const token = process.env.AH_CODEX_PERMISSION_TOKEN;
    const launchId = process.env.AH_CODEX_PERMISSION_LAUNCH_ID;
    if (Number.isInteger(port) && port > 0 && port <= 65535 && token && launchId && Number.isInteger(timeout)
      && typeof payload?.command === 'string' && typeof sessionId === 'string') {
      const reply = await askAgentHarbor(port, timeout, launchId, token,
        JSON.stringify({ id, sessionId, command: payload.command }));
      allow = reply?.id === id && reply.allow === true;
    }
  } catch {
    // Transport errors deny this invocation without exposing the command.
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'AgentHarbor did not approve the command.' },
    },
  };
}

let output = {};
try {
  if (destination) {
    const input = [];
    for await (const chunk of process.stdin) input.push(chunk);
    const payload = JSON.parse(Buffer.concat(input).toString('utf8'));
    const { hook_event_name: event, session_id: sessionId, turn_id: turnId } = payload;
    if (event === 'PermissionRequest') {
      output = await respondToPermission(payload) ?? {};
    } else if (events.has(event) && typeof sessionId === 'string' && typeof turnId === 'string' && sessionId && turnId) {
      const temporary = `${destination}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify({ sessionId, turnId, event }), { mode: 0o600, flag: 'wx' });
        renameSync(temporary, destination);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  }
} catch {
  // Telemetry must not block a turn or leak hook input into Codex output.
}
process.stdout.write(JSON.stringify(output) + '\n');
