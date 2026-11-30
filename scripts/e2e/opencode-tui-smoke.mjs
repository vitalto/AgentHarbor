#!/usr/bin/env node
// Windows Node 22+/OpenCode 2.4.3, WSL Ubuntu and tmux 3.6:
//   node scripts/e2e/opencode-tui-smoke.mjs
// Set AH_OPENCODE_EXE to override the installed @opencode/cli Windows executable.
// Set AH_OPENCODE_WSL_DISTRO to override Ubuntu.
// On Linux: AH_OPENCODE_EXE=/path/to/opencode node scripts/e2e/opencode-tui-smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const windows = process.platform === 'win32';
assert.ok(windows || process.platform === 'linux', 'Run this probe on Windows or Linux.');
const distro = process.env.AH_OPENCODE_WSL_DISTRO ?? 'Ubuntu';
const executable = process.env.AH_OPENCODE_EXE ?? (windows
  ? join(process.env.APPDATA, 'npm/node_modules/@opencode/cli/bin/opencode.exe')
  : 'opencode');
assert.ok(!windows || (isAbsolute(executable) && existsSync(executable)), 'Set AH_OPENCODE_EXE to the installed opencode.exe.');
const socket = 'ah-opencode-smoke-' + randomUUID();
const tempDirectory = resolve(tmpdir());
const profilePrefix = 'ah-opencode-smoke-';
const root = mkdtempSync(join(tempDirectory, profilePrefix));
const canonicalRoot = realpathSync(root);
const profileScript = join(root, 'profile.sh');
const workspace = join(root, 'workspace');
const dbFile = join(root, 'data', 'opencode', 'opencode.db');
const mockModel = 'Harbor Smoke Model';
const observations = new Map();
const panes = new Map();
const requests = [];
let tmuxLaunchAttempted = false;
let modelError;

const promptA = [
  'Harbor alpha: Привет, ёжик 🦔!',
  'Markdown **жирный**, `код`, "кавычки" и \'quotes\'.',
  '',
  'сссссссссссссссс\tтаб и emoji 🙂',
].join('\n');
const promptB = 'Harbor beta: соседний диалог';
const promptExternal = 'Harbor external: отдельное окно';
const promptQuestion = 'Harbor question: запрос выбора';
const questionTitle = 'Harbor decision';
const replyQuestion = 'harbor-question-answered';
const identicalTitle = 'Identical Harbor Smoke Title';
const promptAttachment = 'Harbor attachment: один пиксель';
const replyAttachment = 'harbor-attachment-seen';
const imageBytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4b5QCAAPJAZZ/MehFAAAAAElFTkSuQmCC';
const promptAbort = 'Harbor interrupt: ожидаем остановку';
const partial = 'harbor-stream-first';
const replyA = partial + ' harbor-stream-finished';
const replyB = 'harbor-beta-answer';
const replyExternal = 'harbor-external-answer';

const linuxEnvironment = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
const windowsEnvironment = windows ? Object.fromEntries([
  'SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'USERPROFILE', 'USERNAME', 'LOCALAPPDATA', 'APPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'PATHEXT',
].filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])) : {};
if (windows) {
  windowsEnvironment.Path = [
    join(windowsEnvironment.SystemRoot, 'System32'),
    windowsEnvironment.SystemRoot,
  ].join(';');
}

function linuxCommand(args) {
  if (!windows) return args;
  return [
    join(windowsEnvironment.SystemRoot, 'System32', 'wsl.exe'), '-d', distro, '--exec',
    '/usr/bin/env', '-u', 'BASH_ENV', '-u', 'ENV',
    ...Object.entries(linuxEnvironment).map(([name, value]) => name + '=' + value),
    ...args,
  ];
}

function tryLinux(args, timeout = 5000) {
  const [command, ...commandArgs] = linuxCommand(args);
  return spawnSync(command, commandArgs, {
    encoding: 'utf8', timeout, env: windows ? windowsEnvironment : linuxEnvironment,
  });
}

