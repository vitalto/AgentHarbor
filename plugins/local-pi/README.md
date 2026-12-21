# Local Pi plugin

Open Pi from the app sidebar to see Windows Basalt status, its active configuration and the Pi terminals using it. Save a profile, Context Mode and reasoning effort there to preselect them in the Chat model picker for new Pi sessions. The Pi tab in a project also lets you download the selected session's original transcript. Use the standard Chat and Shell tabs to work with Pi.

Install into the WSL account running AgentHarbor.

```bash
ln -s /path/to/agentharbor/plugins/local-pi ~/.agentharbor/plugins/local-pi
```

Open a Windows-drive project, select a Pi profile in the standard model picker, then send a message in Chat. The reasoning effort selected in Chat applies on the next send. Default keeps the level already selected in Pi. AgentHarbor starts native Pi on the first send. Shell attaches to the same Pi process. Terminals using the same profile share its slots and FIFO queue. The last terminal releases the backend. An autonomous la launch retains exclusive ownership. Switch profiles by creating a separate session.

Manage global MCP servers, skills and extensions under **Settings → Agents → Pi**. AgentHarbor reads the same resource catalog that `Start-LocalAgent.ps1` uses for `la`. Install skills into the native Windows `~/.agents/skills` directory. The launcher reads MCP and optional extensions from Windows `~/.agentharbor/pi-resources` or `LA_PI_RESOURCES_DIRECTORY` if configured. Put local `.ts` or `.js` extension entrypoints in its `extensions` directory, refresh the list and enable them. The launcher also lists its built-in selections and when they activate. Changes apply when starting a new Pi process.

Windows PowerShell 7 runs `D:/Develop/LocalAgentLab/tools/Start-LocalAgent.ps1`. The launcher must expose SharedCatalog and SharedBasalt from the LocalAgentLab shared-backend change. The Agent profile is the default. The native /new action keeps the terminal lease and switches the AgentHarbor conversation. When AgentHarbor is installed on the Linux filesystem, it copies the bridge scripts to `%LOCALAPPDATA%/AgentHarbor/pi-bridge` so Windows PowerShell can run them under its existing execution policy. The bridge invokes the launcher with a validated profile and adds an explicit Pi `--session` file to that process. The provider does not bind or forward port 8640.

The standard sessions index scans the LocalAgentLab output tree and the local Pi session directory. Set `AH_PI_HISTORY_ROOTS` to a colon-separated list of WSL directories to index a different set of Pi stores. Set `AH_PI_LAUNCHER` for another Windows or WSL path to the compatible launcher. New and resumed sessions write to `$AH_STATE_DIR/pi-sessions` (default `~/.agentharbor/pi-sessions`). Opening an imported session for the first time requires a profile and copies its transcript before Pi can migrate or append to it. Imported files also have a retained snapshot under `$AH_STATE_DIR/pi-archive`. Native IDs and project paths survive the copy. The Pi tab can download the native JSONL, including state and branch links. Chat shows the chronological transcript. Compaction affects the model context. Closing a window and archiving a session leave the JSONL on disk.
