// LocalAgentLab owns backend lifetime and the Pi CLI arguments. Opt this one
// interactive invocation into the explicit session file.
if (/[\\/]@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/i.test(process.argv[1] ?? '')
    && process.env.AH_PI_SESSION_FILE) {
  process.argv.push('--session', process.env.AH_PI_SESSION_FILE,
    '--session-dir', require('node:path').dirname(process.env.AH_PI_SESSION_FILE),
    '-e', process.env.AH_PI_SESSION_EXTENSION);
}
if (process.env.AH_PI_PREVIOUS_NODE_OPTIONS) {
  process.env.NODE_OPTIONS = process.env.AH_PI_PREVIOUS_NODE_OPTIONS;
} else {
  delete process.env.NODE_OPTIONS;
}
delete process.env.AH_PI_PREVIOUS_NODE_OPTIONS;
delete process.env.AH_PI_SESSION_FILE;