function linux(args, options = {}) {
  const [command, ...commandArgs] = linuxCommand(args);
  return execFileSync(command, commandArgs, {
    encoding: 'utf8', timeout: 15_000, ...options, env: windows ? windowsEnvironment : linuxEnvironment,
  }).trimEnd();
}

function linuxPath(path) {
  return windows ? linux(['wslpath', '-a', '-u', path]) : path;
}

function tmuxCommand(args) {
  return ['tmux', '-L', socket, '-f', '/dev/null', ...args];
}

function tmux(args, options) {
  return linux(tmuxCommand(args), options);
}

function shellQuote(text) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

function capture(pane) {
  return tmux(['capture-pane', '-p', '-t', pane]);
}

function keys(pane, ...inputs) {
  tmux(['send-keys', '-t', pane, ...inputs]);
}

function paste(pane, content) {
  const name = 'input-' + randomUUID();
  tmux(['load-buffer', '-b', name, '-'], { input: content });
  tmux(['paste-buffer', '-p', '-d', '-b', name, '-t', pane]);
}

async function submit(pane, prompt) {
  paste(pane, prompt);
  // OpenCode resolves a bracketed paste asynchronously before handling Enter.
  const firstLine = prompt.split('\n', 1)[0];
  await waitFor('composer shows pasted ' + firstLine, () => capture(pane).includes(firstLine));
  // A resumed native Linux composer has rendered the draft before it can handle Enter.
  await delay(250);
  keys(pane, 'Enter');
}

async function waitFor(label, find, timeout = 18_000) {
  const end = Date.now() + timeout;
  do {
    if (modelError) throw modelError;
    const result = find();
    if (result) return result;
    await delay(80);
  } while (Date.now() < end);
  throw new Error('Timed out: ' + label);
}

function readObservations(pane) {
  const path = observations.get(pane);
  if (!existsSync(path)) return [];
  const bytes = readFileSync(path, 'utf8');
  return bytes.slice(0, bytes.lastIndexOf('\n') + 1).trim().split('\n').filter(Boolean).map(JSON.parse);
}

function route(pane) {
  return readObservations(pane).findLast((entry) => entry.kind === 'route');
}

function sessionIn(pane) {
  const current = route(pane);
  return current?.type === 'session' ? current.sessionID : undefined;
}

