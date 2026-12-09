// Machine-readable ownership registry for the hub's two halves (docs/architecture.md):
// every HTTP route, WebSocket endpoint, reverse-proxy subtree, and /ws or
// /api/ui/ws event type carries an explicit owner ('ui' | 'backend'). The
// UI's static files are no route of the hub: the desktop shell serves them
// from its own resources (isShellAsset, desktop/src/uiAssets.ts).
//
// Zero imports: Electron's main process (request routing of its windows), the
// backend API contract snapshot generator (spec/hub-api/), and scripts/check.sh
// (backend/scripts/ownership.ts) all import this module directly without pulling
// in Hono, SQLite, or backend features.

/** Which half of the hub owns a route, WebSocket channel, event, or setting. */
export type Owner = 'ui' | 'backend';

/** Endpoint transport kind: plain HTTP, WebSocket upgrade, or HTTP+WS proxy. */
export type EndpointKind = 'http' | 'ws' | 'proxy';

export interface RouteOwnership {
  /** HTTP method ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'ALL'). */
  readonly method: string;
  /** Canonical Hono path pattern (e.g. '/api/m/:id/file', '/m/:id/code/*'). */
  readonly path: string;
  readonly kind: EndpointKind;
  readonly owner: Owner;
}

export type EventDirection = 'in' | 'out';
export type EventChannel = '/ws' | '/api/ui/ws';

export interface WsEventOwnership {
  /** JSON message discriminator (`t` field). */
  readonly type: string;
  /** 'in': client -> hub; 'out': hub -> client. */
  readonly direction: EventDirection;
  readonly owner: Owner;
  readonly channel: EventChannel;
}

const r = (method: string, path: string, owner: Owner, kind: EndpointKind = 'http'): RouteOwnership => ({
  method,
  path,
  kind,
  owner,
});

const ev = (type: string, direction: EventDirection, owner: Owner, channel: EventChannel = '/ws'): WsEventOwnership => ({
  type,
  direction,
  owner,
  channel,
});

/** Every HTTP route, WebSocket endpoint and proxy subtree registered by the hub.
 * Verified bidirectionally against the live composed hub by
 * backend/scripts/ownership.ts (run in scripts/check.sh). */
