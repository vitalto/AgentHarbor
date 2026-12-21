# Local Pi plugin

The Pi tab opens the native Windows Pi TUI in the selected project's AgentHarbor Shell. The model stays local to Windows. The plugin and server share the live allowlist declared by the LocalAgentLab launcher.

Install into the WSL account running AgentHarbor.

```bash
ln -s /path/to/agentharbor/plugins/local-pi ~/.agentharbor/plugins/local-pi
```

Open a Windows-drive project, choose the Pi tab, pick a profile and optionally enable Context Mode, then select **Start new Pi session**. Switch profiles by creating a separate session. The first terminal starts shared Basalt. Terminals using the same profile share its slots and FIFO queue. The last terminal releases the backend. An autonomous la launch retains exclusive ownership. Disconnect and Continue in Shell reattach to the same tmux window. Use **Stop Pi terminal** in the Pi tab to close the terminal and allow the launcher to release the backend.

Windows PowerShell 7 runs `D:/Develop/LocalAgentLab/tools/Start-LocalAgent.ps1`. The launcher must expose SharedCatalog and SharedBasalt from the LocalAgentLab shared-backend change. The Agent profile is the default. The native /new action keeps the terminal lease and switches the AgentHarbor conversation. When AgentHarbor is installed on the Linux filesystem, it copies the bridge scripts to `%LOCALAPPDATA%/AgentHarbor/pi-bridge` so Windows PowerShell can run them under its existing execution policy. The bridge invokes the launcher with a validated profile and adds an explicit Pi `--session` file to that process. The provider does not bind or forward port 8640.

The standard sessions index scans the LocalAgentLab output tree and the local Pi session directory. Set `AH_PI_HISTORY_ROOTS` to a colon-separated list of WSL directories to index a different set of Pi stores. Set `AH_PI_LAUNCHER` for another Windows or WSL path to the compatible launcher. New and resumed sessions write to `$AH_STATE_DIR/pi-sessions` (default `~/.agentharbor/pi-sessions`). Opening an imported session for the first time requires a profile and copies its transcript before Pi can migrate or append to it. Imported files also have a retained snapshot under `$AH_STATE_DIR/pi-archive`. Native IDs and project paths survive the copy. The Pi tab can download the native JSONL, including state and branch links. Chat shows the chronological transcript. Compaction affects the model context. Closing a window and archiving a session leave the JSONL on disk.