function observedEvent(pane, type, sessionID) {
  return readObservations(pane).find(
    (entry) => entry.kind === 'event' && entry.type === type
      && (entry.data.sessionID ?? entry.data.form?.sessionID) === sessionID,
  );
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === 'GET') {
      assert.equal(request.url, '/v1/models');
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    let json = '';
    for await (const chunk of request) json += chunk;
    const body = JSON.parse(json);
    assert.equal(body.model, 'mock');
    const lastUserMessage = body.messages.findLast((message) => message.role === 'user');
    const content = lastUserMessage?.content;
    const prompt = typeof content === 'string'
      ? content
      : content?.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    const record = { prompt, streamed: false, finished: false, closed: false };
    requests.push(record);
    response.on('close', () => { record.closed = true; });
    assert.equal(body.stream, true);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
    const write = (delta, finish_reason = null) => {
      response.write('data: ' + JSON.stringify({
        id: 'chatcmpl-harbor-' + requests.indexOf(record),
        object: 'chat.completion.chunk',
        created: 1,
        model: 'mock',
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n');
    };
    record.finish = (content = '') => {
      if (content) write({ content });
      write({}, 'stop');
      response.end('data: [DONE]\n\n');
      record.finished = true;
    };
    write({ role: 'assistant' });
    if (prompt?.startsWith('Here is the first message of the conversation:')) {
      record.finish(identicalTitle);
    } else if (prompt?.startsWith('Harbor alpha:')) {
      write({ content: partial });
      record.streamed = true;
    } else if (prompt === promptB) {
      record.finish(replyB);
    } else if (prompt === promptExternal) {
      write({ content: replyExternal });
      record.streamed = true;
    } else if (prompt === promptQuestion) {
      if (body.messages.some((message) => message.role === 'tool')) {
        record.finish(replyQuestion);
      } else {
        assert.ok(body.tools.some((tool) => tool.function.name === 'question'));
        write({
          tool_calls: [{
            index: 0,
            id: 'harbor-question-call',
            type: 'function',
            function: {
              name: 'question',
              arguments: JSON.stringify({
                questions: [{
                  header: questionTitle,
                  question: 'Which smoke option should OpenCode use?',
                  options: [
                    { label: 'Alpha option', description: 'Fixture option one' },
                    { label: 'Beta option', description: 'Fixture option two' },
                  ],
                }],
              }),
            },
          }],
        });
        write({}, 'tool_calls');
        response.end('data: [DONE]\n\n');
        record.finished = true;
      }
    } else if (prompt?.includes(promptAttachment)) {
      const image = content.find((part) => part.type === 'image_url');
      assert.equal(image.image_url.url, 'data:image/png;base64,' + imageBytes);
      record.finish(replyAttachment);
    } else if (prompt === promptAbort) {
      write({ content: 'harbor-interrupt-started' });
      record.streamed = true;
    } else {
      throw new Error('Unexpected model prompt: ' + JSON.stringify(prompt));
    }
  } catch (error) {
    modelError = error;
    if (response.headersSent) response.destroy();
    else response.writeHead(500).end();
  }
});

function openPane(name, sessionID, observer = true) {
  const observationPath = join(root, name + '.jsonl');
  const launch = [
    '. ' + shellQuote(linuxPath(profileScript)),
    observer ? ':' : 'unset OPENCODE_CLI_CONFIG_CONTENT',
    'export OPENCODE_SMOKE_OBSERVATIONS=' + shellQuote(linuxPath(observationPath)),
    'exec ' + [linuxPath(executable), '--standalone', ...(sessionID ? ['--session', sessionID] : [])]
      .map(shellQuote).join(' '),
  ].join('\n');
  const scriptFile = join(root, name + '.sh');
  writeFileSync(scriptFile, launch + '\n');
  const command = ['bash', linuxPath(scriptFile)].map(shellQuote).join(' ');
  const first = !tmuxLaunchAttempted;
  const args = first
    ? ['new-session', '-d', '-s', 'smoke', '-x', '132', '-y', '40']
    : ['new-window', '-d', '-t', 'smoke:'];
  const launchArgs = [...args, '-c', linuxPath(workspace), '-n', name, '-P', '-F', '#{pane_id}', command];
  tmuxLaunchAttempted = true;
  const pane = tmux(launchArgs);
  panes.set(name, pane);
  observations.set(pane, observationPath);
  return pane;
}

function nativeCli(...args) {
  const command = [linuxPath(executable), ...args].map(shellQuote).join(' ');
  return linux(['bash', '-c', '. ' + shellQuote(linuxPath(profileScript))
    + '; cd ' + shellQuote(linuxPath(workspace)) + '; exec ' + command]);
}

function inspectFromWsl(sessionID, expectedText) {
  if (!windows) return;
  const reader = [
    'import json, pathlib, sqlite3, sys',
    'with sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True, timeout=0.5) as db:',
    '    result = db.execute("SELECT data FROM session_message WHERE session_id = ? AND type = ? ORDER BY seq",',
    '                        (sys.argv[2], "user")).fetchone()',
    '    print(json.dumps(json.loads(result[0])["text"] if result else None))',
  ].join('\n');
  const readerFile = join(root, 'read-wal.py');
  writeFileSync(readerFile, reader);
  const result = tryLinux(['python3', linuxPath(readerFile), linuxPath(dbFile), sessionID]);
  if (result.status === 0) {
    assert.equal(JSON.parse(result.stdout), expectedText);
    console.log('  WSL SQLite can see the live Windows WAL');
  } else {
    const reason = result.error?.message ?? result.stderr.trim().split(/\r?\n/).at(-1);
    console.log('  direct WSL SQLite reader unavailable, Windows SQLite verified:', reason);
  }
}

function sql(read) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function snapshot(label, sessionID) {
  const snapshot = sql((db) => ({
    session: db.prepare(`SELECT id, directory, title, model, time_busy, time_idle, idle_outcome
      FROM session_v2 WHERE id = ?`).get(sessionID),
    messages: db.prepare(`SELECT id, type, seq, data
      FROM session_message WHERE session_id = ? ORDER BY seq, id`).all(sessionID),
    parts: db.prepare(`SELECT message_id, ordinal, type, call_id, data
      FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal`).all(sessionID),
    events: db.prepare('SELECT type, count(*) AS count FROM event GROUP BY type ORDER BY type').all(),
    walBytes: statSync(dbFile + '-wal').size,
  }));
  console.log('  ' + label, JSON.stringify(snapshot));
  return snapshot;
}

async function main() {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  for (const dir of [workspace, join(root, 'config', 'opencode'), join(root, 'tmp'), join(root, 'home')]) {
    mkdirSync(dir, { recursive: true });
  }
  const observer = join(root, 'observer');
  mkdirSync(observer);
  copyFileSync(new URL('./opencode-tui-smoke-observer.mjs', import.meta.url), join(observer, 'tui.js'));
  writeFileSync(join(observer, 'package.json'), JSON.stringify({ type: 'module' }));
  const config = {
    model: 'harbor-smoke/mock',
    providers: {
      'harbor-smoke': {
        name: 'AgentHarbor Loopback',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'loopback-dummy' },
        models: { mock: { name: mockModel, modalities: { input: ['text', 'image'], output: ['text'] } } },
      },
    },
  };
  writeFileSync(join(workspace, 'opencode.jsonc'), JSON.stringify(config));
  const existingPlugin = join(root, 'existing-plugin');
  mkdirSync(existingPlugin);
  writeFileSync(join(existingPlugin, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(existingPlugin, 'tui.js'), [
    "import { appendFileSync } from 'node:fs';",
    "export default { id: 'agentharbor.smoke-existing', setup() {",
    "  appendFileSync(process.env.OPENCODE_SMOKE_OBSERVATIONS, JSON.stringify({ kind: 'existing-plugin', pid: process.pid }) + '\\n');",
    "} };",
  ].join('\n'));
  const existingConfig = join(root, 'config', 'opencode', 'cli.json');
  const diskConfig = JSON.stringify({
    keybinds: { 'open.menu': 'ctrl+u' },
    plugins: [pathToFileURL(existingPlugin + '/').href],
  });
  writeFileSync(existingConfig, diskConfig);
  const configContent = JSON.stringify({ prompt: { paste: 'full' }, plugins: [pathToFileURL(observer + '/').href] });
  const configVariables = {
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    OPENCODE_DB: dbFile,
    OPENCODE_TEST_HOME: join(root, 'home'),
    TMP: join(root, 'tmp'),
    TEMP: join(root, 'tmp'),
    TMPDIR: join(root, 'tmp'),
  };
  const settings = {
    OPENCODE_CLI_CONFIG_CONTENT: configContent,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    TERM: 'xterm-256color',
  };
  const pathVariables = Object.keys(configVariables);
  const cliLaunch = [
    ...Object.entries(configVariables).map(([key, path]) => 'export ' + key + '=' + shellQuote(linuxPath(path))),
    ...Object.entries(settings).map(([key, value]) => 'export ' + key + '=' + shellQuote(value)),
    ...(windows ? ['export WSLENV=' + [...pathVariables.map((key) => key + '/p'), ...Object.keys(settings),
      'OPENCODE_SMOKE_OBSERVATIONS/p'].join(':')] : []),
  ].join('\n');
  writeFileSync(profileScript, cliLaunch + '\n');

  const version = nativeCli('--version');
  assert.equal(version, 'opencode v2.4.3');
  const tmuxVersion = tmux(['-V']);
  assert.equal(tmuxVersion, 'tmux 3.6');
  console.log(version + (windows ? ' via WSL ' + distro : ' on Linux') + ', ' + tmuxVersion);
  const debug = nativeCli('debug', 'paths');
  const paths = Object.fromEntries(debug.split(/\r?\n/).map((line) => line.trim().split(/\s+(.+)/).slice(0, 2)));
  const canonical = (path) => path.replaceAll('\\', '/').toLowerCase();
  for (const field of ['home', 'data', 'cache', 'config', 'state', 'tmp', 'db']) {
    assert.ok(paths[field] && canonical(paths[field]).startsWith(canonical(root) + '/'), field + ': ' + paths[field]);
  }
  assert.equal(canonical(paths.db), canonical(dbFile));
  console.log('  isolated debug paths:', debug);

  const external = openPane('external');
  await waitFor('external model and home route', () => capture(external).includes(mockModel) && route(external)?.type === 'home');
  await submit(external, promptExternal);
  const externalId = await waitFor('external id', () => sessionIn(external));
  const externalStream = await waitFor('external stream', () => requests.find(
    (request) => request.prompt === promptExternal && request.streamed,
  ));
  await waitFor('external partial reply before opening the other panes', () => capture(external).includes(replyExternal));
  const alpha = openPane('alpha');
  const beta = openPane('beta');
  await waitFor('both new routes and model', () => [alpha, beta].every(
    (pane) => route(pane)?.type === 'home' && capture(pane).includes(mockModel),
  ));
  await Promise.all([submit(alpha, promptA), submit(beta, promptB)]);
  const alphaId = await waitFor('alpha id', () => sessionIn(alpha));
  const betaId = await waitFor('beta id', () => sessionIn(beta));
  assert.equal(new Set([alphaId, betaId, externalId]).size, 3);
  console.log('  distinct pane routes', { alpha, alphaId, beta, betaId, external, externalId });
  for (const [id, prompt] of [[alphaId, promptA], [betaId, promptB], [externalId, promptExternal]]) {
    const userRow = await waitFor('first durable user row for ' + id, () => sql(
      (db) => db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'user'").get(id),
    ));
    assert.equal(JSON.parse(userRow.data).text, prompt);
  }
  const held = await waitFor('alpha held response', () => requests.find((entry) => entry.streamed && entry.prompt?.startsWith('Harbor alpha:')));
  assert.equal(held.prompt, promptA);
  await waitFor('partial alpha reply on screen', () => capture(alpha).includes(partial));
  await waitFor('beta reply', () => capture(beta).includes(replyB));
  assert.ok(!capture(beta).includes(partial));
  assert.ok(!capture(external).includes(partial));
  assert.ok(!held.finished);
  assert.ok(!held.closed);
  const during = snapshot('during partial', alphaId);
  assert.equal(during.session.time_idle, null);
  assert.ok(during.walBytes > 0);
  const userRows = during.messages.filter((row) => row.type === 'user');
  assert.equal(userRows.length, 1);
  assert.equal(JSON.parse(userRows[0].data).text, promptA);
  const delta = await waitFor('passive alpha text delta', () => observedEvent(alpha, 'session.text.delta', alphaId));
  assert.equal(delta.data.delta, partial);
  console.log('  passive text delta', JSON.stringify(delta));
  assert.equal(delta.data.assistantMessageID, during.parts[0].message_id);
  assert.equal(delta.data.ordinal, during.parts[0].ordinal);
  inspectFromWsl(alphaId, promptA);
  assert.ok(!externalStream.closed && !externalStream.finished);
  externalStream.finish();
  held.finish(' harbor-stream-finished');
  await waitFor('alpha final reply and event', () => capture(alpha).includes(replyA)
    && observedEvent(alpha, 'session.execution.succeeded', alphaId));

  await waitFor('external stream finished', () => observedEvent(external, 'session.execution.succeeded', externalId));
  const finished = snapshot('completed alpha', alphaId);
  assert.equal(finished.session.idle_outcome, 'succeeded');
  assert.deepEqual(
    finished.messages.filter((row) => row.type === 'user').map((row) => JSON.parse(row.data).text),
    [promptA],
  );
  assert.equal(JSON.parse(finished.parts.find((part) => part.type === 'text').data).text, replyA);
  assert.equal(finished.parts[0].message_id, during.parts[0].message_id);
  assert.equal(finished.parts[0].ordinal, during.parts[0].ordinal);
  const listed = JSON.parse(nativeCli('--standalone', 'session', 'list', '--format', 'json'));
  for (const id of [alphaId, betaId, externalId]) {
    assert.equal(listed.find((row) => row.id === id)?.title, identicalTitle);
  }
  console.log('  native session list confirmed identical titles for three distinct IDs');
  tmux(['kill-pane', '-t', alpha]);
  const resumed = openPane('resumed', alphaId);
  await waitFor('resumed route and history', () => sessionIn(resumed) === alphaId
    && capture(resumed).includes(replyA) && capture(resumed).includes('Harbor alpha:'));

  await submit(resumed, promptAbort);
  const interrupted = await waitFor('held interrupt', () => requests.find((entry) => entry.prompt === promptAbort && entry.streamed));
  await waitFor('interruptable partial', () => capture(resumed).includes('harbor-interrupt-started'));
  keys(resumed, 'Escape');
  await waitFor('armed keyboard interrupt', () => capture(resumed).includes('esc again to interrupt'));
  keys(resumed, 'Escape');
  await waitFor('keyboard interrupt and upstream close', () => interrupted.closed
    && observedEvent(resumed, 'session.execution.interrupted', alphaId));
  assert.ok(!interrupted.finished);
  assert.equal(sessionIn(resumed), alphaId);
  assert.equal(sessionIn(beta), betaId);
  assert.equal(sessionIn(external), externalId);
  assert.equal(requests.filter((entry) => entry.prompt === promptA).length, 1);
  console.log('  terminal interrupt closed mock stream, unrelated routes preserved');

  const originalPid = route(resumed).pid;
  keys(resumed, 'C-u');
  const picker = await waitFor('native same-title picker via on-disk keybind', () => {
    const screen = capture(resumed);
    return screen.includes('Search sessions and projects') && screen;
  });
  console.log('  session picker visible lines', picker.split('\n').filter(
    (line) => /Recent|Open|Session|Identical Harbor/.test(line),
  ).map((line) => line.trim()).join(' | '));
  keys(resumed, 'Escape');
  await waitFor('closed picker', () => !capture(resumed).includes('Search sessions and projects'));
  for (let attempt = 0; attempt < 4 && sessionIn(resumed) !== betaId; attempt++) {
    const before = sessionIn(resumed);
    keys(resumed, 'M-Down');
    await waitFor('session tab switch', () => sessionIn(resumed) && sessionIn(resumed) !== before);
  }
  assert.equal(sessionIn(resumed), betaId);
  assert.equal(route(resumed).pid, originalPid);
  await waitFor('beta history displayed in resumed pane', () => capture(resumed).includes(replyB));
  assert.ok(!capture(resumed).includes(replyA));
  assert.equal(sessionIn(beta), betaId);
  assert.equal(sessionIn(external), externalId);
  console.log('  same-title terminal switch', { pane: resumed, pid: originalPid, from: alphaId, to: betaId });
  const preservedPlugin = readObservations(resumed).some((entry) => entry.kind === 'existing-plugin');
  assert.equal(preservedPlugin, false);
  const configOnly = openPane('config-only', undefined, false);
  await waitFor('disk-only plugin initializes without env override', () => readObservations(configOnly)
    .some((event) => event.kind === 'existing-plugin'));
  assert.equal(readFileSync(existingConfig, 'utf8'), diskConfig);
  console.log('  CLI env injection retained disk keybind; env plugins replaced the disk array');

  await submit(resumed, promptQuestion);
  const asked = await waitFor('question tool and dialog', () => {
    const called = observedEvent(resumed, 'session.tool.called', betaId);
    const form = observedEvent(resumed, 'form.created', betaId);
    const screen = capture(resumed);
    return called && form && screen.includes('Which smoke option should OpenCode use?') && { called, form, screen };
  });
  assert.ok(asked.screen.includes('Alpha option') && asked.screen.includes('Beta option'));
  console.log('  tool called', JSON.stringify(asked.called));
  console.log('  form created', JSON.stringify(asked.form));
  const waitingForChoice = snapshot('awaiting tool choice', betaId);
  const tool = waitingForChoice.parts.find((part) => part.type === 'tool');
  assert.equal(tool.call_id, asked.called.data.id);
  assert.equal(JSON.parse(tool.data).state.status, 'running');
  keys(resumed, 'Enter');
  const succeeded = await waitFor('tool success and final turn', () => {
    const event = observedEvent(resumed, 'session.tool.success', betaId);
    return event && capture(resumed).includes(replyQuestion) && event;
  });
  assert.equal(succeeded.data.id, asked.called.data.id);
  assert.ok(observedEvent(resumed, 'form.replied', betaId));
  console.log('  tool success', JSON.stringify(succeeded));
  const completedTool = snapshot('completed tool', betaId).parts.find((part) => part.type === 'tool');
  assert.equal(JSON.parse(completedTool.data).state.status, 'completed');
  assert.ok(!capture(beta).includes(replyQuestion));
  assert.ok(!capture(external).includes(replyQuestion));

  const image = join(workspace, 'harbor pixel.png');
  writeFileSync(image, Buffer.from(imageBytes, 'base64'));
  paste(resumed, image);
  const attachmentMarker = await waitFor('image attachment in composer', () => {
    const screen = capture(resumed);
    return screen.match(/\[Image\s+\d+\]|harbor pixel\.png/)?.[0];
  });
  await submit(resumed, promptAttachment);
  await waitFor('vision model received attachment', () => capture(resumed).includes(replyAttachment));
  const imageInput = snapshot('image turn', betaId).messages
    .filter((row) => row.type === 'user').map((row) => JSON.parse(row.data)).at(-1);
  assert.ok(imageInput.text.includes(promptAttachment));
  assert.equal(imageInput.files.length, 1);
  const [file] = imageInput.files;
  assert.equal(file.mime, 'image/png');
  assert.equal(file.data, imageBytes);
  assert.equal(file.name, 'harbor pixel.png');
  assert.deepEqual(file.source, { type: 'uri', uri: pathToFileURL(image).href });
  assert.equal(file.mention.text, attachmentMarker);
  assert.ok(capture(resumed).includes('harbor pixel.png'));
  console.log('  attachment marker and durable filename', attachmentMarker, file.name);
}

function stopTmux() {
  if (!tmuxLaunchAttempted) return;
  const stopped = tryLinux(tmuxCommand(['kill-server']));
  const probe = tryLinux(tmuxCommand(['list-sessions']));
  function absent(result) {
    return result.status === 1 && /no server running|error connecting to .+\((?:No such file or directory|Connection refused)\)/i
      .test(result.stderr);
  }
  assert.ok(stopped.status === 0 || absent(stopped),
    'Could not stop the isolated tmux server: ' + (stopped.error?.message ?? stopped.stderr));
  assert.ok(absent(probe),
    'Could not verify the isolated tmux server stopped: ' + (probe.error?.message ?? probe.stderr));
}

async function closeModelListener() {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
    server.closeAllConnections();
  });
  assert.equal(server.listening, false);
}

