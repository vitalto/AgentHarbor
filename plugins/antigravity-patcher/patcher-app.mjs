import fs from 'node:fs';
import path from 'node:path';

import {
  COMMAND_TIMEOUT_MS,
  buildManagerArgs,
  downloadScript,
  ensureScript,
  findAgyPath,
  parseStatus,
  readConfig,
  runCommand,
  toWindowsPath,
  toWslPath,
  writeConfig,
} from './patcher-store.mjs';

const ACTION_LABELS = { patch: 'Patch', restore: 'Restore' };
const SIGNATURE_MISMATCH = /no architecture gate signature matched|unsupported version/i;
const LOCKED_OUTPUT = /permission denied writing/i;

/** Endpoint logic for the Antigravity patcher page; transport lives in server.mjs. */
export function createPatcherApp({
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnImpl,
  fetchImpl = fetch,
  run,
  findAgy,
} = {}) {
  const configPath = path.join(dataDir, 'config.json');
  const execute = run ?? ((command, args) => runCommand({
    command,
    args,
    spawnImpl,
    timeoutMs: COMMAND_TIMEOUT_MS,
  }));
  const discover = findAgy ?? ((input) => findAgyPath(input));

  let queue = Promise.resolve();
  const serialize = (task) => {
    const next = queue.then(task, task);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const pythonFor = (config) => config.pythonPath || (platform === 'win32' ? 'python' : 'python3');
  const usesWindowsPaths = (python) => platform === 'linux' && /\.exe$/i.test(python);

  const commandPath = (value, python) => {
    if (!value) return null;
    if (usesWindowsPaths(python)) return toWindowsPath(value) ?? value;
    return platform === 'linux' ? (toWslPath(value) ?? value) : value;
  };

  const scriptPath = (value, python) => (usesWindowsPaths(python) ? (toWindowsPath(value) ?? value) : value);

  const windowsUserNames = () => {
    if (platform !== 'linux') return [];
    try {
      return fs.readdirSync('/mnt/c/Users');
    } catch {
      return [];
    }
  };

  const resolveContext = async () => {
    const script = await ensureScript({ dir: dataDir, fetchImpl });
    const config = readConfig(configPath);
    const python = pythonFor(config);
    let agyPath = config.agyPath;
    if (!agyPath) {
      agyPath = await discover({ platform, env, userNames: windowsUserNames(), run: execute });
    }
    return { script, config, python, agyPath };
  };

  const runStatus = (context) => {
    const target = commandPath(context.agyPath, context.python);
    if (!target) return Promise.resolve(null);
    return execute(context.python, buildManagerArgs({
      scriptPath: scriptPath(context.script.path, context.python),
      agyPath: target,
      action: 'status',
    }));
  };

  const refreshScript = async () => {
    try {
      await downloadScript({ dir: dataDir, fetchImpl });
      return true;
    } catch {
      return false;
    }
  };

  const runAction = async (action, context) => {
    const target = commandPath(context.agyPath, context.python);
    if (!target) return { error: 'Antigravity CLI not found. Set its path in settings.' };

    const args = buildManagerArgs({
      scriptPath: scriptPath(context.script.path, context.python),
      agyPath: target,
      action,
    });
    let result = await execute(context.python, args);
    if (result.code !== 0 && SIGNATURE_MISMATCH.test(result.output)) {
      await refreshScript();
      result = await execute(context.python, args);
    }
    if (result.timedOut) {
      return { error: `${ACTION_LABELS[action] ?? action} timed out`, output: result.output };
    }
    const status = await runStatus(context);
    const label = ACTION_LABELS[action] ?? action;
    return {
      action,
      output: result.output,
      code: result.code,
      error: result.code === 0
        ? undefined
        : LOCKED_OUTPUT.test(result.output)
          ? 'agy.exe is locked. Close running agy windows and retry.'
          : `${label} failed. See the output.`,
      agyPath: context.agyPath,
      python: context.python,
      scriptPath: context.script.path,
      scriptInstalled: true,
      configured: context.config,
      state: parseStatus(status?.output ?? ''),
    };
  };

  const handleRequest = async ({ method, path: route, body }) => {
    if (route === '/state' && method === 'GET') {
      const context = await resolveContext();
      let result = await runStatus(context);
      if (result && parseStatus(result.output).state === 'unknown') {
        await refreshScript();
        result = await runStatus(context);
      }
      if (result?.timedOut) {
        return {
          status: 200,
          payload: {
            error: `Status check timed out after ${Math.round(COMMAND_TIMEOUT_MS / 1000)} s`,
            timedOut: true,
            output: result.output,
          },
        };
      }
      return {
        status: 200,
        payload: {
          agyPath: context.agyPath,
          python: context.python,
          scriptPath: context.script.path,
          scriptInstalled: true,
          configured: context.config,
          output: result?.output ?? '',
          state: parseStatus(result?.output ?? ''),
          timedOut: result?.timedOut ?? false,
        },
      };
    }

    if (route === '/action' && method === 'POST') {
      const action = body?.action;
      if (action !== 'patch' && action !== 'restore') {
        return { status: 200, payload: { error: 'Unknown action' } };
      }
      const context = await resolveContext();
      return { status: 200, payload: await runAction(action, context) };
    }

    if (route === '/script' && method === 'POST') {
      const script = await downloadScript({ dir: dataDir, fetchImpl });
      return { status: 200, payload: { scriptPath: script.path, scriptInstalled: true } };
    }

    if (route === '/config' && method === 'PUT') {
      const config = writeConfig(configPath, body ?? {});
      return { status: 200, payload: { configured: config } };
    }

    return { status: 404, payload: { error: `Unknown route ${method} ${route}` } };
  };

  return {
    handle(request) {
      return serialize(async () => {
        try {
          return await handleRequest(request);
        } catch (error) {
          return { status: 200, payload: { error: error?.message ?? String(error) } };
        }
      });
    },
  };
}