export const ROUTE_OWNERSHIP: readonly RouteOwnership[] = [
  // UI-side host endpoints.
  r('GET', '/api/ui/config', 'ui'),
  r('GET', '/api/ui/settings', 'ui'),
  r('PUT', '/api/ui/settings', 'ui'),
  r('DELETE', '/api/ui/settings', 'ui'),
  r('DELETE', '/api/ui/settings/unknown', 'ui'),
  r('GET', '/api/keybindings', 'ui'),
  r('PUT', '/api/keybindings', 'ui'),
  r('GET', '/api/web-apps', 'ui'),
  r('PUT', '/api/web-apps', 'ui'),
  r('GET', '/api/ui/ws', 'ui', 'ws'),

  // Backend host endpoints: config, settings, and main event channel.
  r('GET', '/ws', 'backend', 'ws'),
  r('GET', '/api/backend/config', 'backend'),
  r('GET', '/api/config', 'backend'),
  r('GET', '/api/backend/settings', 'backend'),
  r('PUT', '/api/backend/settings', 'backend'),
  r('DELETE', '/api/backend/settings', 'backend'),
  r('DELETE', '/api/backend/settings/unknown', 'backend'),
  r('GET', '/api/settings', 'backend'),
  r('PUT', '/api/settings', 'backend'),
  r('DELETE', '/api/settings', 'backend'),
  r('DELETE', '/api/settings/unknown', 'backend'),

  // Authorization management and caller capabilities.
  r('GET', '/api/access/capabilities', 'backend'),
  r('GET', '/api/access', 'backend'),
  r('GET', '/api/access/users', 'backend'),
  r('POST', '/api/access/users', 'backend'),
  r('PATCH', '/api/access/users/:uid', 'backend'),
  r('DELETE', '/api/access/users/:uid', 'backend'),
  r('GET', '/api/access/grants', 'backend'),
  r('PUT', '/api/access/grants', 'backend'),
  r('DELETE', '/api/access/grants', 'backend'),
  r('GET', '/api/access/tags', 'backend'),
  r('PUT', '/api/access/tags', 'backend'),
  r('DELETE', '/api/access/tags', 'backend'),
  r('GET', '/api/access/pair-requests', 'backend'),
  r('POST', '/api/access/pair-requests/:rid/approve', 'backend'),
  r('DELETE', '/api/access/pair-requests/:rid', 'backend'),
  r('GET', '/api/access/pair-codes', 'backend'),
  r('POST', '/api/access/pair-codes', 'backend'),
  r('GET', '/api/access/pair-codes/:cid', 'backend'),
  r('POST', '/api/access/pair-codes/:cid/approve', 'backend'),
  r('DELETE', '/api/access/pair-codes/:cid', 'backend'),

  // Paired remote devices (hublink) and the hub's remote publishing.
  r('GET', '/api/devices', 'backend'),
  r('DELETE', '/api/devices/:did', 'backend'),
  r('PUT', '/api/push/target', 'backend'),
  r('DELETE', '/api/push/target', 'backend'),
  r('PUT', '/api/push/presence', 'backend'),
  r('GET', '/api/remote', 'backend'),
  r('POST', '/api/remote/cloud/login', 'backend'),
  r('DELETE', '/api/remote/cloud/login', 'backend'),
  r('POST', '/api/remote/cloud/logout', 'backend'),
  r('POST', '/api/remote/cloud/pair', 'backend'),
  r('GET', '/api/remote/cloud/pair/:sid', 'backend'),
  r('POST', '/api/remote/cloud/pair/:sid/confirm', 'backend'),

  // Managed external dependency channels, manual overrides, fallback & doctor.
  r('GET', '/api/p/deps/status', 'backend'),
  r('POST', '/api/p/deps/check', 'backend'),
  r('PUT', '/api/p/deps/override', 'backend'),
  r('DELETE', '/api/p/deps/override/:id', 'backend'),
  r('GET', '/api/p/deps/doctor', 'backend'),

  // AI provider registry.
  r('GET', '/api/p/providers', 'backend'),
  r('POST', '/api/p/providers', 'backend'),
  r('PATCH', '/api/p/providers/:pid', 'backend'),
  r('DELETE', '/api/p/providers/:pid', 'backend'),
  r('PUT', '/api/p/providers/:pid/key', 'backend'),
  r('DELETE', '/api/p/providers/:pid/key', 'backend'),
  r('GET', '/api/p/providers/:pid/models', 'backend'),
  r('POST', '/api/p/providers/:pid/models', 'backend'),
  r('POST', '/api/p/providers/:pid/test', 'backend'),

  // Machines and hub process metrics.
  r('GET', '/api/machines', 'backend'),
  r('GET', '/api/perf', 'backend'),
  r('GET', '/api/ssh/hosts', 'backend'),
  r('POST', '/api/machines', 'backend'),
  r('PUT', '/api/machines/order', 'backend'),
  r('GET', '/api/machines/known-hosts', 'backend'),
  r('DELETE', '/api/machines/known-hosts/:id', 'backend'),
  r('DELETE', '/api/m/:id', 'backend'),
  r('PUT', '/api/m/:id/label', 'backend'),
  r('PUT', '/api/m/:id/target', 'backend'),
  r('PUT', '/api/m/:id/enabled', 'backend'),
  r('GET', '/api/m/:id/auth', 'backend', 'ws'),
  r('GET', '/api/m/:id/auth/secret', 'backend'),
  r('DELETE', '/api/m/:id/auth/secret', 'backend'),
  r('POST', '/api/m/:id/auth/login', 'backend'),
  r('DELETE', '/api/m/:id/auth/login', 'backend'),

  // Terminals and terminal core lifecycle.
  r('GET', '/api/v1/term', 'backend', 'ws'),
  r('GET', '/api/m/:id/hc', 'backend'),
  r('POST', '/api/m/:id/hc/:action', 'backend'),
  r('GET', '/api/m/:id/privacy', 'backend'),

  // Program windows (GUI).
  r('GET', '/m/:id/gui/:win/ws', 'backend', 'ws'),
  r('POST', '/m/:id/gui/:win/close', 'backend'),
  r('POST', '/api/m/:id/gui/enable', 'backend'),
  r('POST', '/api/m/:id/gui/override', 'backend'),
  r('POST', '/api/m/:id/gui/restart', 'backend'),
  r('GET', '/api/gui', 'backend'),

  // VS Code (code-server proxy and bridge).
  r('GET', '/api/m/:id/code/status', 'backend'),
  r('POST', '/api/m/:id/code/start', 'backend'),
  r('POST', '/api/m/:id/bridge', 'backend'),
  r('ALL', '/m/:id/code', 'backend', 'proxy'),
  r('ALL', '/m/:id/code/*', 'backend', 'proxy'),
  r('POST', '/api/m/:id/code/stop', 'backend'),

  // Browser pane port forwards and listening ports.
  r('GET', '/api/p/browser/forwards', 'backend'),
  r('POST', '/api/m/:id/p/browser/forwards', 'backend'),
  r('PUT', '/api/m/:id/p/browser/forwards/:port', 'backend'),
  r('DELETE', '/api/m/:id/p/browser/forwards/:port', 'backend'),
  r('GET', '/api/m/:id/p/browser/listening', 'backend'),
  r('POST', '/api/m/:id/p/browser/listening/:port/stop', 'backend'),

  // File transfers and explorer.
  r('GET', '/api/m/:id/file', 'backend'),
  r('GET', '/api/m/:id/list', 'backend'),
  r('POST', '/api/m/:id/upload', 'backend'),
  r('GET', '/api/m/:id/download', 'backend'),
  r('POST', '/api/m/:id/p/files/stat', 'backend'),
  r('POST', '/api/m/:id/p/files/usage', 'backend'),
  r('GET', '/api/m/:id/p/files/find', 'backend'),
  r('POST', '/api/m/:id/p/files/mkdir', 'backend'),
  r('POST', '/api/m/:id/p/files/mkdirs', 'backend'),
  r('POST', '/api/m/:id/p/files/create', 'backend'),
  r('POST', '/api/m/:id/p/files/rename', 'backend'),
  r('POST', '/api/m/:id/p/files/move', 'backend'),
  r('POST', '/api/m/:id/p/files/copy', 'backend'),
  r('POST', '/api/m/:id/p/files/trash', 'backend'),
  r('POST', '/api/m/:id/p/files/untrash', 'backend'),
  r('POST', '/api/m/:id/p/files/remove', 'backend'),
  r('POST', '/api/m/:id/p/files/write', 'backend'),
  r('POST', '/api/m/:id/p/files/upload', 'backend'),
  r('GET', '/api/m/:id/p/files/reveal', 'backend'),
  r('POST', '/api/m/:id/p/files/reveal', 'backend'),

  // Project search.
  r('POST', '/api/m/:id/p/search/search', 'backend'),

  // Git.
  r('GET', '/api/m/:id/p/git/repo', 'backend'),
  r('GET', '/api/m/:id/p/git/status', 'backend'),
  r('GET', '/api/m/:id/p/git/log', 'backend'),
  r('GET', '/api/m/:id/p/git/show', 'backend'),
  r('GET', '/api/m/:id/p/git/blob', 'backend'),
  r('GET', '/api/m/:id/p/git/raw', 'backend'),
  r('GET', '/api/m/:id/p/git/branches', 'backend'),
  r('GET', '/api/m/:id/p/git/tags', 'backend'),
  r('GET', '/api/m/:id/p/git/stashes', 'backend'),
  r('GET', '/api/m/:id/p/git/diffStat', 'backend'),
  r('GET', '/api/m/:id/p/git/watch', 'backend'),
  r('GET', '/api/m/:id/p/git/repos', 'backend'),
  r('POST', '/api/m/:id/p/git/summaries', 'backend'),
  r('POST', '/api/m/:id/p/git/stage', 'backend'),
  r('POST', '/api/m/:id/p/git/unstage', 'backend'),
  r('POST', '/api/m/:id/p/git/applyPatch', 'backend'),
  r('POST', '/api/m/:id/p/git/discard', 'backend'),
  r('POST', '/api/m/:id/p/git/commit', 'backend'),
  r('POST', '/api/m/:id/p/git/checkout', 'backend'),
  r('POST', '/api/m/:id/p/git/branchCreate', 'backend'),
  r('POST', '/api/m/:id/p/git/branchDelete', 'backend'),
  r('POST', '/api/m/:id/p/git/branchRename', 'backend'),
  r('POST', '/api/m/:id/p/git/merge', 'backend'),
  r('POST', '/api/m/:id/p/git/rebase', 'backend'),
  r('POST', '/api/m/:id/p/git/abort', 'backend'),
  r('POST', '/api/m/:id/p/git/continue', 'backend'),
  r('POST', '/api/m/:id/p/git/cherryPick', 'backend'),
  r('POST', '/api/m/:id/p/git/revert', 'backend'),
  r('POST', '/api/m/:id/p/git/reset', 'backend'),
  r('POST', '/api/m/:id/p/git/tagCreate', 'backend'),
  r('POST', '/api/m/:id/p/git/tagDelete', 'backend'),
  r('POST', '/api/m/:id/p/git/stashPush', 'backend'),
  r('POST', '/api/m/:id/p/git/stashApply', 'backend'),
  r('POST', '/api/m/:id/p/git/stashPop', 'backend'),
  r('POST', '/api/m/:id/p/git/stashDrop', 'backend'),
  r('POST', '/api/m/:id/p/git/fetch', 'backend'),
  r('POST', '/api/m/:id/p/git/pull', 'backend'),
  r('POST', '/api/m/:id/p/git/push', 'backend'),
  r('GET', '/api/m/:id/p/git/reviewed', 'backend'),
  r('POST', '/api/m/:id/p/git/reviewed', 'backend'),
  r('DELETE', '/api/m/:id/p/git/reviewed', 'backend'),

  // System monitor.
  r('GET', '/api/m/:id/p/monitor/metrics', 'backend'),
  r('GET', '/api/m/:id/p/monitor/processes', 'backend'),
  r('POST', '/api/m/:id/p/monitor/signal', 'backend'),

  // AI usage.
  r('GET', '/api/p/usage', 'backend'),
  r('GET', '/api/p/usage/cost', 'backend'),
  r('POST', '/api/p/usage/refresh', 'backend'),
  r('POST', '/api/m/:id/p/usage/agy-read', 'backend'),
  r('GET', '/api/m/:id/p/usage/deepseek-key', 'backend'),
  r('PUT', '/api/m/:id/p/usage/deepseek-key', 'backend'),
  r('GET', '/api/m/:id/p/usage/session', 'backend'),

  // Variable vault.
  r('GET', '/api/p/vault', 'backend'),
  r('PUT', '/api/p/vault/vars/:name', 'backend'),
  r('DELETE', '/api/p/vault/vars/:name', 'backend'),
  r('POST', '/api/p/vault/vars/delete', 'backend'),
  r('POST', '/api/p/vault/groups', 'backend'),
  r('PUT', '/api/p/vault/groups/:id', 'backend'),
  r('DELETE', '/api/p/vault/groups/:id', 'backend'),
  r('POST', '/api/p/vault/groups/assign', 'backend'),
  r('POST', '/api/p/vault/presets', 'backend'),
  r('PUT', '/api/p/vault/presets/:id', 'backend'),
  r('DELETE', '/api/p/vault/presets/:id', 'backend'),
  r('PUT', '/api/p/vault/workspaces/:machine/:workspace', 'backend'),
  r('POST', '/api/p/vault/vars/:name/reveal', 'backend'),
  r('POST', '/api/p/vault/session', 'backend'),
  r('DELETE', '/api/p/vault/session', 'backend'),
  r('POST', '/api/p/vault/passphrase', 'backend'),
  r('POST', '/api/p/vault/lock', 'backend'),
  r('POST', '/api/p/vault/proof', 'backend'),
  r('GET', '/api/p/vault/proof/:nonce', 'backend'),
  r('POST', '/api/p/vault/authenticators', 'backend'),
  r('DELETE', '/api/p/vault/authenticators/:id', 'backend'),
  r('POST', '/api/p/vault/guard', 'backend'),
  r('POST', '/api/p/vault/exempt', 'backend'),
  r('DELETE', '/api/p/vault/exempt/:id', 'backend'),
  r('GET', '/api/p/vault/requests', 'backend'),
  r('POST', '/api/p/vault/requests/:id', 'backend'),
  r('GET', '/api/p/vault/log', 'backend'),
  r('POST', '/api/p/vault/export', 'backend'),
  r('POST', '/api/p/vault/import/preview', 'backend'),
  r('POST', '/api/p/vault/import', 'backend'),

  // Agent session resolution.
  r('GET', '/api/m/:id/p/agents/resolve', 'backend'),
  r('GET', '/api/m/:id/p/agents/tail', 'backend'),
  r('GET', '/api/m/:id/p/agents/candidates', 'backend'),
  r('POST', '/api/m/:id/p/agents/choose', 'backend'),

  // Agent chats.
  r('GET', '/api/p/chat/hosts', 'backend'),
  r('GET', '/api/p/chat/states', 'backend'),
  r('GET', '/api/p/chat/ws', 'backend', 'ws'),
  r('GET', '/api/m/:id/p/chat/agents', 'backend'),
  r('POST', '/api/m/:id/p/chat/agents', 'backend'),
  r('GET', '/api/m/:id/p/chat/chats', 'backend'),
  r('POST', '/api/m/:id/p/chat/sessions', 'backend'),
  r('POST', '/api/m/:id/p/chat/sessions/hide', 'backend'),
  r('POST', '/api/m/:id/p/chat/new', 'backend'),
  r('POST', '/api/m/:id/p/chat/close', 'backend'),
  r('DELETE', '/api/m/:id/p/chat/chat', 'backend'),
  r('POST', '/api/m/:id/p/chat/archive', 'backend'),
  r('POST', '/api/m/:id/p/chat/unarchive', 'backend'),
  r('POST', '/api/m/:id/p/chat/seen', 'backend'),
  r('POST', '/api/m/:id/p/chat/handoff', 'backend'),
  r('POST', '/api/m/:id/p/chat/trust', 'backend'),
  r('POST', '/api/m/:id/p/chat/untrust', 'backend'),
  r('GET', '/api/m/:id/p/chat/trusted', 'backend'),
  r('POST', '/api/m/:id/p/chat/trusted', 'backend'),
  r('POST', '/api/m/:id/p/chat/host/stop', 'backend'),
  r('GET', '/api/m/:id/p/chat/models', 'backend'),
  r('POST', '/api/m/:id/p/chat/models', 'backend'),
  r('POST', '/api/m/:id/p/chat/fork', 'backend'),
  r('POST', '/api/m/:id/p/chat/collab', 'backend'),
  r('POST', '/api/m/:id/p/chat/switch', 'backend'),
  r('GET', '/api/m/:id/p/chat/export', 'backend'),
  r('GET', '/api/m/:id/p/chat/events', 'backend'),

  // Terminal history.
  r('GET', '/api/m/:id/p/history', 'backend'),
  r('GET', '/api/m/:id/p/history/read', 'backend'),
  r('DELETE', '/api/m/:id/p/history', 'backend'),
  r('POST', '/api/m/:id/p/history/adopt', 'backend'),

  // AI assistant (backend) and local realtime speech dictation (UI-side built-in Hub).
  r('GET', '/api/p/ai/status', 'backend'),
  r('POST', '/api/p/ai/complete/warm', 'backend'),
  r('POST', '/api/p/ai/events', 'backend'),
  r('GET', '/api/p/ai/dictation/habits', 'backend'),
  r('POST', '/api/p/ai/dictation/habits', 'backend'),
  r('DELETE', '/api/p/ai/dictation/habits', 'backend'),
  r('DELETE', '/api/p/ai/dictation/habits/:id', 'backend'),
  r('GET', '/api/p/ai/stats', 'backend'),
  r('POST', '/api/p/ai/run', 'backend'),
  r('GET', '/api/p/ai/usage', 'backend'),
  r('GET', '/api/p/ai/cache', 'backend'),
  r('DELETE', '/api/p/ai/cache', 'backend'),
  r('GET', '/api/p/ai/models', 'backend'),
  r('POST', '/api/p/ai/models/:id/install', 'backend'),
  r('DELETE', '/api/p/ai/models/:id/install', 'backend'),
  r('DELETE', '/api/p/ai/models/:id', 'backend'),
  r('POST', '/api/p/ai/runtime/install', 'backend'),
  r('DELETE', '/api/p/ai/runtime/install', 'backend'),
  r('DELETE', '/api/p/ai/runtime', 'backend'),
  // Realtime speech runs on the client's local built-in Hub even in remote mode.
  r('GET', '/api/p/ai/speech/ws', 'ui', 'ws'),

  // Whiteboard (backend SQLite storage).
  r('GET', '/api/p/whiteboard/boards', 'backend'),
  r('POST', '/api/p/whiteboard/boards', 'backend'),
  r('GET', '/api/p/whiteboard/boards/:boardId', 'backend'),
  r('PUT', '/api/p/whiteboard/boards/:boardId', 'backend'),
  r('PUT', '/api/p/whiteboard/boards/:boardId/title', 'backend'),
  r('PUT', '/api/p/whiteboard/boards/:boardId/workspaces', 'backend'),
  r('DELETE', '/api/p/whiteboard/boards/:boardId', 'backend'),

  // Database viewer (external connections and machine-side SQLite).
  r('GET', '/api/p/databases/connections', 'backend'),
  r('POST', '/api/p/databases/connections', 'backend'),
  r('PATCH', '/api/p/databases/connections/:connId', 'backend'),
  r('DELETE', '/api/p/databases/connections/:connId', 'backend'),
  r('POST', '/api/p/databases/connections/:connId/test', 'backend'),
  r('DELETE', '/api/p/databases/connections/:connId/session', 'backend'),
  r('GET', '/api/p/databases/connections/:connId/schema', 'backend'),
  r('GET', '/api/p/databases/connections/:connId/rows', 'backend'),
  r('POST', '/api/p/databases/connections/:connId/rows', 'backend'),
  r('PATCH', '/api/p/databases/connections/:connId/rows', 'backend'),
  r('POST', '/api/p/databases/connections/:connId/rows/delete', 'backend'),
  r('POST', '/api/p/databases/connections/:connId/rows/delete-many', 'backend'),
  r('GET', '/api/m/:id/p/databases/sqlite/schema', 'backend'),
  r('GET', '/api/m/:id/p/databases/sqlite/rows', 'backend'),
  r('POST', '/api/m/:id/p/databases/sqlite/rows', 'backend'),
  r('PATCH', '/api/m/:id/p/databases/sqlite/rows', 'backend'),
  r('POST', '/api/m/:id/p/databases/sqlite/rows/delete', 'backend'),
  r('POST', '/api/m/:id/p/databases/sqlite/rows/delete-many', 'backend'),
  r('DELETE', '/api/m/:id/p/databases/sqlite/session', 'backend'),

  // Agent collaboration MCP, workspace toggles, approvals, messages, wake & managed config.
  r('GET', '/api/p/collab', 'backend'),
  r('POST', '/api/p/collab/mcp', 'backend'),
  r('GET', '/api/p/collab/workspaces', 'backend'),
  r('PUT', '/api/p/collab/workspaces/:node/:workspace', 'backend'),
  r('POST', '/api/p/collab/workspaces/:node/:workspace/stop', 'backend'),
  r('DELETE', '/api/p/collab/workspaces/:node/:workspace', 'backend'),
  r('GET', '/api/p/collab/sessions', 'backend'),
  r('POST', '/api/p/collab/sessions', 'backend'),
  r('DELETE', '/api/p/collab/sessions/:sessionId', 'backend'),
  r('POST', '/api/p/collab/openings/:id/done', 'backend'),
  r('PUT', '/api/p/collab/sessions/:sessionId/wake', 'backend'),
  r('POST', '/api/p/collab/sessions/:sessionId/resume', 'backend'),
  r('PUT', '/api/p/collab/sessions/:sessionId/permissions', 'backend'),
  r('GET', '/api/p/collab/approvals', 'backend'),
  r('POST', '/api/p/collab/approvals/:id', 'backend'),
  r('GET', '/api/p/collab/questions', 'backend'),
  r('POST', '/api/p/collab/questions/:id', 'backend'),
  r('GET', '/api/p/collab/messages/:sessionId', 'backend'),
  r('POST', '/api/p/collab/messages/:id/withdraw', 'backend'),
  r('GET', '/api/p/collab/config', 'backend'),
  r('POST', '/api/p/collab/config/save', 'backend'),
  r('POST', '/api/p/collab/config/file', 'backend'),
  r('POST', '/api/p/collab/config/folders', 'backend'),
  r('POST', '/api/p/collab/config/publish', 'backend'),
  r('POST', '/api/p/collab/config/activate', 'backend'),
  r('POST', '/api/p/collab/config/deactivate', 'backend'),
  r('DELETE', '/api/p/collab/config/releases/:version', 'backend'),
  r('GET', '/api/p/collab/browser/:viewId/status', 'backend'),
  r('POST', '/api/p/collab/browser/:viewId/takeover', 'backend'),
  r('POST', '/api/p/collab/browser/:viewId/reauthorize', 'backend'),
  r('GET', '/api/p/collab/desktop', 'backend', 'ws'),
];

