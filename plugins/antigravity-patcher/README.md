# Antigravity Patcher plugin

An AgentHarbor page that patches the Antigravity CLI (`agy.exe`) so the local "Eligibility
Check" screen stops blocking sessions.

The plugin uses [agy-manager](https://github.com/QNIX-Dev/eligibility-antigravity-patcher)
(`manager.py`, MIT). It downloads `manager.py` from the repository's `main` branch on first use
into `~/.agentharbor/plugin-data/antigravity-patcher/`, so no local copy is needed.

## Install

The plugin ships with AgentHarbor but stays off until it is linked into the plugins folder:

```bash
ln -s /path/to/agentharbor/plugins/antigravity-patcher ~/.agentharbor/plugins/antigravity-patcher
```

Then restart AgentHarbor or reload the page, and open **Antigravity Patcher** in the sidebar.

## Use

- **Patch** turns the local eligibility gate off.
- **Restore** returns the original binary from `agy.exe.agybak`.
- **Refresh** re-reads the current state.
- **Update script** downloads the latest `manager.py`.

Patching is safe to repeat: the patcher reports `already patched` and writes nothing. Close
running `agy` windows first; the patcher cannot write to a binary that is in use.

Settings at the bottom of the page take a custom `agy.exe` path and a custom Python interpreter.

## Files

- `manifest.json`: plugin manifest (slot `app`, entry, server).
- `index.js`: the page UI, plain DOM using AgentHarbor's theme variables.
- `server.mjs`: local HTTP server AgentHarbor starts and proxies under `/api/plugins/antigravity-patcher/rpc/*`.
- `patcher-store.mjs`: path translation, status parsing, script download, target discovery, command runner.
- `patcher-app.mjs`: endpoint logic and request serialization.
