# Antigravity Patcher plugin - design

Small change: one AgentHarbor plugin, no core changes.

## Goal

Patch Google Antigravity CLI (`agy.exe`) from AgentHarbor so its local "Eligibility Check"
screen stops blocking sessions, without depending on a copy of the patcher in `Downloads`
and without an interactive terminal.

The patcher is QNIX-Dev/eligibility-antigravity-patcher (`manager.py`, MIT). It finds the
eligibility gate by signature, patches only the exact original or already-patched bytes,
keeps `*.agybak`, verifies the write, and rolls back on failure.

## Non-goals

- No auto-patching on server boot or session launch. Patching is a deliberate button press.
- No quotas, account switching, or other `agy-manager` features in the first version.
- No AgentHarbor core changes.

## Why a plugin and not a button in the shell

Plugins cannot open AgentHarbor's tmux terminal, and the TUI version would leave a terminal
window open. A plugin page with server RPC can run the non-interactive CLI (`status`,
`patch cli`, `restore cli`) and show the result inline.

## Approach

App-slotted plugin `antigravity-patcher` with a server process, following `plugins/pages`:

- `manifest.json`, `index.js` (plain DOM, AgentHarbor theme variables), `server.mjs`,
  shared logic in `patcher-store.mjs`, tests.
- Page in the sidebar shows one target: Antigravity CLI.
- Buttons: Patch, Restore, Refresh, and a small "Update script" action.
- Requests are serialized, run with a timeout, and return captured output.

Alternatives considered: a tab plugin (no benefit, page is global), a core button (more code,
requires a rebuild, and the user only needs one machine), auto-patch (hidden binary writes).

## Behavior

- Script location: `~/.agentharbor/plugin-data/antigravity-patcher/manager.py`. If missing,
  the server downloads it from
  `https://raw.githubusercontent.com/QNIX-Dev/eligibility-antigravity-patcher/main/manager.py`
  on the first status request. `Update script` re-downloads it.
- Python: `python3` on Linux/WSL, `python` on Windows. A custom path can be set in the page
  settings and is stored in the plugin data directory.
- Target discovery: `cmd.exe /c where agy.exe` under WSL, `where agy.exe` on Windows, then
  the standard `%LOCALAPPDATA%\agy\bin\agy.exe` location. A custom path can be set in the
  page settings. Windows paths are translated to `/mnt/<drive>/...` for a Linux Python.
- Commands: `python manager.py --path-cli <agy> status|patch|restore cli`. Arguments are
  passed as an array, never through a shell.
- Status parsing: read `status: patched` / `status: unpatched` / `not found` from output.
- Runtime: 120 s timeout, process killed on timeout; one command at a time; output capped at
  8 KB. A failed patch because agy is running is shown as the command's error text.
- Double patch is safe: the patcher reports `already patched` and writes nothing.

## Files

- `plugins/antigravity-patcher/manifest.json`
- `plugins/antigravity-patcher/index.js`
- `plugins/antigravity-patcher/server.mjs`
- `plugins/antigravity-patcher/patcher-store.mjs`
- `plugins/antigravity-patcher/patcher-store.test.mjs`
- `package.json` test glob extended to every plugin's `*.test.mjs`

## Verification

- Unit tests: Windows/WSL path translation, target detection fallback, status parsing,
  command construction, output cap, timeout.
- Live check: status on the installed `agy.exe`, patch and restore on a copy of the binary,
  never the real file during tests.
- Install by symlinking the plugin into `~/.agentharbor/plugins/`, reload the page, confirm
  the page and RPC work.