/** Every WebSocket-capable endpoint (explicit WS upgrades and HTTP+WS proxies). */
export const WS_ENDPOINTS: readonly RouteOwnership[] = ROUTE_OWNERSHIP.filter((x) => x.kind === 'ws' || x.kind === 'proxy');

/** Every JSON message type (`t`) on the /ws and /api/ui/ws event channels. */
export const WS_EVENTS: readonly WsEventOwnership[] = [
  // /api/ui/ws (UI-side event channel).
  ev('ping', 'in', 'ui', '/api/ui/ws'),
  ev('pong', 'out', 'ui', '/api/ui/ws'),
  ev('ui.settings', 'out', 'ui', '/api/ui/ws'),
  ev('keybindings', 'out', 'ui', '/api/ui/ws'),
  ev('webApps', 'out', 'ui', '/api/ui/ws'),

  // /ws inbound (client -> backend).
  ev('ping', 'in', 'backend', '/ws'),
  ev('active', 'in', 'backend', '/ws'),
  ev('retry', 'in', 'backend', '/ws'),
  ev('stop', 'in', 'backend', '/ws'),
  ev('theme', 'in', 'backend', '/ws'),
  ev('download.watch', 'in', 'backend', '/ws'),
  ev('download.cancel', 'in', 'backend', '/ws'),
  ev('files.watch', 'in', 'backend', '/ws'),
  ev('git.watch', 'in', 'backend', '/ws'),

  // /ws outbound (hub -> client).
  ev('pong', 'out', 'backend', '/ws'),
  ev('access', 'out', 'backend', '/ws'),
  ev('machines', 'out', 'backend', '/ws'),
  ev('machine', 'out', 'backend', '/ws'),
  ev('agent', 'out', 'backend', '/ws'),
  ev('gui', 'out', 'backend', '/ws'),
  ev('download', 'out', 'backend', '/ws'),
  ev('bridge.send', 'out', 'backend', '/ws'),
  ev('bridge.download', 'out', 'backend', '/ws'),
  ev('bridge.focus', 'out', 'backend', '/ws'),
  ev('bridge.close', 'out', 'backend', '/ws'),
  ev('bridge.leave', 'out', 'backend', '/ws'),
  ev('plugin', 'out', 'backend', '/ws'),
  ev('settings', 'out', 'backend', '/ws'),
  // All-in-one desktop mirror; remote mode subscribes to /api/ui/ws directly.
  ev('keybindings', 'out', 'ui', '/ws'),
  ev('webApps', 'out', 'ui', '/ws'),
];

