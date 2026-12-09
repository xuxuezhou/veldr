# Reference

Commands, flags, settings, keyboard shortcuts, endpoints, environment variables and files. `make check` fails when a flag or a route of the hub is missing here (`backend/scripts/reference.ts`); the tables of settings and commands are generated (`make tokens`), never edited by hand.

## Commands

The hub's executable is also the machine build of its platform ([42](features/42-typescript-backend.md)); a machine runs its own from `~/.veldr/agent/<build>/veldr`. The machine side's commands and `dial`, `pair` and `devices` run on Linux and macOS.

- `veldr [serve] [flags]`: the headless hub ([flags](#serve-flags)).
- `veldr desktop`: the desktop app's built-in hub, started by the app.
- `veldr dial [--instance NAME]`: connects stdin and stdout to the hub's `client.sock` as a hublink client and nothing more: the forced command of a restricted SSH key ([deployment](deployment.md#remote-mode-hublink)).
- `veldr pair [--instance NAME] [--pubkey KEY --name NAME [--user USER] [--device-class desktop|mobile]]`: pairs a device's key directly, as the owner of `client.sock`; pairing as `owner` also restores `owner` as an administrator.
- `veldr devices [--instance NAME] [list | revoke ID] [--json]`: lists paired devices or revokes one.
- `veldr fetch-assets [flags] DIR`: downloads code-server releases and extensions for an offline site ([deployment](deployment.md#air-gapped-networks)); `--help` lists its flags.
- `veldr version`: the version.
- `veldr node [--instance NAME] [--takeover]`: a machine's node ([39](features/39-nodes.md)), started by the hubs and ending after the last one leaves; `--takeover` replaces the running node.
- `veldr node dial [--instance NAME] [--client ID]`: what a hub runs over ssh: connects to the node, starting one if none answers.
- `veldr node stop [--instance NAME] [--terminal-core]`: stops the instance's nodes; `--terminal-core` also stops its terminal core, ending its terminals.
- `veldr open [-g] PATH[:LINE[:COL]]...`, or `veldr PATH...`: in a terminal the product started, shows files in an editor and folders in the file explorer of the window that shows the terminal ([49](features/49-terminal-command.md)).
- `veldr mcp [--instance NAME] [--socket PATH]`: the variable vault's MCP server on stdio for coding agents ([30](features/30-variable-vault.md)).
- `veldr chat-host`, `veldr collab-mcp`, `veldr term-env`, `veldr ssh-askpass`: internal, started by the node, the chat host, the terminal core and ssh.
- `veldr-gui gui-wm`, `gui-probe`, `gui-keep`, `gui-wl`: the GUI helper of program windows on Linux machines, started by the node ([14](features/14-gui-windows.md)).

The terminals the product starts find `~/.veldr[-<instance>]/bin` first in `PATH`, with `veldr` and `veldr-mcp`; add that directory to `PATH` to have them in other shells.

## `serve` flags

A setting's flag (the Flag column of [settings](#settings)) fixes the setting for every machine and locks it in the UI; `--flag=` fixes it empty, and a boolean flag also takes `on` and `off`. The others:

- `--instance`: the hub's instance (lowercase letters, digits, dashes), and the default of `--node-instance`.
- `--node-instance`: the namespace: the data directory `~/.veldr[-<instance>]` on the hub host and on the machines, whose nodes, terminals and chats the namespace's hubs share; empty is the default namespace, the desktop app's ([39](features/39-nodes.md)).
- `--machine`: connects only these machines, by id, label or ssh target (repeatable).
- `--ssh`: an ssh target (`[user@]host`, an `ssh://` URL or a `~/.ssh/config` alias) for this run, not stored (repeatable).
- `--audit-log`: a file to append security-relevant events to, as JSON lines.
- `--code-server-version`: the code-server release machines get.
- `--code-server-url`: download URL template of code-server releases (`{version}`, `{asset}`, `{file}`), for a mirror.
- `--extension-url`: download URL template of extensions (`{publisher}`, `{name}`, `{version}`, `{file}`).
- `--code-server-idle`: stops a machine's code-server after this long without VS Code connections (`20m`, `1h30m`; `0`: never).
- `--seed-dir`: a directory of pre-downloaded artifacts (from `fetch-assets`, and the Agent SDK tarball of Claude Code's chats), searched before the cache (repeatable).
- `--offline`: never download: artifacts come from `--seed-dir` or the cache.
- `--npm-registry`: the npm registry or mirror the Agent SDK of Claude Code's chats is downloaded from.
- `--agent-dir`: a directory of machine builds with the release's `SHA256SUMS`, searched first ([deployment](deployment.md#air-gapped-networks)).
- `--ext-dir`: a directory with `veldr-bridge.vsix`, used instead of the embedded one.
- `--parent-stdio`: for launchers and tests: prints a JSON `ready` line on stdout once listening, and exits when stdin closes.

Machines see the download URLs on their command lines, so `--code-server-url` and `--npm-registry` carry no credentials; a mirror that needs them goes through `--seed-dir`.

## `fetch-assets` flags

`--platforms` selects the code-server builds; `--code-server-version`, `--code-server-url`, `--extension-url`, `--seed-dir` and `--offline` are those of `serve`.

## Settings

Settings are edited in the settings tab ([13](features/13-settings-and-appearance.md)) or by hand in `settings.json` ([files](#files-and-directories)); a setting with a scope takes a machine's own value under `"[machine:<id>]"`.

<!-- make tokens: settings -->

| Setting | Values | Default | Flag | Scope | Owner |
| --- | --- | --- | --- | --- | --- |
| `appearance.theme` | `system`, `light`, `dark` | `"system"` | – | – | `ui` |
| `appearance.colorTheme` | `blue`, `vscode`, `teal`, `violet`, `rose`, `amber`, `graphite` | `"blue"` | – | – | `ui` |
| `appearance.language` | `auto`, `en`, `zh-CN` | `"auto"` | – | – | `ui` |
| `appearance.uiFontSize` | integer, 11–20 | `13` | – | – | `ui` |
| `appearance.uiFontFamily` | string | `""` | – | – | `ui` |
| `appearance.uiCjkFontFamily` | string | `""` | – | – | `ui` |
| `window.zoom` | integer, 50–300 | `100` | – | – | `ui` |
| `window.material` | `opaque`, `glass` | `"opaque"` | – | – | `ui` |
| `window.opacity` | integer, 30–100 | `80` | – | – | `ui` |
| `layout.undoClose` | integer, 3–120 | `5` | – | – | `ui` |
| `layout.confirmBulkClose` | `true`, `false` | `true` | – | – | `ui` |
| `layout.swipeTools` | `auto`, `standard`, `reversed` | `"auto"` | – | – | `ui` |
| `layout.swipeTabs` | `auto`, `standard`, `reversed` | `"auto"` | – | – | `ui` |
| `notifications.sound` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.system` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.badge` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.mutedAgents` | list of strings | `["droid"]` | – | – | `ui` |
| `terminal.fontFamily` | string | `""` | – | – | `ui` |
| `terminal.cjkFontFamily` | string | `""` | – | – | `ui` |
| `terminal.fontSize` | number, 6–40 | `13` | – | – | `ui` |
| `terminal.fontWeight` | `regular`, `medium` | `"regular"` | – | – | `ui` |
| `terminal.lineHeight` | number, 0.8–2 | `1.05` | – | – | `ui` |
| `terminal.cursorStyle` | `block`, `bar`, `underline` | `"bar"` | – | – | `ui` |
| `terminal.cursorWidth` | number, 0.5–4 | `1` | – | – | `ui` |
| `terminal.cursorBlink` | `true`, `false` | `true` | – | – | `ui` |
| `terminal.scrollback` | integer, 0–100000 | `10000` | – | – | `ui` |
| `terminal.bell` | `none`, `sound`, `visual` | `"visual"` | – | – | `ui` |
| `terminal.optionIsMeta` | `true`, `false` | `false` | – | – | `ui` |
| `terminal.mathHover` | `true`, `false` | `true` | – | – | `ui` |
| `terminal.sshEnv` | `true`, `false` | `true` | – | per remote machine | `backend` |
| `terminal.copyOnSelect` | `true`, `false` | `false` | – | – | `ui` |
| `terminal.programClipboard` | `auto`, `ask`, `off` | `"auto"` | – | – | `ui` |
| `terminal.colorScheme.dark` | `default`, `dracula`, `gruvbox-dark`, `gruvbox-light`, `nord`, `one-dark`, `one-light`, `solarized-dark`, `solarized-light`, `tomorrow`, `tomorrow-night` | `"default"` | – | – | `ui` |
| `terminal.colorScheme.light` | `default`, `dracula`, `gruvbox-dark`, `gruvbox-light`, `nord`, `one-dark`, `one-light`, `solarized-dark`, `solarized-light`, `tomorrow`, `tomorrow-night` | `"default"` | – | – | `ui` |
| `terminal.boldIsBright` | `true`, `false` | `false` | – | – | `ui` |
| `terminal.colors.dark.foreground` | color `#rrggbb` | `"#f0f0f0"` | – | – | `ui` |
| `terminal.colors.dark.background` | color `#rrggbb` | `"#0a0a0a"` | – | – | `ui` |
| `terminal.colors.dark.cursor` | color `#rrggbb` | `"#f0f0f0"` | – | – | `ui` |
| `terminal.colors.dark.selection` | color `#rrggbb` | `"#3b4a6b"` | – | – | `ui` |
| `terminal.colors.dark.palette` | 16 colors | 16 colors of `spec/tokens.json` | – | – | `ui` |
| `terminal.colors.light.foreground` | color `#rrggbb` | `"#0a0a0a"` | – | – | `ui` |
| `terminal.colors.light.background` | color `#rrggbb` | `"#ffffff"` | – | – | `ui` |
| `terminal.colors.light.cursor` | color `#rrggbb` | `"#0a0a0a"` | – | – | `ui` |
| `terminal.colors.light.selection` | color `#rrggbb` | `"#b6d4fe"` | – | – | `ui` |
| `terminal.colors.light.palette` | 16 colors | 16 colors of `spec/tokens.json` | – | – | `ui` |
| `history.capture` | `true`, `false` | `false` | `--history-capture` | per machine | `backend` |
| `history.interval` | integer, 10–600 | `30` | – | per machine | `backend` |
| `history.lines` | integer, 100–10000 | `2000` | – | per machine | `backend` |
| `history.maxTerminals` | integer, 1–128 | `32` | – | per machine | `backend` |
| `history.maxTotalMB` | integer, 1–512 | `64` | – | per machine | `backend` |
| `history.days` | integer, 1–30 | `7` | – | per machine | `backend` |
| `purpose.chat.claude` | string | `"claude/"` | – | – | `backend` |
| `purpose.chat.codex` | string | `"codex/"` | – | – | `backend` |
| `purpose.chat.agy` | string | `"agy/"` | – | – | `backend` |
| `purpose.chat.kimi` | string | `"kimi/"` | – | – | `backend` |
| `purpose.chat.grok` | string | `"grok/"` | – | – | `backend` |
| `purpose.ai.commit` | string | `""` | – | – | `backend` |
| `purpose.ai.review` | string | `""` | – | – | `backend` |
| `purpose.ai.explain` | string | `""` | – | – | `backend` |
| `purpose.ai.translate` | string | `""` | – | – | `backend` |
| `purpose.ai.polish` | string | `""` | – | – | `backend` |
| `purpose.ai.complete` | string | `""` | – | – | `backend` |
| `purpose.ai.speech` | string | `""` | – | – | `backend` |
| `ai.allowOptInSubscriptions` | `true`, `false` | `false` | – | – | `backend` |
| `ai.commit.format` | `standard`, `conventional`, `oneLine`, `custom` | `"standard"` | – | – | `backend` |
| `ai.commit.instructions` | string, several lines | `""` | – | – | `backend` |
| `ai.commit.language` | string | `""` | – | – | `backend` |
| `ai.commit.historyCommits` | integer, 0–50 | `0` | – | – | `backend` |
| `ai.commit.maxDiffKiB` | integer, 4–256 | `64` | – | – | `backend` |
| `ai.translate.defaultLanguage` | string | `""` | – | – | `ui` |
| `ai.speech.autoPolish` | `true`, `false` | `false` | – | – | `ui` |
| `ai.complete.debounceMs` | integer, 100–1500 | `300` | – | – | `ui` |
| `ai.complete.contextTokens` | integer, 256–3072 | `1024` | – | – | `ui` |
| `ai.complete.maxTokens` | integer, 16–256 | `64` | – | – | `backend` |
| `ai.complete.multiline` | `auto`, `never`, `always` | `"auto"` | – | – | `ui` |
| `chat.allowFullAccess` | `true`, `false` | `false` | – | per machine | `backend` |
| `chat.permissionMode` | `default`, `acceptEdits`, `plan`, `full` | `"default"` | – | per machine | `backend` |
| `chat.idleStopMinutes` | integer, 5–1440 | `30` | – | per machine | `backend` |
| `chat.maxLive` | integer, 1–32 | `8` | – | per machine | `backend` |
| `chat.maxChats` | integer, 50–2000 | `500` | – | per machine | `backend` |
| `chat.retentionDays` | integer, 1–365 | `30` | – | per machine | `backend` |
| `chat.maxTotalMB` | integer, 64–2048 | `512` | – | per machine | `backend` |
| `chat.maxChatMB` | integer, 8–256 | `64` | – | per machine | `backend` |
| `chat.handoffMaxKB` | integer, 16–512 | `96` | – | – | `ui` |
| `chat.compactOptions` | `true`, `false` | `false` | – | – | `ui` |
| `chat.minimap` | `true`, `false` | `true` | – | – | `ui` |
| `chat.permissionMode.claude` | `inherit`, `default`, `acceptEdits`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.codex` | `inherit`, `default`, `acceptEdits`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.agy` | `inherit`, `default`, `acceptEdits`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.kimi` | `inherit`, `default`, `plan`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.grok` | `inherit`, `default`, `acceptEdits`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.newTabMenu.claude` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.codex` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.agy` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.kimi` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.grok` | `true`, `false` | `true` | – | – | `ui` |
| `chat.lastModel.claude` | string | `""` | – | – | `backend` |
| `chat.lastModel.codex` | string | `""` | – | – | `backend` |
| `chat.lastModel.agy` | string | `""` | – | – | `backend` |
| `chat.lastModel.kimi` | string | `""` | – | – | `backend` |
| `chat.lastModel.grok` | string | `""` | – | – | `backend` |
| `usage.refresh` | `manual`, `1`, `2`, `5`, `15`, `30`, `60`, `adaptive` | `"adaptive"` | – | – | `backend` |
| `usage.refreshOpen` | integer, 1–60 | `5` | – | – | `backend` |
| `usage.refreshWorking` | integer, 1–120 | `10` | – | – | `backend` |
| `usage.refreshIdle` | integer, 5–240 | `30` | – | – | `backend` |
| `usage.costRefresh` | integer, 1–1440 | `15` | – | – | `ui` |
| `usage.statusBar` | `true`, `false` | `true` | – | – | `ui` |
| `usage.statusBarWindow` | `auto`, `5h`, `7d`, `both` | `"auto"` | – | – | `ui` |
| `usage.statusBarProvider` | `auto`, `claude`, `codex`, `antigravity`, `kimi`, `grok` | `"auto"` | – | – | `ui` |
| `usage.alerts` | `true`, `false` | `true` | – | – | `backend` |
| `usage.thresholds` | list of strings | `["80","95"]` | – | – | `backend` |
| `usage.prices` | list of strings | `[]` | – | – | `backend` |
| `usage.providers.claude` | `true`, `false` | `true` | – | – | `backend` |
| `usage.claudeKeychain` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.codex` | `true`, `false` | `true` | – | – | `backend` |
| `usage.codexHomes` | list of strings | `[]` | – | – | `backend` |
| `usage.providers.antigravity` | `true`, `false` | `true` | – | – | `backend` |
| `usage.antigravityCli` | `true`, `false` | `false` | – | – | `backend` |
| `usage.providers.kimi` | `true`, `false` | `true` | – | – | `backend` |
| `usage.kimiRefresh` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.grok` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.deepseek` | `true`, `false` | `true` | – | – | `backend` |
| `usage.providers.opencode` | `true`, `false` | `true` | – | – | `backend` |
| `collab.mcp.default` | `true`, `false` | `false` | – | – | `backend` |
| `collab.managedConfig.default` | `true`, `false` | `false` | – | – | `backend` |
| `collab.approvalTimeout` | integer, 10–600 | `60` | – | – | `backend` |
| `collab.waitTimeout` | integer, 1–120 | `30` | – | – | `backend` |
| `plugins.vscode.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.browser.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.files.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.search.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.git.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.monitor.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.usage.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.vault.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.agents.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.chat.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.history.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.ai.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.whiteboard.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.databases.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.collab.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `files.showHidden` | `true`, `false` | `false` | – | – | `ui` |
| `files.exclude` | list of strings | `[".git",".svn",".hg","CVS",".DS_Store","Thumbs.db"]` | – | – | `ui` |
| `files.sortOrder` | `default`, `mixed`, `filesFirst`, `type`, `modified` | `"default"` | – | – | `ui` |
| `files.followFocus` | `true`, `false` | `true` | – | – | `ui` |
| `files.confirmTrash` | `true`, `false` | `false` | – | – | `ui` |
| `files.openLinks` | `editor`, `vscode` | `"editor"` | – | – | `ui` |
| `files.wordWrap` | `true`, `false` | `false` | – | – | `ui` |
| `git.mixedLineEndings` | `keep`, `unify`, `readOnly` | `"keep"` | – | – | `ui` |
| `git.changesView` | `list`, `tree` | `"list"` | – | – | `ui` |
| `git.untrackedChanges` | `mixed`, `separate` | `"mixed"` | – | – | `ui` |
| `git.diffCollapseUnchanged` | `true`, `false` | `true` | – | – | `ui` |
| `git.diffInline` | `true`, `false` | `false` | – | – | `ui` |
| `git.diffWordWrap` | `true`, `false` | `false` | – | – | `ui` |
| `git.autoFetch` | integer, 0–240 | `0` | – | – | `ui` |
| `git.confirmSync` | `true`, `false` | `false` | – | – | `ui` |
| `git.confirmCommitAll` | `true`, `false` | `true` | – | – | `ui` |
| `git.graphPageSize` | integer, 50–1000 | `300` | – | – | `ui` |
| `search.respectIgnoreFiles` | `true`, `false` | `true` | – | – | `ui` |
| `browser.openLinks` | `loopback`, `all`, `external` | `"loopback"` | – | – | `ui` |
| `browser.forwardIdle` | integer, 0–1440 | `30` | – | – | `backend` |
| `codeServer.install` | `push`, `download`, `existing` | `"push"` | `--code-server-install` | per machine | `backend` |
| `codeServer.path` | string | `""` | `--code-server-path` | per machine | `backend` |
| `gui.enabled` | `true`, `false` | `true` | `--gui` | per remote machine | `backend` |
| `gui.display` | `auto`, `xvfb` | `"auto"` | `--gui-display` | per remote machine | `backend` |
| `gui.gpu` | `vglrun`, `all` | `"vglrun"` | `--gui-gpu` | per remote machine | `backend` |
| `gui.gpuPick` | `true`, `false` | `false` | `--gui-gpu-pick` | per remote machine | `backend` |
| `gui.gpuChoice` | string | `"auto"` | – | per remote machine | `backend` |
| `gui.video` | `true`, `false` | `true` | `--gui-video` | per remote machine | `backend` |
| `databases.sessionIdle` | integer, 1–1440 | `10` | – | – | `backend` |
| `databases.maxSessions` | integer, 1–64 | `16` | – | – | `backend` |
| `vault.approvalTimeout` | integer, 10–600 | `60` | – | – | `backend` |
| `vault.autoLock` | integer, 0–1440 | `60` | – | – | `backend` |
| `vault.passphraseDays` | integer, 1–90 | `14` | – | – | `backend` |
| `vault.sessionIdle` | integer, 1–240 | `30` | – | – | `backend` |
| `vault.sessionMax` | integer, 1–24 | `12` | – | – | `backend` |
| `vault.runTimeout` | integer, 5–3600 | `120` | – | – | `backend` |
| `vault.runMaxTimeout` | integer, 5–3600 | `600` | – | – | `backend` |
| `vault.runOutput` | integer, 4–1024 | `64` | – | – | `backend` |
| `monitor.refreshSeconds` | integer, 1–30 | `2` | – | – | `ui` |
| `monitor.statusBar` | `true`, `false` | `true` | – | – | `ui` |
| `monitor.confirmKill` | `true`, `false` | `true` | – | – | `ui` |
| `remote.name` | string | `""` | – | – | `backend` |
| `remote.ssh` | `auto`, `on`, `off` | `"auto"` | – | – | `backend` |
| `remote.wss.listen` | string | `""` | `--wss-listen` | – | `backend` |
| `remote.wss.cert` | string | `""` | `--wss-cert` | – | `backend` |
| `remote.wss.key` | string | `""` | `--wss-key` | – | `backend` |
| `remote.wss.advertise` | list of strings | `[]` | – | – | `backend` |
| `remote.pairing.code` | `true`, `false` | `true` | – | – | `backend` |
| `remote.pairing.requests` | `true`, `false` | `true` | – | – | `backend` |
| `remote.cloud.url` | string | `""` | `--cloud-url` | – | `backend` |
| `remote.cloud.publish` | `true`, `false` | `false` | – | – | `backend` |
| `performance.keptTerminals` | integer, 0–64 | `12` | – | – | `ui` |
| `deps.channel` | `pinned`, `stable`, `beta` | `"pinned"` | – | – | `backend` |
| `deps.manifestUrl` | string | `""` | – | – | `backend` |
| `deps.autoCheck` | `true`, `false` | `false` | – | – | `backend` |
| `machines.download` | `true`, `false` | `true` | `--machine-download` | per machine | `backend` |
| `machines.transport` | `auto`, `quic`, `yamux` | `"yamux"` | – | per remote machine | `backend` |
| `machines.terminalCore` | `auto`, `internal`, `herdr-core` | `"auto"` | – | per machine | `backend` |

<!-- end of make tokens: settings -->

## Keyboard shortcuts

Keys are changed in **Settings → Keyboard Shortcuts** or in `keybindings.json` beside `settings.json` ([04](features/04-layout-and-keyboard.md)), a list of rules `{"key", "command", "when"}`; `"command": "-<id>"` removes a key.

- A key is strokes separated by spaces (a chord, `ctrl+k c`), each modifiers (`cmd`, `ctrl`, `alt`, `shift`) and a key joined by `+`. The first stroke holds `cmd`, `ctrl` or `alt`, or is a function key.
- A modifier alone binds only `ai.pushToTalk`: `alt` held, or `alt alt` tapped twice.
- `when`: `terminal` (the main window), `editor` (the main window except while a terminal has the keyboard), `vscode`, `dialog` or `always`.
- A command without a key (–) runs from menus, buttons and the command palette.

<!-- make tokens: commands -->

| Command | When | `mac` | `windows` | `linux` |
| --- | --- | --- | --- | --- |
| `app.commandPalette` | `terminal` | `cmd+shift+p` | `ctrl+shift+p` | `ctrl+shift+p` |
| `app.keyboardShortcuts` | `terminal` | `cmd+slash` | `ctrl+shift+slash` | `ctrl+shift+slash` |
| `app.settings` | `terminal` | `cmd+comma` | `ctrl+comma` | `ctrl+comma` |
| `app.agentAttention` | `terminal` | `cmd+shift+a` | `ctrl+shift+a` | `ctrl+shift+a` |
| `app.addMachine` | `terminal` | – | – | – |
| `app.fullDiskAccess` | `terminal` | – | – | – |
| `ai.pushToTalk` | `always` | `alt` | `alt` | `alt` |
| `workspace.switch` | `terminal` | `cmd+p` | `ctrl+shift+k` | `ctrl+shift+k` |
| `workspace.next` | `terminal` | `cmd+ctrl+down` | `ctrl+shift+pagedown` | `ctrl+alt+down` |
| `workspace.previous` | `terminal` | `cmd+ctrl+up` | `ctrl+shift+pageup` | `ctrl+alt+up` |
| `workspace.new` | `terminal` | `cmd+n` | `ctrl+shift+n` | `ctrl+shift+n` |
| `workspace.edit` | `terminal` | – | – | – |
| `workspace.mute` | `terminal` | – | – | – |
| `workspace.unmute` | `terminal` | – | – | – |
| `workspace.close` | `terminal` | – | – | – |
| `workspace.closeOthers` | `terminal` | – | – | – |
| `tab.new` | `terminal` | `cmd+t` | `ctrl+t` | `ctrl+t` |
| `tab.rename` | `terminal` | – | – | – |
| `tab.next` | `terminal` | `cmd+shift+bracketright`, `ctrl+tab` | `ctrl+tab` | `ctrl+tab`, `ctrl+pagedown` |
| `tab.previous` | `terminal` | `cmd+shift+bracketleft`, `ctrl+shift+tab` | `ctrl+shift+tab` | `ctrl+shift+tab`, `ctrl+pageup` |
| `tab.select1` | `terminal` | `cmd+1` | `alt+1` | `alt+1` |
| `tab.select2` | `terminal` | `cmd+2` | `alt+2` | `alt+2` |
| `tab.select3` | `terminal` | `cmd+3` | `alt+3` | `alt+3` |
| `tab.select4` | `terminal` | `cmd+4` | `alt+4` | `alt+4` |
| `tab.select5` | `terminal` | `cmd+5` | `alt+5` | `alt+5` |
| `tab.select6` | `terminal` | `cmd+6` | `alt+6` | `alt+6` |
| `tab.select7` | `terminal` | `cmd+7` | `alt+7` | `alt+7` |
| `tab.select8` | `terminal` | `cmd+8` | `alt+8` | `alt+8` |
| `tab.select9` | `terminal` | `cmd+9` | `alt+9` | `alt+9` |
| `tab.close` | `terminal` | `cmd+shift+w` | `ctrl+shift+w` | `ctrl+shift+w` |
| `tab.closeOthers` | `terminal` | – | – | – |
| `tab.closeRight` | `terminal` | – | – | – |
| `tab.closeSelected` | `terminal` | – | – | – |
| `tab.pin` | `terminal` | – | – | – |
| `tab.unpin` | `terminal` | – | – | – |
| `tab.mute` | `terminal` | – | – | – |
| `tab.unmute` | `terminal` | – | – | – |
| `browser.open` | `terminal` | – | – | – |
| `browser.reload` | `terminal` | – | – | – |
| `browser.focusAddress` | `editor` | `cmd+l` | `ctrl+l` | `ctrl+l` |
| `chat.new` | `terminal` | – | – | – |
| `whiteboard.open` | `terminal` | – | – | – |
| `databases.open` | `terminal` | – | – | – |
| `pane.splitRight` | `terminal` | `cmd+d` | `alt+shift+equal` | `ctrl+shift+d` |
| `pane.splitDown` | `terminal` | `cmd+shift+d` | `alt+shift+minus` | `ctrl+shift+o` |
| `pane.close` | `terminal` | `cmd+w` | – | – |
| `pane.zoom` | `terminal` | `cmd+shift+enter` | `ctrl+shift+enter` | `ctrl+shift+enter` |
| `pane.leave` | `editor` | `ctrl+b` | `ctrl+b` | `ctrl+b` |
| `pane.rename` | `terminal` | – | – | – |
| `pane.actions` | `terminal` | – | – | – |
| `pane.focusLeft` | `terminal` | `cmd+alt+left` | `alt+shift+left` | `alt+shift+left` |
| `pane.focusDown` | `terminal` | `cmd+alt+down` | `alt+shift+down` | `alt+shift+down` |
| `pane.focusUp` | `terminal` | `cmd+alt+up` | `alt+shift+up` | `alt+shift+up` |
| `pane.focusRight` | `terminal` | `cmd+alt+right` | `alt+shift+right` | `alt+shift+right` |
| `pane.focusNext` | `terminal` | – | – | – |
| `pane.focusPrevious` | `terminal` | – | – | – |
| `pane.back` | `terminal` | `cmd+bracketleft` | `alt+left` | `alt+left` |
| `pane.forward` | `terminal` | `cmd+bracketright` | `alt+right` | `alt+right` |
| `pane.undoClose` | `terminal` | `cmd+shift+t` | `ctrl+shift+t` | `ctrl+shift+t` |
| `agents.preview.cycle` | `terminal` | `cmd+shift+v` | – | – |
| `view.toggleSidebar` | `terminal` | `cmd+b` | `ctrl+shift+b` | `ctrl+shift+b` |
| `view.togglePanel` | `terminal` | `cmd+alt+b` | `alt+shift+b` | `alt+shift+b` |
| `view.panel.next` | `terminal` | – | – | – |
| `view.panel.previous` | `terminal` | – | – | – |
| `view.panel.files` | `terminal` | `cmd+shift+e` | `ctrl+shift+e` | `ctrl+shift+e` |
| `view.zoomIn` | `always` | `cmd+shift+equal`, `cmd+equal` | `ctrl+shift+equal`, `ctrl+equal` | `ctrl+shift+equal`, `ctrl+equal` |
| `view.zoomOut` | `always` | `cmd+minus` | `ctrl+minus` | `ctrl+minus` |
| `view.zoomReset` | `always` | `cmd+0` | `ctrl+0` | `ctrl+0` |
| `view.panel.vault` | `terminal` | – | – | – |
| `view.panel.usage` | `terminal` | – | – | – |
| `view.panel.git` | `terminal` | `ctrl+shift+g` | `ctrl+shift+g` | `ctrl+shift+g` |
| `view.panel.monitor` | `terminal` | – | – | – |
| `view.panel.search` | `terminal` | `cmd+shift+f` | `ctrl+alt+f` | `ctrl+alt+f` |
| `view.panel.collab` | `terminal` | – | – | – |
| `view.panel.whiteboard` | `terminal` | – | – | – |
| `browser.forwards` | `terminal` | – | – | – |
| `find.open` | `terminal` | `cmd+f` | `ctrl+shift+f` | `ctrl+shift+f` |
| `find.next` | `terminal` | `cmd+g` | – | – |
| `find.previous` | `terminal` | `cmd+shift+g` | – | – |
| `code.open` | `terminal` | `cmd+j` | `ctrl+shift+j` | `ctrl+shift+j` |
| `code.diff` | `terminal` | – | – | – |
| `code.gitGraph` | `terminal` | – | – | – |
| `git.graph` | `terminal` | – | – | – |
| `git.reviewQueue` | `terminal` | – | – | – |

<!-- end of make tokens: commands -->

## HTTP and WebSocket endpoints

The hub serves these over authenticated hublink sessions, and the desktop app's built-in hub to its windows ([architecture](architecture.md)). `{id}` is a machine's id. A route that changes state is refused below `operate` (`mutating`, `backend/kernel/http/app.ts`); access management, devices, remote publishing, AI provider entries and keys, the managed config's files and dependency changes need `admin` ([08](features/08-web-access-and-security.md)).

### Hub

| Endpoint | Purpose |
| --- | --- |
| `/` | The guard every request passes: Host, Origin and the caller's authentication ([SECURITY.md](../SECURITY.md)). |
| `GET /ws` | The hub's event channel (WebSocket). |
| `GET /api/ui/ws` | The UI's event channel (WebSocket): its settings, keybindings and Web Apps. |
| `GET /api/v1/term` | The terminal protocol (WebSocket, [22](features/22-terminal-protocol.md)). |
| `GET /api/config`, `GET /api/backend/config`, `GET /api/ui/config` | The hub's name and version, the caller's level, device class and capabilities. |
| `GET /api/settings`, `PUT /api/settings`, `DELETE /api/settings`, `DELETE /api/settings/unknown` | Settings: definitions and values; set or remove one; remove the keys no setting has. |
| `GET /api/backend/settings`, `PUT /api/backend/settings`, `DELETE /api/backend/settings`, `DELETE /api/backend/settings/unknown` | The same for the hub's own settings, per machine too. |
| `GET /api/ui/settings`, `PUT /api/ui/settings`, `DELETE /api/ui/settings`, `DELETE /api/ui/settings/unknown` | The same for the UI's settings. |
| `GET /api/keybindings`, `PUT /api/keybindings` | Commands, default keys, the user's rules and conflicts; replaces the rules. |
| `GET /api/web-apps`, `PUT /api/web-apps` | The desktop app's Web Apps and profiles ([45](features/45-web-apps.md)). |
| `GET /api/perf` | The hub process's CPU and memory use. |

### Access

Authorization ([08](features/08-web-access-and-security.md)) and remote publishing ([46](features/46-remote-mode.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/access/capabilities` | The caller's level, device class and what it may do. |
| `GET /api/access` | The whole authorization state. |
| `GET /api/access/users`, `POST /api/access/users`, `PATCH /api/access/users/{uid}`, `DELETE /api/access/users/{uid}` | Users. |
| `GET /api/access/grants`, `PUT /api/access/grants`, `DELETE /api/access/grants` | Grants: a subject's level on the resources of a tag. |
| `GET /api/access/tags`, `PUT /api/access/tags`, `DELETE /api/access/tags` | Custom tags of machines, workspaces and plugins. |
| `GET /api/access/pair-requests`, `POST /api/access/pair-requests/{rid}/approve`, `DELETE /api/access/pair-requests/{rid}` | Unknown devices' pairing requests: list, approve, reject. |
| `GET /api/access/pair-codes`, `POST /api/access/pair-codes`, `GET /api/access/pair-codes/{cid}`, `POST /api/access/pair-codes/{cid}/approve`, `DELETE /api/access/pair-codes/{cid}` | One-time pairing codes: list, issue, read, approve a claim, cancel or reject. |
| `GET /api/devices`, `DELETE /api/devices/{did}` | Paired devices; revokes one, ending its sessions at once. |
| `GET /api/remote` | What the hub publishes (SSH, WSS, the Cloud) and any error. |
| `POST /api/remote/cloud/login`, `DELETE /api/remote/cloud/login`, `POST /api/remote/cloud/logout` | Signs in to the Cloud with a device code, cancels, signs out. |
| `POST /api/remote/cloud/pair`, `GET /api/remote/cloud/pair/{sid}`, `POST /api/remote/cloud/pair/{sid}/confirm` | Pairs a device by the Cloud's QR code: start, poll, confirm. |
| `PUT /api/push/target`, `DELETE /api/push/target` | The calling phone's lock-screen notification target ([53](features/53-mobile-pwa.md#notifications)). |
| `PUT /api/push/presence` | Whether the calling phone shows its app. |

### Machines

| Endpoint | Purpose |
| --- | --- |
| `GET /api/machines` | The machines the caller may see, with their state. |
| `POST /api/machines` | Adds an SSH machine. |
| `PUT /api/machines/order` | The machines' order. |
| `GET /api/ssh/hosts` | The hub host's ssh configuration's host aliases not yet machines. |
| `DELETE /api/m/{id}`, `PUT /api/m/{id}/label`, `PUT /api/m/{id}/target`, `PUT /api/m/{id}/enabled` | Removes, renames, retargets, enables or disables a machine. |
| `GET /api/m/{id}/auth` | Interactive ssh login in a terminal (WebSocket). |
| `POST /api/m/{id}/auth/login`, `DELETE /api/m/{id}/auth/login` | An ssh sign-in whose prompts the page answers ([02](features/02-multi-machine-transport.md)), `accept_host_key` trusting a key never seen (administrators); ends it. |
| `GET /api/machines/known-hosts`, `DELETE /api/machines/known-hosts/{id}` | The host keys the hub's ssh trusts; removes one (administrators). |
| `GET /api/m/{id}/auth/secret`, `DELETE /api/m/{id}/auth/secret` | Which sign-in secrets are saved in the vault (one per kind); forgets them, or the one of `?kind=password\|passphrase`. |
| `GET /api/m/{id}/hc`, `POST /api/m/{id}/hc/{action}` | The terminal core's state; `start`, `stop` or `restart` it. |
| `GET /api/m/{id}/privacy` | macOS Full Disk Access of the node and the terminal core. |

### Files

| Endpoint | Purpose |
| --- | --- |
| `GET /api/m/{id}/file` | A file, with HTTP ranges. |
| `GET /api/m/{id}/list` | A directory's entries. |
| `GET /api/m/{id}/download` | A file, or several paths as a zip. |
| `POST /api/m/{id}/upload` | Writes the body to a file. |

### VS Code and program windows

| Endpoint | Purpose |
| --- | --- |
| `GET /api/m/{id}/code/status`, `POST /api/m/{id}/code/start`, `POST /api/m/{id}/code/stop` | code-server's state; installs and starts it; stops it ([05](features/05-vscode-panes.md)). |
| `/m/{id}/code/` | code-server behind the hub's proxy (`/m/{id}/code` redirects there). |
| `POST /api/m/{id}/bridge` | A command for a VS Code window: open, diff, Git Graph. |
| `GET /api/gui` | The program windows of every machine ([14](features/14-gui-windows.md)). |
| `POST /api/m/{id}/gui/enable` | Gives open terminals the display. |
| `POST /api/m/{id}/gui/override` | Overrides a machine's program windows for now: paused, without a GPU, or some GPUs blocked. |
| `POST /api/m/{id}/gui/restart` | Restarts the display now with the kind and GPU asked for. |
| `GET /m/{id}/gui/{win}/ws`, `POST /m/{id}/gui/{win}/close` | A window's frames and input (WebSocket); asks it to close. |

### Plugins

A plugin's routes are below `/api/p/<plugin>/` and `/api/m/{id}/p/<plugin>/` ([27](features/27-plugins.md)).

| Endpoint | Purpose |
| --- | --- |
| `POST /api/m/{id}/p/files/stat` | The state of paths, for the file explorer ([28](features/28-file-explorer.md)). |
| `POST /api/m/{id}/p/files/usage` | What paths hold: counts and sizes. |
| `GET /api/m/{id}/p/files/find` | Files and folders below a directory, by name. |
| `POST /api/m/{id}/p/files/{action}` | `mkdir`, `mkdirs`, `create`, `rename`, `move`, `copy`, `trash`, `untrash`, `remove`. |
| `POST /api/m/{id}/p/files/write` | Saves a file unless it changed since it was read. |
| `POST /api/m/{id}/p/files/upload` | Uploads a file. |
| `GET /api/m/{id}/p/files/reveal`, `POST /api/m/{id}/p/files/reveal` | Whether Reveal in Finder is offered; shows a path in the hub host's file manager. |
| `POST /api/m/{id}/p/search/search` | Searches the contents of the files below a directory ([41](features/41-project-search.md)). |
| `GET /api/m/{id}/p/git/{read}` | Git reads ([31](features/31-git.md)): `repo`, `status`, `log`, `show`, `blob`, `branches`, `tags`, `stashes`, `diffStat`, `watch`, `repos`. |
| `GET /api/m/{id}/p/git/raw` | A file's bytes in the index, HEAD or a revision. |
| `POST /api/m/{id}/p/git/summaries` | The status of several repositories. |
| `GET /api/m/{id}/p/git/reviewed` | The calling user's hunks marked reviewed in a repository's review queue ([31](features/31-git.md#review-queue)). |
| `POST /api/m/{id}/p/git/reviewed` | Marks hunks reviewed (`{repo, marks: [{path, contentHash, commit}]}`). |
| `DELETE /api/m/{id}/p/git/reviewed` | Takes the marks off hunks (`{repo, marks: [{path, contentHash}]}`). |
| `POST /api/m/{id}/p/git/{change}` | Git changes: `stage`, `unstage`, `applyPatch`, `discard`, `commit`, `checkout`, `branchCreate`, `branchDelete`, `branchRename`, `merge`, `rebase`, `abort`, `continue`, `cherryPick`, `revert`, `reset`, `tagCreate`, `tagDelete`, `stashPush`, `stashApply`, `stashPop`, `stashDrop`, `fetch`, `pull`, `push`. |
| `GET /api/p/browser/forwards` | Port forwards to the hub host ([32](features/32-browser-and-ports.md)). |
| `POST /api/m/{id}/p/browser/forwards`, `PUT /api/m/{id}/p/browser/forwards/{port}`, `DELETE /api/m/{id}/p/browser/forwards/{port}` | Makes, changes or stops the forward of a machine's port. |
| `GET /api/m/{id}/p/browser/listening`, `POST /api/m/{id}/p/browser/listening/{port}/stop` | The ports the user's programs listen on; ends the program on one. |
| `GET /api/m/{id}/p/monitor/metrics`, `GET /api/m/{id}/p/monitor/processes`, `POST /api/m/{id}/p/monitor/signal` | Live figures, the process table, a signal to a process ([34](features/34-system-monitor.md)). |
| `GET /api/p/usage`, `GET /api/p/usage/cost` | AI usage, and its cost at API prices ([29](features/29-ai-usage.md)). |
| `POST /api/p/usage/refresh`, `POST /api/m/{id}/p/usage/agy-read` | Polls the machines now; the second also reads Antigravity with `agy` once. |
| `GET /api/m/{id}/p/usage/deepseek-key`, `PUT /api/m/{id}/p/usage/deepseek-key` | Whether the machine has a DeepSeek key; sets or removes it. |
| `GET /api/m/{id}/p/usage/session` | One agent session's use at API prices. |
| `GET /api/m/{id}/p/agents/resolve` | Whether a session's transcript exists ([33](features/33-workspace-restore.md)). |
| `GET /api/m/{id}/p/agents/tail` | Pages of sessions' transcripts ([35](features/35-agent-native-view.md)). |
| `GET /api/m/{id}/p/agents/candidates`, `POST /api/m/{id}/p/agents/choose` | The sessions that may be a terminal's agent's; the user's choice. |
| `GET /api/m/{id}/p/history`, `GET /api/m/{id}/p/history/read`, `DELETE /api/m/{id}/p/history`, `POST /api/m/{id}/p/history/adopt` | Terminal output snapshots ([36](features/36-terminal-history.md)): list, read, remove, hand to the terminal that replaced theirs. |
| `GET /api/p/providers`, `POST /api/p/providers`, `PATCH /api/p/providers/{pid}`, `DELETE /api/p/providers/{pid}` | AI provider entries ([44](features/44-ai-providers.md)). |
| `PUT /api/p/providers/{pid}/key`, `DELETE /api/p/providers/{pid}/key` | An entry's API key. |
| `GET /api/p/providers/{pid}/models`, `POST /api/p/providers/{pid}/models`, `POST /api/p/providers/{pid}/test` | An entry's models; reads them again; a test call. |
| `GET /api/p/ai/status` | The AI assistant's readiness per task, its engines and local models ([43](features/43-ai-assistant.md)). |
| `POST /api/p/ai/run` | Runs a task: `commit`, `review`, `explain`, `translate`, `polish`, `complete`. |
| `POST /api/p/ai/complete/warm` | Loads the local completion model. |
| `GET /api/p/ai/speech/ws` | Dictation audio to local speech recognition (WebSocket). |
| `POST /api/p/ai/events` | What the client did with answers, as counts. |
| `GET /api/p/ai/dictation/habits`, `POST /api/p/ai/dictation/habits`, `DELETE /api/p/ai/dictation/habits` | The user's last dictations, which polishing learns from. |
| `DELETE /api/p/ai/dictation/habits/{id}` | Forgets one of them. |
| `GET /api/p/ai/stats`, `GET /api/p/ai/usage` | Completion and dictation statistics; long-term usage. |
| `GET /api/p/ai/cache`, `DELETE /api/p/ai/cache` | The review cache. |
| `GET /api/p/ai/models`, `POST /api/p/ai/models/{id}/install`, `DELETE /api/p/ai/models/{id}/install`, `DELETE /api/p/ai/models/{id}` | Local models: list, download, cancel, remove. |
| `POST /api/p/ai/runtime/install`, `DELETE /api/p/ai/runtime/install`, `DELETE /api/p/ai/runtime` | The hub's native AI runtime: download, cancel, remove. |
| `GET /api/p/whiteboard/boards`, `POST /api/p/whiteboard/boards` | Whiteboards ([51](features/51-whiteboard.md)): list, create. |
| `GET /api/p/whiteboard/boards/{boardId}`, `PUT /api/p/whiteboard/boards/{boardId}`, `DELETE /api/p/whiteboard/boards/{boardId}` | A whiteboard: read, save, remove. |
| `PUT /api/p/whiteboard/boards/{boardId}/title`, `PUT /api/p/whiteboard/boards/{boardId}/workspaces` | Renames it; the workspaces it belongs to. |

### Agent chats

The chat plugin ([37](features/37-agent-chats.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/chat/ws` | The chat WebSocket, one per page, for every machine's chats. |
| `GET /api/p/chat/hosts`, `GET /api/p/chat/states` | Every machine's chat host; its chats' states. |
| `GET /api/m/{id}/p/chat/agents`, `POST /api/m/{id}/p/chat/agents` | The agents the chat host can start; the `POST` starts the host. |
| `GET /api/m/{id}/p/chat/models`, `POST /api/m/{id}/p/chat/models` | An agent's models as cached; fetched again. |
| `GET /api/m/{id}/p/chat/chats` | The machine's chats. |
| `POST /api/m/{id}/p/chat/sessions` | An agent's sessions in a directory, those the caller hid marked. |
| `POST /api/m/{id}/p/chat/sessions/hide` | Hides one of them from the caller's list, or shows it again. |
| `POST /api/m/{id}/p/chat/new` | A new chat. |
| `POST /api/m/{id}/p/chat/fork`, `POST /api/m/{id}/p/chat/switch` | Forks a chat, also as a side chat (`/btw`); a chat of another agent seeded with one's conversation. |
| `GET /api/m/{id}/p/chat/export`, `GET /api/m/{id}/p/chat/events` | A chat's conversation as Markdown or JSON; a page of its stored events. |
| `POST /api/m/{id}/p/chat/close`, `POST /api/m/{id}/p/chat/archive`, `POST /api/m/{id}/p/chat/unarchive`, `DELETE /api/m/{id}/p/chat/chat` | Ends a chat's agent; archives the chat; takes it back; forgets it (the agent's own session stays). |
| `POST /api/m/{id}/p/chat/seen` | Marks a chat seen. |
| `POST /api/m/{id}/p/chat/handoff` | Ends the agent so its session continues in a terminal. |
| `POST /api/m/{id}/p/chat/collab` | Lets a chat collaborate in its workspace ([47](features/47-agent-collab.md)). |
| `POST /api/m/{id}/p/chat/trust`, `POST /api/m/{id}/p/chat/untrust`, `GET /api/m/{id}/p/chat/trusted`, `POST /api/m/{id}/p/chat/trusted` | Trusted folders. |
| `POST /api/m/{id}/p/chat/host/stop` | Stops the chat host. |

### Variable vault

The vault plugin ([30](features/30-variable-vault.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/vault` | The vault's state, never values. |
| `PUT /api/p/vault/vars/{name}`, `DELETE /api/p/vault/vars/{name}`, `POST /api/p/vault/vars/delete` | Sets, renames or removes variables. |
| `POST /api/p/vault/vars/{name}/reveal` | A variable's value, logged before it is sent. |
| `POST /api/p/vault/groups`, `PUT /api/p/vault/groups/{id}`, `DELETE /api/p/vault/groups/{id}`, `POST /api/p/vault/groups/assign` | Groups of variables. |
| `POST /api/p/vault/presets`, `PUT /api/p/vault/presets/{id}`, `DELETE /api/p/vault/presets/{id}` | Presets. |
| `PUT /api/p/vault/workspaces/{machine}/{workspace}` | The presets linked to a workspace. |
| `POST /api/p/vault/export`, `POST /api/p/vault/import/preview`, `POST /api/p/vault/import` | Encrypted export and import. |
| `POST /api/p/vault/session`, `DELETE /api/p/vault/session` | Opens or ends a session. |
| `POST /api/p/vault/passphrase`, `POST /api/p/vault/lock` | Sets or changes the passphrase; locks. |
| `POST /api/p/vault/proof`, `GET /api/p/vault/proof/{nonce}` | A nonce for a WebAuthn or desktop proof; what one is for (to the desktop app). |
| `POST /api/p/vault/authenticators`, `DELETE /api/p/vault/authenticators/{id}` | Authenticators. |
| `POST /api/p/vault/guard` | Whether every Allow needs a proof or the passphrase. |
| `POST /api/p/vault/exempt`, `DELETE /api/p/vault/exempt/{id}` | Apps exempt from approval. |
| `GET /api/p/vault/requests`, `POST /api/p/vault/requests/{id}` | MCP requests waiting for an answer; answers one. |
| `GET /api/p/vault/log` | The access log, never values. |

### Database viewer

The databases plugin ([50](features/50-database-viewer.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/databases/connections`, `POST /api/p/databases/connections`, `PATCH /api/p/databases/connections/{connId}`, `DELETE /api/p/databases/connections/{connId}` | Saved connections to PostgreSQL, MySQL and MongoDB servers. |
| `POST /api/p/databases/connections/{connId}/test`, `DELETE /api/p/databases/connections/{connId}/session` | Tests a connection; closes its session. |
| `GET /api/p/databases/connections/{connId}/schema` | Tables, views or collections and their columns. |
| `GET /api/p/databases/connections/{connId}/rows`, `POST /api/p/databases/connections/{connId}/rows`, `PATCH /api/p/databases/connections/{connId}/rows`, `POST /api/p/databases/connections/{connId}/rows/delete`, `POST /api/p/databases/connections/{connId}/rows/delete-many` | Rows: read, insert, update, delete one, delete several. |
| `GET /api/m/{id}/p/databases/sqlite/schema` | The tables of a SQLite file on a machine. |
| `GET /api/m/{id}/p/databases/sqlite/rows`, `POST /api/m/{id}/p/databases/sqlite/rows`, `PATCH /api/m/{id}/p/databases/sqlite/rows`, `POST /api/m/{id}/p/databases/sqlite/rows/delete`, `POST /api/m/{id}/p/databases/sqlite/rows/delete-many` | Its rows, as a connection's. |
| `DELETE /api/m/{id}/p/databases/sqlite/session` | Closes the file. |

### Agent collaboration

The collaboration plugin ([47](features/47-agent-collab.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/collab` | Workspaces, agent sessions, approvals, questions, configs and recent activity. |
| `POST /api/p/collab/mcp` | The collaboration MCP server (JSON-RPC) for an agent session bound to its caller. |
| `GET /api/p/collab/workspaces`, `PUT /api/p/collab/workspaces/{node}/{workspace}` | Each workspace's switches. |
| `POST /api/p/collab/workspaces/{node}/{workspace}/stop`, `DELETE /api/p/collab/workspaces/{node}/{workspace}` | Stops collaboration in a workspace; removes its setup. |
| `GET /api/p/collab/sessions`, `POST /api/p/collab/sessions`, `DELETE /api/p/collab/sessions/{sessionId}` | Agent sessions. |
| `PUT /api/p/collab/sessions/{sessionId}/wake`, `PUT /api/p/collab/sessions/{sessionId}/permissions` | Whether messages wake an agent; its permissions. |
| `POST /api/p/collab/sessions/{sessionId}/resume` | Takes back the user's stop of an agent: messages resume it again. |
| `POST /api/p/collab/openings/{id}/done` | A page put what an agent opened in a tab. |
| `GET /api/p/collab/approvals`, `POST /api/p/collab/approvals/{id}` | Approvals. |
| `GET /api/p/collab/questions`, `POST /api/p/collab/questions/{id}` | Agents' questions to the user. |
| `GET /api/p/collab/messages/{sessionId}`, `POST /api/p/collab/messages/{id}/withdraw` | An agent's messages; withdraws a queued one. |
| `GET /api/p/collab/config`, `POST /api/p/collab/config/save`, `POST /api/p/collab/config/file`, `POST /api/p/collab/config/folders`, `POST /api/p/collab/config/publish` | The managed config: its versions and folders; makes a version of the folders, a file, the folders; publishes a bundle given whole. |
| `POST /api/p/collab/config/activate`, `POST /api/p/collab/config/deactivate` | Activates a version on nodes; stops their config. |
| `DELETE /api/p/collab/config/releases/{version}` | Takes a version no machine runs or keeps off the list (administrators). |
| `GET /api/p/collab/browser/{viewId}/status`, `POST /api/p/collab/browser/{viewId}/takeover`, `POST /api/p/collab/browser/{viewId}/reauthorize` | A browser view agents control ([48](features/48-agent-browser-cdp.md)): its state; the user takes it over; gives it back. |
| `GET /api/p/collab/desktop` | A paired desktop app's browser control channel (WebSocket). |

### Managed dependencies

The pinned dependencies and their update channel ([SECURITY.md](../SECURITY.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/deps/status`, `GET /api/p/deps/doctor` | The channel, the verified manifest, overrides and effective pins; their health. |
| `POST /api/p/deps/check` | Fetches and verifies the channel's signed manifest. |
| `PUT /api/p/deps/override`, `DELETE /api/p/deps/override/{id}` | Pins a dependency by hand; removes the pin. |

## Environment variables

- `VELDR_CLOUD_URL`: `--cloud-url` when the flag is not given.
- `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`: the proxy of the hub's downloads and of AI usage's requests on machines; loopback never goes through it.
- `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `KIMI_CODE_HOME`, `OPENCODE_DB` (or `XDG_DATA_HOME`): the coding agents' directories when not their defaults.
- `KIMI_DISABLE_OAUTH_LOCK=1`: Kimi Code renews its credentials without its lock, so AI usage does not renew them.
- `DEEPSEEK_API_KEY`: DeepSeek's key for AI usage, after the key file the usage panel writes.
- `VELDR_AI_RUNTIME_DIR`: a directory with the hub's native AI workers, searched first (in the desktop app, by a development instance only).
- `VELDR_PTY_HOLDER_BIN`, `VELDR_QUIC_BIN`, `VELDR_RTC_BIN`: a `pty-holder`, QUIC or WebRTC helper instead of the build's.

The desktop app in development ([16](features/16-desktop-packaging.md)):

- `VELDR_DESKTOP_DEV`: a development instance, `1` for `dev` or a name (not `desktop`), with its own Electron profile; an unpackaged app is always one.
- `VELDR_DESKTOP_NO_OPEN`, `VELDR_DESKTOP_DIALOGS=leave`: for tests: Full Disk Access buttons print what they would open; the shell's questions are answered Leave.
- `VELDR_HUB_BIN`, `VELDR_DESKTOP_PAYLOAD`, `VELDR_UI_DIR`, `VELDR_AGENT_DIR`, `VELDR_SEED_DIR`: the hub executable, payload directory, built UI, machine builds and code-server seed a development instance uses.
- `--user-data-dir=<dir>`: another Electron profile and single-instance lock.

Build scripts and tests take their variables as their headers and [`.env.example`](../.env.example) say.

## Files and directories

`<data>` is a namespace's data directory, `~/.veldr[-<instance>]` (`%USERPROFILE%\.veldr[-<instance>]` for a hub on Windows), on the hub host and on machines. `<host>` names a host in a home several hosts share: its id, from a hash of its machine id, or its name where it has none ([40](features/40-shared-homes.md)); `<host id>` is that id. `<run>` is the namespace's runtime directory on a host: under `/run/user/<uid>` where the system has it, else `<data>/run-<host id>`, or a private directory under `/tmp` when the path would be too long for a Unix socket. What writes and removes each file is in [deployment](deployment.md#files).

On the hub host, in `<data>` of the hub's namespace (`--node-instance`):

- `settings.json`, `keybindings.json`: settings and key rules, editable by hand.
- `machines.json`: the SSH machines and their order.
- `known_hosts`: the host keys the hub's ssh trusts, apart from the user's ([02](features/02-multi-machine-transport.md)); `ssh_config` beside it on Windows, where there is no control directory.
- `vault.json`: the variable vault, its values encrypted ([30](features/30-variable-vault.md)).
- `ai-providers.json`, `ai-credentials.json`: AI provider entries, editable by hand, and their keys ([44](features/44-ai-providers.md)).
- `web-apps.json`: the desktop app's Web Apps and profiles.
- `databases.json`, `databases-credentials.json`, `databases.key`: the database viewer's connections and their sealed credentials.
- `hub-identity.json`, `hub-wss.json`, `hub-cloud.json`: the hub's id and key, the WSS endpoint's self-signed certificate, the Cloud's credentials ([46](features/46-remote-mode.md)).
- `deps-overrides.json`, `artifacts/`: dependencies pinned by hand, and the verified dependency cache.
- `collab-config/`: the managed config's Git repository ([47](features/47-agent-collab.md)).
- `hub-<host>.db`: the hub's SQLite database ([38](features/38-sqlite-state.md)); `hub-<host>.lock`, held while the namespace's hub runs on the host, so that a second one does not start.
- `audit.log`: the desktop app's built-in hub's audit log (`serve` writes `--audit-log`).

Elsewhere on the hub host: ssh control sockets and the hub's ssh configuration (`ssh_config`, written at each start, which every ssh of the hub reads with `-F`) in `/tmp/veldr-<uid>/s` (`s-<instance>` for another instance); machine release archives and the Agent SDK tarball for machines in `~/.veldr/cache/`; code-server downloads, local AI models and the downloaded AI runtime in `veldr/` of the user cache directory.

On machines:

- `~/.veldr/agent/<build>/`, `~/.veldr/code-server/`: machine builds and code-server releases, shared by the instances.
- `<data>/hosts/<host>/`: a host's own files: the terminal cores' executables, logs, VS Code's state.
- `<run>/`: sockets, locks and the display's files.
- `<data>/termcore-<host id>.db`, `<data>/machine-<host>.db`, `<data>/chat-<host>.db`: the node's terminal core's, the node's and the chat host's SQLite databases.
- `<data>/bin/`: `veldr` and `veldr-mcp` for the terminals.
- `<data>/uploads/`: pasted files.
