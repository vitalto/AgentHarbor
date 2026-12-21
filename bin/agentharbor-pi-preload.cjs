const fs = require('node:fs');
const path = require('node:path');

function readConfig(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function applyResources(root, agentDir, args) {
  const mcp = readConfig(path.join(root, 'mcp.json'));
  if (Object.values(mcp.mcpServers ?? {}).some(server => server && server.enabled !== false)) {
    fs.writeFileSync(path.join(agentDir, 'mcp.json'), JSON.stringify(mcp) + '\n');
    const disabled = args.indexOf('--no-mcp');
    if (disabled >= 0) args.splice(disabled, 1);
    args.push('-e', 'builtin:mcp', '-e', 'builtin:tool-search');
  }

  const skills = path.join(root, 'skills');
  if (fs.lstatSync(skills, { throwIfNoEntry: false })?.isDirectory()) args.push('--skill', skills);

  const directory = path.join(root, 'extensions');
  const { enabled = [] } = readConfig(path.join(root, 'extensions.json'));
  for (const name of enabled) {
    if (typeof name !== 'string'
        || !/^[a-z\d][a-z\d._-]*(?:\.(?:js|ts)|\/index\.(?:js|ts))$/i.test(name)) continue;
    const file = path.join(directory, name);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const relative = path.relative(fs.realpathSync(directory), fs.realpathSync(file));
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) args.push('-e', file);
  }
}

// LocalAgentLab owns backend lifetime and the Pi CLI arguments. Opt this one
// interactive invocation into the explicit session file.
if (/[\\/]@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/i.test(process.argv[1] ?? '')
    && process.env.AH_PI_SESSION_FILE) {
  const { AH_PI_RESOURCES_DIRECTORY: resources, PI_CODING_AGENT_DIR: agentDir } = process.env;
  if (resources && agentDir) applyResources(resources, agentDir, process.argv);
  process.argv.push('--session', process.env.AH_PI_SESSION_FILE,
    '--session-dir', path.dirname(process.env.AH_PI_SESSION_FILE),
    '-e', process.env.AH_PI_SESSION_EXTENSION);
}
if (process.env.AH_PI_PREVIOUS_NODE_OPTIONS) {
  process.env.NODE_OPTIONS = process.env.AH_PI_PREVIOUS_NODE_OPTIONS;
} else {
  delete process.env.NODE_OPTIONS;
}
delete process.env.AH_PI_PREVIOUS_NODE_OPTIONS;
delete process.env.AH_PI_SESSION_FILE;
delete process.env.AH_PI_RESOURCES_DIRECTORY;