interface CompiledRoute {
  readonly rule: RouteOwnership;
  readonly pattern: RegExp;
  /** Lower tier matches first: 0 exact, 1 parameterized, 2 prefix wildcard. */
  readonly tier: number;
  readonly staticSegments: number;
}

function compilePattern(path: string): { pattern: RegExp; tier: number; staticSegments: number } {
  const segs = path.split('/').slice(1);
  let hasParam = false;
  let hasWildcard = false;
  let staticSegments = 0;
  const re = segs
    .map((s, i) => {
      if (s === '*') {
        hasWildcard = true;
        return i === segs.length - 1 ? '(?:/.*)?' : '/[^/]*';
      }
      if (s.startsWith(':')) {
        hasParam = true;
        return '/[^/]+';
      }
      staticSegments++;
      return '/' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const tier = hasWildcard ? 2 : hasParam ? 1 : 0;
  return { pattern: new RegExp(`^${re || '/'}$`), tier, staticSegments };
}

const COMPILED: readonly CompiledRoute[] = ROUTE_OWNERSHIP.map((rule) => ({
  rule,
  ...compilePattern(rule.path),
})).sort((a, b) => a.tier - b.tier || b.staticSegments - a.staticSegments);

const COMPILED_WS: readonly CompiledRoute[] = COMPILED.filter((c) => c.rule.kind === 'ws' || c.rule.kind === 'proxy');

function cleanPathname(pathname: string): string {
  const q = pathname.indexOf('?');
  const path = q >= 0 ? pathname.slice(0, q) : pathname;
  return path.startsWith('/') ? path : `/${path}`;
}

/** Matches an HTTP or WebSocket request (method, pathname) to its ownership rule;
 * undefined for a path no route of the hub serves. */
export function matchRoute(method: string, pathname: string): RouteOwnership | undefined {
  const m = method.toUpperCase();
  const path = cleanPathname(pathname);
  for (const c of COMPILED) {
    if (c.rule.method !== 'ALL' && c.rule.method !== m) continue;
    if (c.pattern.test(path)) return c.rule;
  }
  return undefined;
}

/** Whether a request is for the UI's static files, which the desktop shell
 * serves itself (the app shell index.html for client-side routes such as
 * `/`, `/window/tab` or `/m/:id/gui/:win`): a GET or HEAD outside `/api`
 * that no route of the hub takes, as given and with its percent-encoding
 * decoded once (as the hub's router decodes it, and fully). A HEAD is answered as its GET
 * by the hub, so it is matched as one. */
export function isShellAsset(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') return false;
  const hubs = (p: string) => {
    const path = cleanPathname(p);
    return path === '/api' || path.startsWith('/api/') || matchRoute('GET', path) !== undefined;
  };
  if (hubs(pathname)) return false;
  // Decoded as the router decodes (decodeURI keeps %2F) and fully: a
  // path any of them makes a route of is the hub's.
  for (const decode of [decodeURI, decodeURIComponent]) {
    let decoded: string;
    try {
      decoded = decode(pathname);
    } catch {
      return false;
    }
    if (hubs(decoded)) return false;
  }
  return true;
}

/** Which half of the hub serves an HTTP request (method, pathname). */
export function routeOwner(method: string, pathname: string): Owner | undefined {
  return matchRoute(method, pathname)?.owner;
}

/** Which half of the hub serves a WebSocket upgrade at pathname. */
export function wsEndpointOwner(pathname: string): Owner | undefined {
  const path = cleanPathname(pathname);
  for (const c of COMPILED_WS) {
    if (c.pattern.test(path)) return c.rule.owner;
  }
  return undefined;
}

/** Which half of the hub owns a /ws (or /api/ui/ws) event type. */
export function wsEventOwner(type: string, direction?: EventDirection, channel?: EventChannel): Owner | undefined {
  for (const e of WS_EVENTS) {
    if (e.type !== type) continue;
    if (direction && e.direction !== direction) continue;
    if (channel && e.channel !== channel) continue;
    return e.owner;
  }
  return undefined;
}

/** Routes belonging to one half of the hub (for desktop routing or spec/hub-api). */
export function routesByOwner(owner: Owner): readonly RouteOwnership[] {
  return ROUTE_OWNERSHIP.filter((x) => x.owner === owner);
}

/** /ws and /api/ui/ws events belonging to one half of the hub. */
export function wsEventsByOwner(owner: Owner): readonly WsEventOwnership[] {
  return WS_EVENTS.filter((x) => x.owner === owner);
}
