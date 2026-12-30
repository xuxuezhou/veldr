# Reference

Commands, flags, settings, keyboard shortcuts, endpoints, environment variables and files. `make check` fails when a flag or a route of the hub is missing here (`backend/scripts/reference.ts`); the tables of settings and commands are generated (`make tokens`), never edited by hand.

## Commands

The hub's executable is also the machine build of its platform ([42](features/42-typescript-backend.md)); a machine runs its own from `~/.veldr/agent/<build>/veldr`. The machine side's commands and `dial`, `pair`, `devices` and `cloud` run on Linux and macOS.

- `veldr [serve] [flags]`: the headless hub ([flags](#serve-flags)).
- `veldr desktop`: the desktop app's built-in hub, started by the app.
- `veldr dial [--instance NAME]`: connects stdin and stdout to the hub's `client.sock` as a hublink client and nothing more: the forced command of a restricted SSH key ([deployment](deployment.md#remote-mode-hublink)).
- `veldr pair [--instance NAME] [--pubkey KEY --name NAME [--device-class desktop|mobile]]`: pairs a device's key directly, as the owner of `client.sock`.
- `veldr cloud login [--url URL] [--instance NAME]` signs the running headless hub into the configured service or a [self-hosted Cloud](deployment.md#remote-mode-hublink). Approve the device code in a browser.
- `veldr cloud status [--json] [--instance NAME]` shows the account and publication state. `veldr cloud publish|unpublish|logout [--instance NAME]` changes publication or ends the registration.
- `veldr pair --cloud [--instance NAME]` opens a short directory pairing window. Compare both fingerprints on the hub and the client before approving.
- `veldr devices [--instance NAME] [list | revoke ID] [--json]`: lists paired devices or revokes one.
- `veldr fetch-assets [flags] DIR`: downloads code-server releases and extensions for an offline site ([deployment](deployment.md#air-gapped-networks)); `--help` lists its flags.
- `veldr plugin` builds and manages [plugin packages](#plugin-packages).
- `veldr update [--check] [--version vX.Y.Z] [--restart]`: replaces this executable with the latest release or the named newer one ([58](features/58-updates.md)). `--check` only tells whether there is one; `--restart` also restarts the user's systemd or launchd services that run it.
- `veldr version`: the version.
- `veldr node [--instance NAME] [--takeover]`: a machine's node ([39](features/39-nodes.md)), started by the hubs and ending after the last one leaves; `--takeover` replaces the running node.
- `veldr node dial [--instance NAME] [--client ID]`: what a hub runs over ssh: connects to the node, starting one if none answers.
- `veldr node migrate-terminal-core [--instance NAME]` imports a drained legacy service's layout and stops that service. Run locally with all hubs disconnected. See [deployment](deployment.md#switching-an-idle-legacy-terminal-service).
- `veldr node stop [--instance NAME] [--terminal-core]`: stops the instance's nodes; `--terminal-core` also stops its terminal core, ending its terminals.
- `veldr open [-g] PATH[:LINE[:COL]]...`, or `veldr PATH...`: in a terminal the product started, shows files in an editor and folders in the file explorer of the window that shows the terminal ([49](features/49-terminal-command.md)).
- `veldr mcp [--instance NAME] [--socket PATH]`: the variable vault's MCP server on stdio for coding agents ([30](features/30-variable-vault.md)).
- `veldr chat-host`, `veldr collab-mcp`, `veldr term-env`, `veldr ssh-askpass`: internal, started by the node, the chat host, the terminal core and ssh.
- `veldr-gui gui-wm`, `gui-probe`, `gui-keep`, `gui-wl`: the GUI helper of program windows on Linux machines, started by the node ([14](features/14-gui-windows.md)).

The terminals the product starts find `~/.veldr[-<instance>]/bin` first in `PATH`, with `veldr` and `veldr-mcp`; add that directory to `PATH` to have them in other shells.

## Plugin packages

Use the executable or `bun scripts/dev.ts plugin` from a checkout. See the [standalone example](../CONTRIBUTING.md#standalone-packages) and [deployment instructions](deployment.md#installing-plugins).

| Command | Effect |
| --- | --- |
| `bun scripts/dev.ts plugin sdk DIR [--id ID]` | Export a portable TypeScript workspace for one bundled ZIP project or all of them. Run from the checkout. |
| `veldr plugin init DIR [--id ID]` | Create a standalone TypeScript project in an empty directory. The directory name supplies the ID unless overridden. |
| `veldr plugin keygen FILE.pem` | Create an Ed25519 private key in a new file and print the SHA-256 fingerprint of its public key. |
| `veldr plugin pack DIR [--key FILE.pem] [--out FILE.zip]` | Compile and bundle each entry point. Supply a private key to sign the package. The default output is `ID-VERSION.zip` in the working directory. |
| `veldr plugin export ID [--out FILE.zip]` | Copy a bundled ZIP from this build, even if it was replaced or uninstalled. |
| `veldr plugin inspect FILE.zip` | Validate the archive and any signature. Print its manifest, ZIP SHA-256, signer fingerprint (`null` for an unsigned package), this host’s plugin API version and whether it satisfies `engines.host`. |
| `veldr plugin sources [--instance NAME]` | Rescan the built-in and additional directories. List the source IDs, ZIPs, versions, signatures and rejected files. |
| `veldr plugin source add DIR [--instance NAME]` | Add the directory to this host’s sources. Resolves the path on the CLI host. |
| `veldr plugin source remove DIR [--instance NAME]` | Forget a directory. A source ID also works if the folder is offline. The built-in source stays registered. |
| `veldr plugin install PACKAGE [--source SOURCE] [--approve SHA256] [--allow-unsigned SHA256] [--instance NAME]` | Install a trusted package on the hub and synchronize enabled machine entries. Existing and linked IDs are reserved. |
| `veldr plugin update PACKAGE [--source SOURCE] [--approve SHA256] [--allow-unsigned SHA256] [--instance NAME]` | Replace a package under its existing ID. The version must increase in SemVer precedence. |
| `veldr plugin uninstall ID [--instance NAME]` | Remove the package and withdraw its contributions. |
| `veldr plugin list [--instance NAME]` | Read installed distributions, runtime state and pending changes. |
| `veldr plugin restart [--instance NAME]` | Apply the running hub’s complete pending selection using its [restart transaction](#hub-plugins). |

`PACKAGE` accepts a ZIP path, `ID` or `ID@VERSION`. Use `--source builtin`, a directory path or a source ID to select the requested release from a specific source. Dependencies are resolved across the configured sources. Installed versions stay fixed. Review the list of additional packages and repeat with the printed `--approve SHA256`. The approval binds the root ZIP and the chosen sources and digests of all additions.

For an unsigned install or update, pass the reviewed ZIP’s lowercase SHA-256 as `--allow-unsigned`. If additional packages are included, pass the approval hash from the plan instead. A bad signature is always an error. A signed installation or pending update requires the same signing key for later updates. Set `PLUGIN_SIGNING_KEY` to a private key path when running `make build` to sign the bundled ZIPs.

The root `manifest.json` uses the [plugin manifest schema](../backend/shared/plugins/package.ts). Provide a lowercase alphanumeric `id` beginning with a letter, a SemVer `version`, an `engines.host` SemVer range and a map of relative source paths in `entrypoints`. The `1.0.0` plugin API is independent of the hub wire version. The packer writes ZIP format 1 with the manifest, one `dist/<side>.mjs` per entry and its SHA-256 under `integrity`. A signed archive includes the base64 DER SubjectPublicKeyInfo in `signingKey`. The `signature.ed25519` entry contains the 64 raw signature bytes over the ASCII string `plugin-zip-v1`, one zero byte and the exact `manifest.json` bytes. The signer fingerprint is the lowercase SHA-256 of the DER bytes. The ZIP limit is 16 MiB, expanded total 24 MiB, module 8 MiB and manifest 64 KiB.

The optional `dependencies` map specifies required plugin IDs and SemVer ranges, for example `{"files":"*","pdf":"^1.0.0"}`. Linked services accept `"*"`. `hub.requires` declares an unversioned service requirement. Use one declaration per provider. `uiRequires` orders UI contributions without requesting installation. The repository build reads `defaultInstall: true` from the project manifest only.

| Entry | Exports and execution |
| --- | --- |
| `hub` | `activate(ctx)` in the workspace Extension Host. Set `hub.host` to `"extension"`. Declare HTTP routes relative to `/api/p/<id>`, or `/api/m/:id/p/<id>` for `machine: true`. Register matching handlers on `ctx.http.api` or `ctx.http.machine`. |
| `ui` | `activate(ctx)` in the workbench. Register the declared commands and use `ctx.call` for local extension actions and `ctx.request` for workspace routes. |
| `extension` | An `actions` object in the local utility process or web worker. Without a UI entry, command IDs directly name actions. |
| `machine` | An `actions` object on the target machine. Declare the action names in `contributes.actions`. A workspace machine route can invoke them with `ctx.callMachine`. |

Declare `routes`, `settings`, `wsEvents`, `capabilities`, `commands` and `actions` under `contributes`. Prefix setting keys, event names, capabilities and command IDs with the plugin ID and a dot. Use distinct route parameter names. Machine routes already bind `:id`. Settings take a Boolean, number or string as the initial value. Titles use `en` and optional `zh-CN` text. The generated `api.d.ts` describes the [host APIs](../packages/services/src/plugin.ts).

A workspace activation has `ctx.state` for JSON values in its own SQLite database, `ctx.storagePath` for retained files and `ctx.cachePath` for disposable files. A machine action gets a separate `ctx.cachePath` for its hub and release. Local actions running in the desktop UtilityProcess have `ctx.storage` with the same state and directory APIs in the window’s private partition. Browser workers have no filesystem.

Packages using `api: "workbench"` use the same ZIP and lifecycle. Their workspace and machine entries export `createPlugin`. A UI module exports `plugin` at startup, `manifest` and `loadPlugin` for lazy activation, `loadPanel` for a simple panel or `install` for a resident contribution. For a simple panel, set `panel` to a Lucide export name. The packer adds the required `panelIcon` export to the compiled UI module. A local Extension Host module can export `connect` for a typed MessagePort protocol. Use `order` for the initial display order. List other installed plugins under `uiRequires` to place their views first. List host-provided lazy library imports in `libraries`. Resolve them through `@host/libraries`. The compiler checks the public workbench exports and available libraries before installation. See [developing a shipped plugin](../CONTRIBUTING.md#developing-a-shipped-plugin).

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
- `--offline` takes artifacts from `--seed-dir` or the cache. Machine builds use `--agent-dir`, the verified cache or the hub’s own matching executable. This disables release downloads on both hosts, including forwarded manifest lookups. It also disables online metadata checks, subscription polling and public service status requests. Cost reports can still use machine logs.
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
| `appearance.contrast` | `system`, `standard`, `high` | `"system"` | – | – | `ui` |
| `appearance.colorTheme` | `blue`, `vscode`, `teal`, `violet`, `rose`, `amber`, `graphite` | `"blue"` | – | – | `ui` |
| `appearance.language` | `auto`, `en`, `zh-CN` | `"auto"` | – | – | `ui` |
| `appearance.uiFontSize` | integer, 11–20 | `13` | – | – | `ui` |
| `appearance.uiFontFamily` | string | `""` | – | – | `ui` |
| `appearance.uiCjkFontFamily` | string | `""` | – | – | `ui` |
| `appearance.density` | `compact`, `comfortable` | `"compact"` | – | – | `ui` |
| `window.zoom` | integer, 50–300 | `100` | – | – | `ui` |
| `window.material` | `opaque`, `glass` | `"opaque"` | – | – | `ui` |
| `window.opacity` | integer, 30–100 | `80` | – | – | `ui` |
| `appearance.motion` | `system`, `full`, `reduced` | `"system"` | – | – | `ui` |
| `appearance.wheelSteps` | `true`, `false` | `true` | – | – | `ui` |
| `layout.undoClose` | integer, 3–120 | `5` | – | – | `ui` |
| `layout.confirmBulkClose` | `true`, `false` | `true` | – | – | `ui` |
| `layout.wrapTabs` | `true`, `false` | `false` | – | – | `ui` |
| `layout.swipeTools` | `auto`, `standard`, `reversed` | `"auto"` | – | – | `ui` |
| `layout.swipeTabs` | `auto`, `standard`, `reversed` | `"auto"` | – | – | `ui` |
| `notifications.sound` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.system` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.badge` | `true`, `false` | `true` | – | – | `ui` |
| `notifications.mutedAgents` | list of strings | `["droid"]` | – | – | `ui` |
| `notifications.mobileWhenDesktop` | `suppress_active`, `suppress_open`, `always` | `"suppress_active"` | – | – | `ui` |
| `notifications.updates` | `true`, `false` | `true` | – | – | `ui` |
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
| `purpose.chat.pi` | string | `"pi/"` | – | – | `backend` |
| `purpose.ai.commit` | string | `""` | – | – | `backend` |
| `purpose.ai.commit.fallback` | string | `""` | – | – | `backend` |
| `purpose.ai.review` | string | `""` | – | – | `backend` |
| `purpose.ai.review.fallback` | string | `""` | – | – | `backend` |
| `purpose.ai.explain` | string | `""` | – | – | `backend` |
| `purpose.ai.explain.fallback` | string | `""` | – | – | `backend` |
| `purpose.ai.translate` | string | `""` | – | – | `backend` |
| `purpose.ai.translate.fallback` | string | `""` | – | – | `backend` |
| `purpose.ai.polish` | string | `""` | – | – | `backend` |
| `purpose.ai.polish.fallback` | string | `""` | – | – | `backend` |
| `purpose.ai.complete` | string | `""` | – | – | `backend` |
| `purpose.ai.complete.fallback` | string | `""` | – | – | `backend` |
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
| `chat.permissionMode` | `default`, `acceptEdits`, `plan`, `auto`, `full` | `"default"` | – | per machine | `backend` |
| `chat.contextWindowTokens` | integer, 0–10000000 | `0` | – | per machine | `backend` |
| `chat.autoCompactRatio` | number, 0–0.95 | `0` | – | per machine | `backend` |
| `chat.globalInstructions` | string, several lines | `""` | – | per machine | `backend` |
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
| `chat.permissionMode.agy` | `inherit`, `default`, `acceptEdits`, `plan`, `auto`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.kimi` | `inherit`, `default`, `plan`, `auto`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.grok` | `inherit`, `default`, `acceptEdits`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.permissionMode.pi` | `inherit`, `full` | `"inherit"` | – | per machine | `backend` |
| `chat.newTabMenu.claude` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.codex` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.agy` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.kimi` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.grok` | `true`, `false` | `true` | – | – | `ui` |
| `chat.newTabMenu.pi` | `true`, `false` | `true` | – | – | `ui` |
| `chat.lastModel.claude` | string | `""` | – | – | `backend` |
| `chat.lastModel.codex` | string | `""` | – | – | `backend` |
| `chat.lastModel.agy` | string | `""` | – | – | `backend` |
| `chat.lastModel.kimi` | string | `""` | – | – | `backend` |
| `chat.lastModel.grok` | string | `""` | – | – | `backend` |
| `chat.lastModel.pi` | string | `""` | – | – | `backend` |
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
| `usage.providers.pi` | `true`, `false` | `true` | – | – | `backend` |
| `pricing.prices` | list of strings | `[]` | – | – | `backend` |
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
| `plugins.pricing.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.usage.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.vault.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.agents.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.chat.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.history.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.ai.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.whiteboard.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.databases.enabled` | `true`, `false` | `false` | – | – | `backend` |
| `plugins.collab.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.latex.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `plugins.statistics.enabled` | `true`, `false` | `true` | – | – | `backend` |
| `files.showHidden` | `true`, `false` | `false` | – | – | `ui` |
| `files.exclude` | list of strings | `[".git",".svn",".hg","CVS",".DS_Store","Thumbs.db"]` | – | – | `ui` |
| `files.sortOrder` | `default`, `mixed`, `filesFirst`, `type`, `modified` | `"default"` | – | – | `ui` |
| `files.followFocus` | `true`, `false` | `true` | – | – | `ui` |
| `files.confirmTrash` | `true`, `false` | `false` | – | – | `ui` |
| `files.openLinks` | `editor`, `vscode` | `"editor"` | – | – | `ui` |
| `files.wordWrap` | `true`, `false` | `false` | – | – | `ui` |
| `files.markdownPreview` | `true`, `false` | `true` | – | – | `ui` |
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
| `vault.autoLock` | integer, 0–1440 | `60` | – | – | `backend` |
| `vault.passphraseDays` | integer, 1–90 | `14` | – | – | `backend` |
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
| `machines.terminalCore` | `auto`, `internal` | `"auto"` | – | per machine | `backend` |

<!-- end of make tokens: settings -->

## Keyboard shortcuts

Keys are changed in **Settings → Keyboard Shortcuts** or in `keybindings.json` beside `settings.json` ([04](features/04-layout-and-keyboard.md)), a list of rules `{"key", "command", "when"}`; `"command": "-<id>"` removes a key.

- A key is strokes separated by spaces (a chord, `ctrl+k c`), each modifiers (`cmd`, `ctrl`, `alt`, `shift`) and a key joined by `+`. The first stroke holds `cmd`, `ctrl` or `alt`, or is a function key.
- For `ai.pushToTalk`, hold a modifier (`alt`, `cmd`) or bind a double tap (`alt alt`).
- F6 binds nothing: in any combination it moves between the window's regions, terminals included ([04](features/04-layout-and-keyboard.md#keybindings)).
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
| `app.undo` | `editor` | `cmd+z` | `ctrl+z` | `ctrl+z` |
| `app.undoHistory` | `terminal` | – | – | – |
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
| `view.toggleDock` | `terminal` | `cmd+j` | `ctrl+shift+j` | `ctrl+shift+j` |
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
| `view.panel.latex` | `terminal` | – | – | – |
| `view.panel.statistics` | `terminal` | – | – | – |
| `view.panel.whiteboard` | `terminal` | – | – | – |
| `transfers.show` | `terminal` | – | – | – |
| `view.panel.basket` | `terminal` | – | – | – |
| `view.panel.output` | `terminal` | – | – | – |
| `browser.forwards` | `terminal` | – | – | – |
| `find.open` | `terminal` | `cmd+f` | `ctrl+shift+f` | `ctrl+shift+f` |
| `find.next` | `terminal` | `cmd+g` | – | – |
| `find.previous` | `terminal` | `cmd+shift+g` | – | – |
| `code.open` | `terminal` | – | – | – |
| `code.diff` | `terminal` | – | – | – |
| `code.gitGraph` | `terminal` | – | – | – |
| `code.reload` | `terminal` | – | – | – |
| `code.stop` | `terminal` | – | – | – |
| `git.graph` | `terminal` | – | – | – |
| `git.reviewQueue` | `terminal` | – | – | – |
| `git.stage` | `terminal` | – | – | – |
| `git.unstage` | `terminal` | – | – | – |
| `git.branch.create` | `terminal` | – | – | – |
| `git.branch.createNoCheckout` | `terminal` | – | – | – |
| `git.branch.rename` | `terminal` | – | – | – |
| `git.tag.create` | `terminal` | – | – | – |
| `git.stash.push` | `terminal` | – | – | – |
| `git.stash.pushTracked` | `terminal` | – | – | – |
| `agent.handTo` | `terminal` | – | – | – |
| `basket.add` | `terminal` | – | – | – |
| `basket.handTo` | `terminal` | – | – | – |
| `basket.clear` | `terminal` | – | – | – |

<!-- end of make tokens: commands -->

## Local layout inspection

Start a **new desktop process** with piped stdin and stdout. Choose exactly one of `--layout-stdio` or `--layout-mcp`. Keep stdin open. A launcher cannot attach to a running desktop or choose a workspace. Headless hubs have no window to inspect.

The main window works with either the built-in hub or a paired hub. Switch to the intended hub and workspace before confirming.

Open the workspace and choose **Review request** once the layout synchronizes. Verify the machine, workspace and any paired hub ID. Choose **Allow** only if you trust the launcher. **View shared data** shows a current snapshot and the last layout, activity and timing results prepared for the launcher. Opening it can move focus. **Stop sharing** or closing the launch pipes (once the launcher and any process it handed them to are gone) ends the grant. Sharing again requires a new launch.

### Calling the desktop

Send one UTF-8 JSON object per line and wait for its reply. Start with `{"op":"window.list"}`. Copy the sole target in `windows` into each subsequent request, for example `{"op":"layout.read","window":"<returned UUID>","revision":1}` with the actual revision.

For MCP, initialize first. Call `list_windows` with empty arguments and pass the returned target to subsequent tools. Results use the first text item except for screenshots, which use image content. The [TypeScript client](../scripts/layout-client.ts) takes the child process’s stdout and stdin and correlates `{id, request}` with `{id, result}`. Plain stdio requests receive plain results.

| stdio operation | MCP tool | SDK method | Notes |
| --- | --- | --- | --- |
| `window.list` | `list_windows` | `list()` | Returns the active window target |
| `window.capabilities` | `window_capabilities` | `capabilities(target)` | Reports currently executable operations |
| `layout.read` | `read_layout` | `read(target)` | Reads workspace layout and pane/panel bounds |
| `panes.activity` | `read_pane_activity` | `readPaneActivity(target)` | Reads visible terminal, agent and editor activity |
| `plugins.list` | `list_plugins` | `listPlugins(target)` | Lists visible UI plugins and switch states |
| `performance.sample` | `sample_frame_timing` | `sample(target)` | Samples 12 frame intervals |
| `window.capture` | `capture_window` | `capture(target)` | Captures a masked PNG screenshot |
| `sidebar.show` | `show_sidebar` | `showSidebar(target)` | Shows the workspace sidebar |
| `plugins.apply` | `apply_plugin_switch` | `applyPluginSwitch(target, plugin)` | Applies `{ id, enabled, scope? }` plugin switch |

Check `capabilities` before calling. Missing or false means unavailable. On `stale_target`, list again. Focus, resizing and plugin changes can invalidate the target even if the saved layout is unchanged. `forbidden` means the user has not confirmed sharing yet or the operation is unavailable in the current window state. `invalid_request` rejects unknown operations and extra fields. Stop on `unavailable` or pipe closure. The SDK exposes `closeReason()` after disconnection. A malformed frame ends the reader. Each request line is limited to 4 KiB.

### Reading results

Layout indices start at zero. Bounds use CSS pixels. The selected pane and keyboard focus can differ. A selected panel can be covered or pinned outside the workspace. Use `locatePanel(reply, { id: 'files' })` or `locatePanel(reply, { command: 'view.panel.files' })` for a panel and `locateView(reply, { plugin: 'files', kind: 'panel', panel: 'files' })` for a pane. Use bounds only for a unique `found` result.

Match activity by pane index within the same revision. A missing row means status is unknown. Repeated reads can observe terminal and agent status and unsaved changes in mounted text editors. Previews without a text model have no editor row. Plugin listing includes disabled plugins. An enabled plugin may still be suspended or unloaded.

Frame timing covers 12 consecutive intervals. `elapsedMs` and `longestMs` are rounded. `over32Ms` counts intervals strictly over 32 ms before rounding. These measure renderer scheduling and cannot establish when a frame reached the display.

### Actions and screenshots

Keep the main window focused for `sidebar.show` and `plugins.apply`, and avoid retrying automatically after a missing reply because a change can persist even if the reply is lost.

- **Sidebar** saves the same visibility preference as opening it manually. Close any modal first.
- **Plugin switch** takes `plugin: { id, enabled }` for an application switch or `{ id, scope: 'machine', enabled }` (`true`, `false`, or `null` to inherit) for the current machine. Changes requiring interactive confirmation, including turning off VS Code, must be made in Settings. The launcher cannot confirm a plugin restart.
- **Screenshot** shares the whole focused window. The layout preview omits pixels. Detected environment assignments, password controls and likely keys are masked. Images, custom renderers and changing content can still reveal sensitive information. JSON returns base64 PNG data in `image.data` with a 5 MiB limit on the PNG.

## Isolated development inspection

`bun scripts/dev.ts inspect [--mcp]` launches one [test desktop](../CONTRIBUTING.md#inspecting-a-synthetic-window) for a read-only layout query with viewport dimensions and visible pane bounds. The optional MCP transport uses standard input and output. The offline inventory lists the test tools and their limits under `fixtureInspection`. The desktop fixture is built separately and has no connection to the user's running windows.

Use `bun scripts/dev.ts inspect --capture` for one screenshot of a fresh local Electron test window. The JSON reply adds `png` (base64) and `maskedTerminal`. Paths and hostnames remain visible. Password inputs are masked, and a suspected environment assignment or credential in visible terminal text masks the terminal. This is a local debugging aid with pattern-based detection. Check images before sharing them. The desktop MCP tools do not accept this option.

### Synthetic command inspection

Run `bun scripts/dev.ts inspect --playground` for an isolated sample in Chromium. Select the sample at launch with `--scene command|wide|multiline|failed` and `--case desktop|narrow|zoom125|zoom150`. The defaults are `command` and `desktop`. Without additional permissions the caller can only list the sample and read its state.

* Add `--interact` to exercise the command toggle. In single-call mode choose `--action focus|expand|collapse` (default `expand`). The action targets a synthetic command that cannot execute.
* Add `--capture` to return a base64 PNG of the sample viewport. Combining it with an action captures the resulting state. The client receives the bytes and decides whether to save them.
* Add `--mcp` for JSON-RPC on stdin and stdout. Use `list_playground_windows` and pass the returned window and revision to `read_playground`. Interaction enables `focus_playground_command`, `expand_playground_command` and `collapse_playground_command`. Capture enables `capture_playground`, returning an MCP image after the state summary. Use the latest returned target after every action. On `stale_target`, list again and review the state before deciding to act.
* Each session lasts up to a minute and accepts up to 128 calls. Only one operation can run at a time. A capture is limited to 2 MiB and each session allows ten capture attempts. Close the input stream to end a session. These flags do not enable input or screenshots in a desktop session.

## Changed tests

`bun scripts/dev.ts test --evidence PATH` saves a new private JSON file with per-suite selection and execution evidence. Combine it with `--list` for a plan only. The `plugins` section links changed files to package manifests, integration fixtures and desktop scenarios. The `checks` section records separate verification steps as `not-run`, including when no unit tests were selected. The equivalent Make entry is `make test-changed CHANGED_ARGS="--evidence PATH"`.

## Developer inventory

`make test TEST_ARGS='--plugin git'` selects the server and renderer tests owned by one plugin. An empty selection fails without running unrelated suites. Use `--extended` to include extended cases.

`bun scripts/dev.ts dataset --list --json` reports all declared external data sources, owners, version information and offline samples. Private provider model lists report a null baseline and version. The inventory reads repository declarations only. Use `dataset <id> --list` to see the replay command or omit `--list` to run it.

`bun scripts/dev.ts inventory --plugin <id>` reports the package, commands, routes and related integration checks. `contributions.extension` identifies device-local extension code. A `contributions.hub.host` value of `"extension"` selects the workspace Extension Host. `mountedBy` identifies the plugin that declares a route. `enabledBy` identifies its switch, if any.

`bun scripts/dev.ts inventory --operation <name>` accepts a layout operation, MCP tool or SDK method, for example `sidebar.show`, `show_sidebar` or `showSidebar`. The offline report includes its target, consent requirements, effect, audit event names and cancellation and retry behavior. It cannot determine the permissions of a running window.

`bun scripts/dev.ts inventory --command <id>` looks up a bindable command in the generated inventory. It reports the owning package or core, declaration, default keys and renderer source location. The lookup does not run the command or grant access to it. Regenerate after changing a manifest with `make tokens`.

Preview a trusted repository contribution with `bun scripts/dev.ts plugin new panel ID` or `bun scripts/dev.ts plugin new command ID`. Add `--write` to create the listed sources in unused package directories. Run `make tokens` separately to regenerate the build inputs.

`bun scripts/dev.ts plugin verify` prints the plan for the [built-in template checks](../CONTRIBUTING.md#creating-a-plugin). Add `--run` to execute both orders in temporary directories and compare their generated files and staged renderer. Use `bun scripts/dev.ts plugin verify --packages --run` for independent LaTeX and Statistics builds and both Git merge orders. The JSON report goes to standard output and build logs go to standard error.

Use `bun scripts/dev.ts guide --index --json` to compare the source files in the state inventory with the local Codegraph database. Files outside that inventory and the completeness of graph edges remain unchecked.

Run `bun scripts/dev.ts inventory` offline. To inspect a single declaration use `--route 'POST /api/m/:id/p/latex/compile'` or `--state media`. Add `--symbol updateSession` to `--state mobile-sessions` to find calls and references in the owner's TypeScript projects. With both options, `--all-projects` extends the search to TypeScript projects in every package scanned by the inventory. For a backend owner, including a plugin Hub or machine module, use `--state price-snapshots --store` to locate calls to the shared SQLite wrapper in the owner and its immediate backend importers. Run this separately from a symbol query. The route selector matches a declared pattern exactly. The route entry names its owning plugin and default audit events. See the [contributor guide](../CONTRIBUTING.md).

Run `bun scripts/dev.ts inventory --readers` to resolve shared reader calls in the renderer and plugin UIs. The command reports the owning state declarations at each call site and exits with a failure for a direct production call in a file without a declaration. Review indirect uses and unresolved references separately.

## Diagnostic replay

Review the report in Output. Save the compressed copy or the plain JSON to a private file. It can contain messages if you included them.

Run `bun scripts/dev.ts replay REPORT.json.gz` to see which scenarios have enough evidence. Use `--expected-build ID` to compare the reported Hub build with an independent record. Add `--run` to reproduce supported failures with synthetic inputs. The runner selects predefined commands, never commands from the report. Recorded tool-row overflow opens the shared sample in isolated Chromium. Insufficient evidence stays untested. A skipped, partial or ambiguous result cannot count as a successful replay.

## HTTP and WebSocket endpoints

[Paired devices](features/08-web-access-and-security.md) and built-in desktop windows have full access to the hub. `{id}` is the machine ID.

### Hub

Read each owner’s settings when its connection opens. For every settings PUT or DELETE, send the `defsRev` from that owner’s snapshot in `X-Settings-Defs-Rev`. Follow `settings` on `/ws` and `ui.settings` on `/api/ui/ws` independently. A missing or stale revision returns 409 `conflict`. Read that owner’s snapshot again and review the edit. A key sent to the wrong owner returns 400 `owner`.

| Endpoint | Purpose |
| --- | --- |
| `/` | The guard every request passes: Host, Origin and the caller's authentication ([SECURITY.md](../SECURITY.md)). |
| `GET /ws` | The hub's event channel (WebSocket). |
| `GET /api/ui/ws` | The UI event channel for local settings, shortcuts and capabilities (WebSocket). |
| `GET /api/v1/term` | [Terminal WebSocket](features/22-terminal-protocol.md) for calls, subscriptions, checkpoint recovery and ordered output. |
| `GET /api/config`, `GET /api/backend/config`, `GET /api/ui/config` | Application and hub versions, session identity and connection features. |
| `GET /api/ui/capabilities` | Read-only availability of local services such as dictation. Follow `ui.capabilities` on `/api/ui/ws`. |
| `PUT /api/backend/settings/unknown` | Remove the unknown entries shown in the Hub settings. Send `entries` with the distinct `token` strings of all unknown problems. Refresh and review again after a conflict. Success includes the backend settings snapshot and `applied.removed`. |
| `PUT /api/backend/settings/global` and `PUT /api/ui/settings/global` | Compare the key’s global `source` and `expected` value with its owner before setting `value`. Null restores the default. A setting with machine scope also requires `overrides`, the full map of machine IDs to explicit values, even when empty. A conflict returns 409. Success includes the owner’s snapshot and `applied` with the key and scope `global`. Never retry against an unconditional endpoint. |
| `PUT /api/backend/settings/machine` | Conditional machine setting change. Send `key`, `machine`, `expected` and `value`. Null means no stored override. For an edit based on an inherited value, send that value as `inherited` with `expected: null`. When removing an override, `inherited` can also guard the fallback that will take effect. Optional `destination` with `kind` and `target` checks that the machine still points to the same host. A copy includes `from` and requires its current override to equal `value`. For a removed machine, include `orphan: true`. A conflict returns 409. Success includes `applied` with the key and machine and a backend settings snapshot. |
| `GET /api/backend/settings`, `PUT /api/backend/settings`, `DELETE /api/backend/settings` | Backend definitions and values, including per-machine overrides. To clear an existing override for a removed machine use `DELETE` with `key`, `machine` and `orphan=1`. |
| `GET /api/ui/settings`, `PUT /api/ui/settings`, `DELETE /api/ui/settings` | Read, set or reset local UI settings. |
| `GET /api/ui/keybindings`, `PUT /api/ui/keybindings` | GET includes the ordered user rules and their revision. PUT replaces the array. PUT requires `?expectedRevision=…` and returns HTTP 409 for a missing or stale revision. |
| `GET /api/perf` | The hub process's CPU and memory use. |
| `GET /api/diagnostics`, `DELETE /api/diagnostics` | Read redacted diagnostics or clear the hub log buffer. |
| `GET /api/m/{id}/diagnostics` | Read redacted diagnostics for this machine. |
| `GET /api/m/{id}/diagnostics/logs` | Read up to 64 KiB from the end of a supported log file on the machine. |

### Hub plugins

| Endpoint | Purpose |
| --- | --- |
| `GET /api/ui/extensions/{id}/{digest}/{side}` | Read the locally approved `ui` or `extension` JavaScript module over desktop stdio. A different digest or remote caller receives 404. |
| `GET /api/plugins/packages` | Read installed and pending releases, verification and process information, and each Node’s last acknowledged selection on the current connection. `canChange` indicates whether this connection can change the catalog. |
| `POST /api/plugins/packages/sources` | List or change the workspace hub’s sources or resolve a package plan. Requires permission to change that hub. |
| `POST /api/plugins/packages` | Apply a reviewed install, update or uninstall on the selected hub. A published desktop accepts changes only through its own desktop connection. |
| `GET /api/ui/plugin-packages` | Read the built-in hub’s local inventory over desktop stdio. |
| `POST /api/ui/plugin-packages/inspect` | Validate ZIP bytes locally and return a [preview](../packages/hub-contract/src/plugins.ts) with version, entry points, signer and digest. |
| `POST /api/ui/plugin-packages/sources` | Manage local sources or plan installation on this device over desktop stdio. |
| `POST /api/ui/plugin-packages` | Apply a reviewed change on this device over desktop stdio. |
| `GET /api/plugins` | Read plugin state on the selected hub. Follow `plugins` messages on `/ws` and read again on reconnect. Accept only newer revisions for the same hub and boot. |
| `POST /api/plugins/restart` | Send the confirmed `hubId`, `bootId`, `catalogRevision`, `generation` and `applied`, a map of every reload plugin ID to its confirmed `desired` value. HTTP 202 returns the `restart` ID. Identical requests join the same operation while it is in progress. |

Send the current inventory’s `hubId`, `bootId` and `catalogRevision` together with a `request` to the corresponding sources endpoint. Use `action` of `sources` to rescan, `addSource` with an absolute `directory`, or `removeSource` with a `source` ID. For `plan` include a `spec` with the proposed `id`, `version`, `digest` and `dependencies`. Review the returned additional releases and any disabled dependencies. A plan sends no code and grants no approval.

For a package change, send the [`PackageChange`](../packages/hub-contract/src/plugins.ts) JSON as `X-Plugin-Review`. Bind the action and ID to the inventory’s hub, boot, catalog revision, previous ZIP digest and pending selection. Use `null` for absent selections and `"remove"` for a pending removal. Specify the reviewed SHA-256 in `digest`. Supply a ZIP as the raw body or set `source` to a source ID and leave the body empty. Include the plan’s `approval` when dependencies will also be installed. For any unsigned ZIP repeat this approval, or the single digest, in `unsigned` only after the second confirmation. An uninstall sends no body and a null digest. On a conflict or lost reply, read the inventory again before acting.

The installation inventory’s `requiredBy` lists consumers that prevent uninstall. The runtime document’s `requiredBy` lists consumers that prevent switching a plugin off. An installed package includes its effective `version` and ZIP `digest`. `catalogRevision` changes with membership and pending updates. A row marked `pending: "remove"` or `pending: "replace"` describes the still-installed version until restart. A removed plugin disappears from the document. `capabilities` reports the live catalog. Each hublink handshake negotiates capabilities for that connection.

Use `state.kind` to determine availability. The switch records `desired`, and `applied` records the selection for the current generation. A plugin can fail to start even when both are true. A failed state reports `activate_failed`, `activate_timeout` or `commit_invalid`. A blocked state identifies a required plugin or specifies `hubRestart`.

Disabled routes return 404 `plugin_disabled`. Failed plugins return 503 `plugin_failed`. Blocked, starting and retiring plugins return 503 `plugin_unavailable`, with `Retry-After` while starting or retiring.

Follow `restart.phase` through `finished` and check each result. A 409 includes the current document. Review the selection again on `plugins_changed`. Wait for the current operation on `restart_pending`. If the reply is lost, read the document before retrying. When `hubRestartRequired` is true, recovery requires a [hub process restart](deployment.md#processes-and-connections).

### Access

[Device pairing and remote publishing](features/46-remote-mode.md)

| Endpoint | Purpose |
| --- | --- |
| `GET /api/access` | Pending requests and pairing limits. |
| `POST /api/access/pair-requests/{rid}/approve`, `DELETE /api/access/pair-requests/{rid}` | Approve or reject pairing requests. Approve with an empty JSON object. |
| `GET /api/access/pair-codes`, `POST /api/access/pair-codes`, `GET /api/access/pair-codes/{cid}`, `POST /api/access/pair-codes/{cid}/approve`, `DELETE /api/access/pair-codes/{cid}` | Create an offer for a `deviceClass`, list codes, inspect a claim, approve or cancel. |
| `GET /api/devices`, `DELETE /api/devices/{did}` | List devices or revoke a pairing and end its sessions. |
| `GET /api/remote` | Check SSH, WSS and Cloud publication. |
| `POST /api/remote/cloud/login`, `DELETE /api/remote/cloud/login`, `POST /api/remote/cloud/logout` | Start or cancel a headless Cloud sign-in, or sign out. The desktop shell manages the built-in account. |
| `POST /api/remote/cloud/bind` | Install the built-in publisher’s registration over private desktop stdio. |
| `POST /api/remote/cloud/window`, `GET /api/remote/cloud/window/{id}`, `DELETE /api/remote/cloud/window/{id}` | Open a directory pairing window, check a claim or close the window. |
| `POST /api/remote/cloud/window/{id}` | Approve or reject the displayed session and device key. |
| `DELETE /api/remote/cloud/pairing` | Revoke this authenticated device’s Cloud pairing on this hub. |
| `POST /api/remote/cloud/pair`, `GET /api/remote/cloud/pair/{sid}`, `POST /api/remote/cloud/pair/{sid}/confirm` | Start, poll or confirm QR pairing. |
| `PUT /api/push/target`, `DELETE /api/push/target` | Set or remove this phone's [notification target](features/53-mobile-pwa.md#notifications). |
| `PUT /api/push/presence` | Report whether this phone shows the app. |

#### Cloud service

The [self-hosted service](deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare) handles the following operations outside the hub API.

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/hubs/{hubId}/registration`, `DELETE /v1/hubs/{hubId}/registration/{id}` | Register a publisher after interactive sign-in or revoke that registration. |
| `POST /v1/hubs/{hubId}/session` | Exchange a registration secret for a short-lived session for that hub. |
| `GET /v1/directory/hubs` | List the account’s published hubs. |
| `POST /v1/hubs/{hubId}/pairing-window`, `GET /v1/hubs/{hubId}/pairing-window/{id}`, `DELETE /v1/hubs/{hubId}/pairing-window/{id}` | Allow directory requests, poll claims or close the window. |
| `POST /v1/pairing/sessions`, `GET /v1/pairing/sessions/{id}`, `DELETE /v1/pairing/sessions/{id}` | Create or read a pairing session, or withdraw a directory request. Send `directory: true` when selecting a hub from the list. |
| `POST /v1/pairing/sessions/{id}/claim`, `POST /v1/pairing/sessions/{id}/confirm` | Submit proof of possession or record the hub’s confirmation. |
| `DELETE /v1/hubs/{hubId}/pairings/{deviceId}/{sessionId}` | Revoke the specified pairing and its tickets, leases and push routes. |

### Machines

If the persistent machine registry is unavailable, removal and replacement return 503 `machine_registry_unavailable`. Reusing an ID before [cleanup](deployment.md#remote-resources) succeeds returns 409 `machine_cleanup_pending`.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/machines` | The machines the caller may see, with their state. |
| `POST /api/machines` | Adds an SSH machine. |
| `PUT /api/machines/order` | Send the original machine IDs in `before` and the new sequence in `after`. On 409, review the current list before moving again. |
| `POST /api/machines/resume` | Probes live SSH sessions and wakes retrying machines after OS wake-from-sleep. |
| `GET /api/ssh/hosts` | The hub host's ssh configuration's host aliases not yet machines. |
| `DELETE /api/m/{id}`, `PUT /api/m/{id}/label`, `PUT /api/m/{id}/target`, `PUT /api/m/{id}/enabled` | Removes, renames, retargets, enables or disables a machine. PUT sends `before` and `after`. For labels use strings, for enablement use booleans. Retargeting sends the original `{target, enabled}` and the new SSH address. Stale values return 409. |
| `GET /api/m/{id}/auth` | Interactive ssh login in a terminal (WebSocket). |
| `POST /api/m/{id}/auth/login`, `DELETE /api/m/{id}/auth/login` | An ssh sign-in whose prompts the page answers ([02](features/02-multi-machine-transport.md)), `accept_host_key` trusting a key never seen; ends it. |
| `GET /api/machines/known-hosts`, `DELETE /api/machines/known-hosts/{id}` | The host keys the hub's ssh trusts; removes one. |
| `GET /api/m/{id}/auth/secret`, `DELETE /api/m/{id}/auth/secret` | GET returns the vault state and a `secrets` array with the kind and date of each saved sign-in. DELETE forgets all or the one named by `?kind=password\|passphrase`. |
| `GET /api/m/{id}/hc`, `POST /api/m/{id}/hc/{action}` | The terminal core’s state and its `start`, `stop` and `restart` actions. Request a read-only occupancy snapshot with `GET /api/m/{id}/hc?inventory=1`. Treat missing inventory on an earlier node and offline machines as unknown. |
| `GET /api/m/{id}/privacy` | macOS Full Disk Access of the node and the terminal core. |

### Files

| Endpoint | Purpose |
| --- | --- |
| `GET /api/m/{id}/file` | A file with HTTP ranges, strong ETags and `If-Range`. Treat the ETag identity as opaque. |
| `GET /api/m/{id}/list` | A directory's entries. |
| `GET /api/m/{id}/download` | A file (resumable with `Range` + `If-Range`), or several paths as a zip. |
| `POST /api/m/{id}/upload` | Writes the body to a file (optional resumable `uploadId`, `offset`, `totalBytes`, `sourceFingerprint` query params or `X-Upload-*` headers). |
| `GET /api/m/{id}/uploads/{uploadId}`, `DELETE /api/m/{id}/uploads/{uploadId}` | Queries the committed byte offset of a leased upload or aborts it and deletes its staged file. |
| `POST /api/m/{id}/copy-from` | Copies a file directly from another machine on the hub, streaming NDJSON progress. On `409 upload_mismatch`, retry from zero with a new upload ID. |

### VS Code and program windows

| Endpoint | Purpose |
| --- | --- |
| `GET /api/m/{id}/code/status`, `POST /api/m/{id}/code/start`, `POST /api/m/{id}/code/stop` | Read code-server state, prepare the workbench or explicitly stop its server. All three require [VS Code](features/05-vscode-panes.md) to be active. |
| `/m/{id}/code/` | code-server behind the hub's proxy (`/m/{id}/code` redirects there). |
| `POST /api/m/{id}/bridge` | A command for a VS Code window: open, diff, Git Graph. |
| `GET /api/gui` | The program windows of every machine ([14](features/14-gui-windows.md)). |
| `POST /api/m/{id}/gui/enable` | Gives open terminals the display. |
| `POST /api/m/{id}/gui/override` | Overrides a machine's program windows for now: paused, without a GPU, or some GPUs blocked. |
| `POST /api/m/{id}/gui/restart` | Restarts the display now with the kind and GPU asked for. |
| `GET /m/{id}/gui/{win}/ws`, `POST /m/{id}/gui/{win}/close` | A window's frames and input (WebSocket); asks it to close. |

### Plugins

The standard [plugin](features/27-plugins.md) prefixes are `/api/p/<plugin>/` and `/api/m/{id}/p/<plugin>/`. Local UI operations use `/api/ui/`.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/m/{id}/p/files/stat` | The state of paths with an optional file stamp for change detection ([28](features/28-file-explorer.md)). |
| `POST /api/m/{id}/p/files/usage` | What paths hold: counts and sizes. |
| `GET /api/m/{id}/p/files/find` | Files and folders below a directory, by name. |
| `POST /api/m/{id}/p/files/{action}` | `mkdir`, `mkdirs`, `create`, `rename`, `move`, `copy`, `trash`, `untrash`, `remove`. |
| `POST /api/m/{id}/p/files/write` | Saves a file against its size, modification time and optional `sha256` of the loaded bytes. A paired desktop requires `save.preconditions` to send a digest. A node unable to verify a supplied digest returns `outdated` through the hub. |
| `POST /api/m/{id}/p/files/upload` | Uploads a file (optional resumable `uploadId`, `offset`, `totalBytes`, `sourceFingerprint` query params or `X-Upload-*` headers). |
| `GET /api/m/{id}/p/files/uploads/{uploadId}`, `DELETE /api/m/{id}/p/files/uploads/{uploadId}` | Queries the committed byte offset of a leased explorer upload or aborts it and deletes its staged file. |
| `POST /api/m/{id}/p/files/copy-from` | Copies a file directly from another machine into a path (optionally replacing it), streaming NDJSON progress. Resume uses the same prefix checks as `/copy-from`. |
| `GET /api/m/{id}/p/files/reveal`, `POST /api/m/{id}/p/files/reveal` | Whether Reveal in Finder is offered; shows a path in the hub host's file manager. |
| `POST /api/m/{id}/p/search/search` | Searches the contents of the files below a directory ([41](features/41-project-search.md)). |
| `POST /api/m/{id}/p/statistics/scan` | Count saved text files by language under the absolute folder `dir`. See [project statistics](features/54-project-statistics.md) and [diagnostics](features/56-diagnostic-evidence.md). |
| `GET /api/m/{id}/p/latex/tools` | Check the availability of TeX tools on the selected machine. Optional `graphics: true` advertises support for staging figures. |
| `POST /api/m/{id}/p/latex/source` | Read a bounded relative TeX input and its available file stamp beneath the project root. |
| `POST /api/m/{id}/p/latex/compile` | Compile the supplied [TeX snapshots](features/55-latex-studio.md) and optionally stage the listed figures from the project. The response includes diagnostics or a versioned PDF with source positions. |
| `POST /api/m/{id}/p/latex/reference` | Request a single Crossref DOI or arXiv record through the hub with the files operation. Disabled offline. |
| `GET /api/m/{id}/p/git/{read}` | Git reads ([31](features/31-git.md)): `repo`, `status`, `log`, `show`, `blob`, `branches`, `tags`, `stashes`, `diffStat`, `watch`, `repos`. On `blob`, `source=index&verify=1` requests an uncached read. Only a response wrapped in `{verifiedIndex:true,blob}` confirms support. |
| `GET /api/m/{id}/p/git/raw` | A file's bytes in the index, HEAD or a revision. |
| `GET /api/m/{id}/p/git/reviewed`, `POST /api/m/{id}/p/git/reviewed`, `DELETE /api/m/{id}/p/git/reviewed` | The caller's reviewed hunk marks for the review queue ([31](features/31-git.md#review-queue)), stored on the hub. |
| `POST /api/m/{id}/p/git/summaries` | The status of several repositories. |
| `POST /api/m/{id}/p/git/{change}` | Git changes: `stage`, `unstage`, `applyPatch`, `discard`, `writeIndex`, `commit`, `checkout`, `branchCreate`, `branchDelete`, `branchRename`, `merge`, `rebase`, `abort`, `continue`, `cherryPick`, `revert`, `reset`, `tagCreate`, `tagDelete`, `stashPush`, `stashApply`, `stashPop`, `stashDrop`, `fetch`, `pull`, `push`. For `writeIndex`, `expectedOid` and `expectedMode` describe the staged baseline. Only send `mode` for an intentional mode change. A paired desktop requires `save.preconditions` for `writeIndex`. A non-forced save with `expectedMode` requires node support or fails with `outdated`. |
| `GET /api/p/browser/forwards` | Port forwards to the hub host ([32](features/32-browser-and-ports.md)). |
| `POST /api/m/{id}/p/browser/forwards`, `PUT /api/m/{id}/p/browser/forwards/{port}`, `DELETE /api/m/{id}/p/browser/forwards/{port}` | Makes, changes or stops the forward of a machine's port. A `PUT` or `POST` enables a disabled one. |
| `POST /api/m/{id}/p/browser/forwards/{port}/disable` | Disables the forward of a machine's port: it ends and stays kept. |
| `GET /api/m/{id}/p/browser/listening`, `POST /api/m/{id}/p/browser/listening/{port}/stop` | The ports the user's programs listen on; ends the program on one. |
| `GET /api/m/{id}/p/monitor/metrics`, `GET /api/m/{id}/p/monitor/processes`, `POST /api/m/{id}/p/monitor/signal` | Live figures, the process table, a signal to a process ([34](features/34-system-monitor.md)). |
| `GET /api/m/{id}/p/monitor/volumes`, `POST /api/m/{id}/p/monitor/volumes/mount`, `POST /api/m/{id}/p/monitor/volumes/unmount`, `POST /api/m/{id}/p/monitor/volumes/eject` | On-demand removable external storage volumes (`machines` operation category, [34](features/34-system-monitor.md)). |
| `GET /api/p/usage`, `GET /api/p/usage/cost` | AI usage with the hub’s offline indicator, cost at API prices, optional table version `priceVersion`, effective rate digest `priceRevision` including user overrides, rate provenance and per-machine unresolved prefix counts ([29](features/29-ai-usage.md)). |
| `POST /api/p/usage/refresh`, `POST /api/m/{id}/p/usage/agy-read` | Queues a poll. The second requests a one-time Antigravity read with `agy` on the current machine session. It requires a ready machine. A 202 confirms queuing. Both return `offline` when the hub starts in offline mode. |
| `GET /api/m/{id}/p/usage/deepseek-key`, `PUT /api/m/{id}/p/usage/deepseek-key` | Whether the machine has a DeepSeek key; sets or removes it. |
| `GET /api/m/{id}/p/usage/session` | One agent session's use at API prices. The request is bound to the current node connection. If the connection changes, request a fresh estimate. |
| `GET /api/m/{id}/p/agents/resolve` | Whether a session's transcript exists ([33](features/33-workspace-restore.md)). |
| `GET /api/m/{id}/p/agents/tail` | Pages of sessions' transcripts ([35](features/35-agent-native-view.md)). |
| `GET /api/m/{id}/p/agents/candidates`, `POST /api/m/{id}/p/agents/choose` | List by `terminal` for a live agent or by `kind` and `cwd` for a restored shell. For a live choice send `terminal`, the returned `generation` and an offered `session` (empty to decline). |
| `GET /api/m/{id}/p/history`, `GET /api/m/{id}/p/history/read`, `DELETE /api/m/{id}/p/history`, `POST /api/m/{id}/p/history/adopt` | Terminal output snapshots ([36](features/36-terminal-history.md)): list, read, remove, hand to the terminal that replaced theirs. |
| `GET /api/p/providers`, `POST /api/p/providers`, `PATCH /api/p/providers/{pid}`, `DELETE /api/p/providers/{pid}` | AI provider entries ([44](features/44-ai-providers.md)). For edits, deletion, key changes, model refreshes and endpoint tests, send the entry’s `editRevision` as `expectedRevision` in the query. A missing or stale value returns 409 (`provider_changed`). On API entries `modelRevision` is an independent opaque identifier for invalidating cached model lists within a hub process. |
| `PUT /api/p/providers/{pid}/key`, `DELETE /api/p/providers/{pid}/key` | An entry's API key. |
| `GET /api/p/providers/{pid}/models`, `POST /api/p/providers/{pid}/models`, `POST /api/p/providers/{pid}/test` | Read cached models, refresh them or test the endpoint. When returned, `discoveredCount` is the length of the discovered prefix in `models`, before configured additions. A superseded API refresh or test returns 409 with `model_unavailable`. |
| `GET /api/p/ai/status` | The AI assistant's readiness per task, its engines and local models ([43](features/43-ai-assistant.md)). |
| `POST /api/p/ai/run` | Runs a task: `commit`, `review`, `explain`, `translate`, `polish`, `complete`. |
| `POST /api/p/ai/complete/warm` | Loads the local completion model. |
| `GET /api/ui/p/ai/speech/ws` | Dictation audio to local speech recognition (WebSocket). |
| `POST /api/p/ai/events` | What the client did with answers, as counts. |
| `GET /api/p/ai/dictation/habits`, `POST /api/p/ai/dictation/habits`, `DELETE /api/p/ai/dictation/habits` | The user's last dictations, which polishing learns from. |
| `DELETE /api/p/ai/dictation/habits/{id}` | Forgets one of them. |
| `GET /api/p/ai/stats`, `GET /api/p/ai/usage` | Completion and dictation statistics and long-term usage. Usage totals include the historical cost breakdown by pricing version and coverage. |
| `GET /api/p/ai/cache`, `DELETE /api/p/ai/cache` | The review cache. |
| `GET /api/p/ai/models`, `POST /api/p/ai/models/{id}/install`, `DELETE /api/p/ai/models/{id}/install`, `DELETE /api/p/ai/models/{id}` | Local models: list, download, cancel, remove. |
| `POST /api/p/ai/runtime/install`, `DELETE /api/p/ai/runtime/install`, `DELETE /api/p/ai/runtime` | The hub's native AI runtime: download, cancel, remove. |
| `GET /api/p/whiteboard/boards`, `POST /api/p/whiteboard/boards` | Whiteboards ([51](features/51-whiteboard.md)): list, create. |
| `GET /api/p/whiteboard/boards/{boardId}`, `DELETE /api/p/whiteboard/boards/{boardId}` | A whiteboard: read, remove. An open board is read from its live session, with `live`, its place in the session. Its strokes, claims and hand-overs go over `/ws` (`whiteboard.*` messages; answers in the plugin's event to that page). |
| `PUT /api/p/whiteboard/boards/{boardId}/files/{fileId}`, `GET /api/p/whiteboard/boards/{boardId}/files/{fileId}` | An image of an open board, stored with the elements that reference it; read an image. An id names its content: uploading an id again keeps the first. An upload to a board no window shows returns 409 `not_open`. |
| `PUT /api/p/whiteboard/boards/{boardId}/title`, `PUT /api/p/whiteboard/boards/{boardId}/workspaces` | Rename or replace workspace links. The summary's `revision` orders all changes per board. Link replacements require the summary’s `bindingsVersion` as `expectedBindingsVersion`. A missing or invalid version returns 400. A stale version returns 409 `bindings_conflict`. Success returns the full summary. |

### Agent chats

The chat plugin ([37](features/37-agent-chats.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/chat/ws` | The chat WebSocket, one per page, for every machine's chats. |
| `GET /api/p/chat/hosts`, `GET /api/p/chat/states` | Every visible machine's chat host and chat states. A standalone handover adds `handedOverTo` to the source in snapshots and state events. |
| `GET /api/m/{id}/p/chat/agents`, `POST /api/m/{id}/p/chat/agents` | The agents the chat host can start; the `POST` starts the host. |
| `GET /api/m/{id}/p/chat/models`, `POST /api/m/{id}/p/chat/models` | An agent's models as cached; fetched again. |
| `GET /api/m/{id}/p/chat/chats` | The machine's chats, including `handedOverTo` for standalone handovers. |
| `POST /api/m/{id}/p/chat/sessions` | An agent's sessions in a directory, those the caller hid marked. |
| `POST /api/m/{id}/p/chat/sessions/hide` | Hides one of them from the caller's list, or shows it again. |
| `POST /api/m/{id}/p/chat/new` | A new chat. |
| `POST /api/m/{id}/p/chat/fork`, `POST /api/m/{id}/p/chat/switch` | Forks a chat, also as a side chat (`/btw`); switches to another agent seeded with the conversation (optional `handover: true` stops the source chat, marks it read-only, and transfers its collaboration identity). `handover_unconfirmed` means the hub retained the successor because the commit could not be verified. |
| `GET /api/m/{id}/p/chat/export`, `GET /api/m/{id}/p/chat/events` | A chat's conversation as Markdown or JSON; a page of its stored events. |
| `POST /api/m/{id}/p/chat/close`, `POST /api/m/{id}/p/chat/archive`, `POST /api/m/{id}/p/chat/unarchive`, `DELETE /api/m/{id}/p/chat/chat` | Ends a chat's agent; archives the chat; takes it back; forgets it (the agent's own session stays). |
| `POST /api/m/{id}/p/chat/seen` | Marks a chat seen. |
| `POST /api/m/{id}/p/chat/handoff` | Ends the agent so its session continues in a terminal. |
| `POST /api/m/{id}/p/chat/collab` | Lets a chat collaborate in its workspace ([47](features/47-agent-collab.md)). |
| `POST /api/m/{id}/p/chat/trust`, `POST /api/m/{id}/p/chat/untrust`, `GET /api/m/{id}/p/chat/trusted`, `POST /api/m/{id}/p/chat/trusted` | Trusted folders. |
| `POST /api/m/{id}/p/chat/host/stop` | Stops the chat host. |
| `POST /api/m/{id}/p/chat/host/restart` | Restarts an idle chat host and confirms its replacement. Busy or absent hosts return 409. Requires a node that supports verified restart. |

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
| `POST /api/p/vault/unlock` | Unlocks the vault with the master passphrase or a registered unlock entry. |
| `POST /api/p/vault/passphrase`, `POST /api/p/vault/lock` | Sets or changes the passphrase; locks. |
| `POST /api/p/vault/proof`, `GET /api/p/vault/proof/{nonce}` | A nonce for biometric/WebAuthn unlock or enrollment; what one is for (to the desktop app). |
| `POST /api/p/vault/authenticators`, `DELETE /api/p/vault/authenticators/{id}` | Authenticators for unlocking a locked vault. |
| `GET /api/p/vault/log` | The access log, never values. |

### Database viewer

The databases plugin ([50](features/50-database-viewer.md)). For SQLite edits, send `path`, the opaque `fileId` from the schema and row page, and `allowWrite: true`. A missing identity allows browsing only. If the file is replaced, refresh the page and enable editing again.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/databases/connections`, `POST /api/p/databases/connections`, `PATCH /api/p/databases/connections/{connId}`, `DELETE /api/p/databases/connections/{connId}` | Saved connections to PostgreSQL, MySQL and MongoDB servers. |
| `POST /api/p/databases/connections/{connId}/test`, `DELETE /api/p/databases/connections/{connId}/session` | Tests a connection; closes its session. |
| `GET /api/p/databases/connections/{connId}/schema` | Tables, views or collections and their columns. |
| `GET /api/p/databases/connections/{connId}/rows`, `POST /api/p/databases/connections/{connId}/rows`, `PATCH /api/p/databases/connections/{connId}/rows`, `POST /api/p/databases/connections/{connId}/rows/delete`, `POST /api/p/databases/connections/{connId}/rows/delete-many` | Rows: read, insert, update, delete one, delete several. MySQL pages include `readOnlyReason: "transactions"` when the storage engine lacks confirmed transaction support. |
| `POST /api/p/databases/connections/{connId}/cell` | Reads or exports one full cell value by primary key (bounded; used for cells truncated in row pages). |
| `GET /api/m/{id}/p/databases/sqlite/schema` | The tables of a SQLite file on a machine. |
| `GET /api/m/{id}/p/databases/sqlite/rows`, `POST /api/m/{id}/p/databases/sqlite/rows`, `PATCH /api/m/{id}/p/databases/sqlite/rows`, `POST /api/m/{id}/p/databases/sqlite/rows/delete`, `POST /api/m/{id}/p/databases/sqlite/rows/delete-many` | Its rows, as a connection's. |
| `POST /api/m/{id}/p/databases/sqlite/cell` | Reads or exports one full SQLite cell value by primary key. |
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
| `PUT /api/p/collab/sessions/{sessionId}/wake` | Whether messages wake an agent. |
| `POST /api/p/collab/sessions/{sessionId}/resume` | Takes back the user's stop of an agent: messages resume it again. |
| `POST /api/p/collab/openings/{id}/done` | A page put what an agent opened in a tab. |
| `GET /api/p/collab/approvals`, `POST /api/p/collab/approvals/{id}` | Approvals. |
| `GET /api/p/collab/questions`, `POST /api/p/collab/questions/{id}` | Agents' questions to the user. |
| `GET /api/p/collab/messages/{sessionId}`, `POST /api/p/collab/messages/{id}/withdraw` | An agent's messages; withdraws a queued one. |
| `GET /api/p/collab/config`, `POST /api/p/collab/config/save`, `POST /api/p/collab/config/file`, `POST /api/p/collab/config/folders`, `POST /api/p/collab/config/publish` | The managed config: its versions and folders; makes a version of the folders, a file, the folders; publishes a bundle given whole. |
| `POST /api/p/collab/config/activate`, `POST /api/p/collab/config/deactivate` | Activates a version on nodes; stops their config. |
| `DELETE /api/p/collab/config/releases/{version}` | Takes a version no machine runs or keeps off the list. |
| `GET /api/p/collab/browser/{viewId}/status`, `POST /api/p/collab/browser/{viewId}/takeover`, `POST /api/p/collab/browser/{viewId}/reauthorize` | A browser view agents control ([48](features/48-agent-browser-cdp.md)): its state; the user takes it over; gives it back. |
| `GET /api/p/collab/desktop` | A paired desktop app's browser control channel (WebSocket). |

### Managed dependencies

The pinned dependencies and their update channel ([SECURITY.md](../SECURITY.md)).

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/deps/status`, `GET /api/p/deps/doctor` | Channel, verified manifest, overrides, effective pins and health. The doctor report includes the manual pin revision and any cache issue so the panel can display one consistent snapshot. For the model catalog, `sha256` identifies the selected pin and `contentSha256` identifies the parsed model list. If a selected artifact is unusable, the effective pin is the bundled one and Doctor shows the requested version as degraded. |
| `POST /api/p/deps/check` | Fetches and verifies the channel's signed manifest. An unreadable or incompatible local cache blocks the check with `manifest_cache_invalid`. |
| `PUT /api/p/deps/override`, `DELETE /api/p/deps/override/{id}` | Pins a dependency or removes its pin. Send the doctor's `overrideRevision` as `expectedRevision` in the PUT body or DELETE query. A changed or unreadable file returns HTTP 409. With `toPrevious=1`, a missing predecessor leaves the current pin unchanged. |

### Model pricing

The [pricing plugin](features/57-model-pricing.md) supplies rates and context limits.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/p/pricing` | Current snapshot version (empty when unavailable), offline flag and refresh timestamps. |
| `POST /api/p/pricing/check` | Refresh from LiteLLM and immediately activate valid prices. Returns the snapshot version. Unavailable offline. |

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
- `hosts/<host>/plugin-source/` is the application-managed cache of bundled ZIPs. Use separate directories for your sources.
- `hosts/<host>/plugins.db` stores directory registrations, approved installations, deliberate removals and pending changes. Use the [plugin commands](#plugin-packages) to change it.
- `pkg.sock` and `pkg.key` in the private run directory serve the local plugin CLI. Windows uses a named pipe in place of the socket.
- `machines.json`: the SSH machines and their order.
- `known_hosts`: the host keys the hub's ssh trusts, apart from the user's ([02](features/02-multi-machine-transport.md)); `ssh_config` beside it on Windows, where there is no control directory.
- `vault.json`: the variable vault, its values encrypted ([30](features/30-variable-vault.md)).
- `ai-providers.json`, `ai-credentials.json`: AI provider entries, editable by hand, and their keys ([44](features/44-ai-providers.md)).
- `web-apps.json`: the desktop app's [Web Apps](features/45-web-apps.md) and profiles, which its shell keeps (no hub reads it).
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