async function removeProfile() {
  for (let attempt = 0; ; attempt++) {
    const entry = lstatSync(root, { throwIfNoEntry: false });
    if (!entry) return;
    assert.ok(entry.isDirectory() && realpathSync(root) === canonicalRoot, 'Smoke profile path was substituted');
    try {
      rmSync(root, { recursive: true });
      break;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error.code)) throw error;
      await delay(100);
    }
  }
  assert.ok(!existsSync(root), 'smoke profile survived teardown');
}

try {
  await main();
} catch (error) {
  process.exitCode = 1;
  console.error(error);
  for (const [name, pane] of panes) {
    try {
      console.error('  ' + name + ' ' + pane + ' screen:\n' + capture(pane));
      console.error('  observations:', readObservations(pane));
    } catch {
      // An earlier phase may already have closed the pane.
    }
  }
} finally {
  for (const [name, cleanup] of [
    ['isolated tmux server', stopTmux],
    ['loopback model listener', closeModelListener],
    ['temporary profile', removeProfile],
  ]) {
    try {
      await cleanup();
      console.log('  closed ' + name);
    } catch (error) {
      process.exitCode = 1;
      console.error('Failed to clean up ' + name, error);
    }
  }
}
if (!process.exitCode) console.log('OpenCode TUI smoke passed.');
