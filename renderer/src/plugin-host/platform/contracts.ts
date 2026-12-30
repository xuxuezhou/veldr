import type { PluginView } from '../../core/layout';
// Canonical cross-plugin ServiceToken contracts.
// Strictly type-only imports plus token declarations: ZERO imports from
// any plugin directory (../git, ../files, ../ai, ../databases, ../chat, etc.).
import type { ComponentType, ReactNode } from 'react';
import type * as MonacoNs from 'monaco-editor';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import type { ReviewHunk } from '../../lib/hunks';
import type { WorkingCopy } from '../../core/workingCopy';
import type { DocKey } from '../../lib/docViewState';
import type { FileVersion, RemoteFile, UploadOptions } from '../../lib/files';
import type { ScrollLink } from '../../lib/scrollLink';
import type { ServiceToken } from './services';

// The contract names the provider. Consumers must not guess ownership by
// parsing a dotted service id or duplicating the plugin id at call sites.
export function pluginService<T>(pluginId: string, name?: string): ServiceToken<T> {
  return Object.freeze({ pluginId, id: name ? pluginId + '.' + name : pluginId });
}

/** Minimal read-only reactive store interface satisfied by Zustand stores. */
export interface ReadonlyServiceStore<T> {
  (): T;
  <U>(selector: (state: T) => U): U;
  getState(): T;
  subscribe(listener: (state: T, prevState: T) => void): () => void;
}

// A shared layout names browser panes by ID. Only the local Web Apps
// provider can resolve a named app to its address or profile.
export const BROWSER_PLUGIN = 'browser';
export const BROWSER_VIEW = 'page';
export interface WebProfile {
  id: string;
  name: string;
  color: string;
}
export const BrowserFramesService = pluginService<{ title(machine: string, id: string): string | undefined }>(BROWSER_PLUGIN, 'frames');
export const WebAppsService = pluginService<{
  store: ReadonlyServiceStore<{
    profiles: readonly WebProfile[];
    loaded: boolean;
    deletedProfiles: Readonly<Record<string, true>>;
  }>;
  app(id: string): { id: string; name: string; url: string } | undefined;
  icon(id: string): ComponentType<{ className?: string }>;
  subscribe(fn: () => void): () => void;
  profile(id?: string): WebProfile | undefined;
  profileId(view: PluginView): string | undefined;
  profileField(view: PluginView, next: string | undefined): string | undefined;
  deleted(id: string): void;
  clear(id: string, name: string): Promise<boolean>;
  manage(app?: string): void;
}>('webapps', 'catalog');

// ---- TransfersService ----

export type UploadSource = File | RemoteFile;

/** An upload into a place chosen on the machine (the file explorer's
 * folders): a file, or a folder whose files go one after the other and
 * show as one upload. */
export interface PlacedUpload {
  /** The file's or the folder's name. */
  name: string;
  /** The folder it goes into. */
  dir: string;
  files: ReadonlyArray<Pick<UploadSource, 'name' | 'size'>>;
  /** Sends files[k]; resolves with where it landed. */
  send(k: number, opts: UploadOptions): Promise<string>;
  /** Where a folder is once its files arrived (else the last file's path). */
  path?: string;
}

export interface TransfersApi {
  canDownload(m: string): boolean;
  startDownload(m: string, paths: string[]): string | undefined;
  downloadPath(m: string, path: string): Promise<void>;
  uploadFiles(m: string, files: readonly UploadSource[], dir?: string): Promise<Array<string | undefined>>;
  uploadPasted(m: string, files: File[]): Promise<string | undefined>;
  uploadPlaced(m: string, items: PlacedUpload[]): Promise<Array<string | undefined>>;
  showTransferPanel(): void;
}

export const TransfersService = pluginService<TransfersApi>('transfers', 'actions');

// ---- FileDecorationsService ----

export interface FileDecoration {
  /** A CSS color for the entry name (e.g. a design token CSS variable). */
  color?: string;
  /** Short status badge shown at the row's end (1-2 characters). */
  badge?: string;
  tooltip?: string;
}

export type DecorationProvider = (m: string, dir: string) => Record<string, FileDecoration> | undefined;

export interface ShownDirsState {
  m?: string;
  dirs: readonly string[];
}

export interface DecorationVersionState {
  v: number;
}

export interface FileTreeOptions {
  hidden: boolean;
  exclude?: readonly string[];
}

export interface FileDecorationsApi {
  registerProvider(provider: DecorationProvider): () => void;
  refresh(): void;
  onExplorerRefresh(fn: () => void): () => void;
  useShownDirs: ReadonlyServiceStore<ShownDirsState>;
  useDecorationVersion: ReadonlyServiceStore<DecorationVersionState>;
  isExcluded(patterns: readonly string[] | undefined, name: string): boolean;
  /** Optional explorer tree metadata used by decoration providers. */
  getTreeOptions?(): FileTreeOptions;
  onTreeOptionsChange?(fn: (next: FileTreeOptions, prev: FileTreeOptions) => void): () => void;
  listedNames?(m: string, dir: string): readonly string[];
  /** Settled file/directory change notifications observed on any machine. */
  onFileActivity?(fn: (m: string, path: string, exists: boolean) => void): () => void;
}

export const FileDecorationsService = pluginService<FileDecorationsApi>('files', 'decorations');

// ---- QuickDiffService ----

export interface QuickDiffProvider {
  follow(m: string, path: string): () => void;
  original(m: string, path: string): Promise<string | undefined>;
  openChanges?(m: string, path: string): void;
}

export interface QuickDiffApi {
  registerProvider(provider: QuickDiffProvider): () => void;
}

export const QuickDiffService = pluginService<QuickDiffApi>('files', 'quickDiff');

// UTF-16 offsets into the current buffer, including its actual line endings.
export interface EditorSnapshot {
  readonly machine: string;
  readonly path: string;
  readonly pane: string;
  readonly version: number;
  readonly readOnly: boolean;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}
export interface EditorInput {
  readonly text: string;
  valid(): boolean;
  subscribe(onChanged: () => void): () => void;
}

/** Directory of an editor captured during this service activation.
 * It grants no disk access or permission to modify other buffers. */
export interface EditorProject {
  readonly machine: string;
  readonly root: string;
}

export interface FileEditorApi {
  captureProject(snapshot: EditorSnapshot): EditorProject | undefined;
  /** A retained input in the current project. No disk read or other
   * machine lookup. The focused editor must belong to the supplied root. */
  projectInput(snapshot: EditorSnapshot, relative: string, project?: EditorProject): EditorInput | undefined;
  /** One-shot handoff when a disk-only project input gains an editor.
   * A captured project may span tabs. Dispose with the project. */
  onProjectInput(snapshot: EditorSnapshot, relative: string, opened: (input: EditorInput) => void, project?: EditorProject): () => void;
  currentVersion(snapshot: EditorSnapshot, project?: EditorProject): boolean;
  current(): EditorSnapshot | undefined;
  subscribe(listener: (event: 'focus' | 'content' | 'selection' | 'saved') => void): () => void;
  replace(snapshot: EditorSnapshot, start: number, end: number, text: string): boolean;
  reveal(snapshot: EditorSnapshot, line: number): boolean;
  save(snapshot: EditorSnapshot): Promise<boolean>;
}
export const FileEditorService = pluginService<FileEditorApi>('files', 'editor');

// ---- FileExplorerService ----

export interface OpenEditorOptions {
  preview?: boolean;
  side?: boolean;
  line?: number;
  col?: number;
  endLine?: number;
  endCol?: number;
  from?: string;
  focus?: boolean;
  /** Target workspace id (overrides originOf(from)); mirrors openView. */
  workspace?: string;
  /** Whether to select/focus the target tab (false opens behind). */
  select?: boolean;
}

export interface FileMenuOptions {
  isDir?(p: string): boolean;
  root?: string;
  el?: HTMLElement | null;
  reveal?: boolean;
  /** When true, omits the top-level "Open" item (for menus that supply their own open action). */
  omitOpen?: boolean;
}

export interface FileStatEntry extends FileVersion {
  path: string;
  exists: boolean;
  is_dir?: boolean;
  error?: string;
}

export interface FileExplorerApi {
  fileMenuEntries(m: string, paths: readonly string[], opts?: FileMenuOptions): MenuEntry[];
  copyText(text: string): Promise<void>;
  stat(m: string, paths: string[]): Promise<FileStatEntry[]>;
  /** Publish a verified file baseline for the submitted revision. Later edits stay dirty. */
  saveAs(copy: WorkingCopy): Promise<boolean>;
  saveCopy(copy: WorkingCopy, path: string, force: boolean | 'recreate'): Promise<boolean>;
  /** Optional error classification helpers for callers writing files. */
  errorText?(err: unknown): string;
  isConflictError?(err: unknown): err is Error & { current: FileStatEntry };
  isPartialWriteError?(err: unknown): boolean;
}

export const FileExplorerService = pluginService<FileExplorerApi>('files', 'explorer');

// ---- GitRepoService ----

export type GitDiffMode = 'worktree' | 'staged' | 'commit' | 'compare';

export interface GitDiffView {
  repo: string;
  path: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  orig?: string;
  parent?: number;
  untracked?: boolean;
}

export interface GitBlob {
  exists: boolean;
  binary?: boolean;
  tooLarge?: boolean;
  text: string;
  size: number;
}

export interface GitRepoApi {
  getRepoBranch(m: string, root: string): string | undefined;
  watchRepoBranch(m: string, root: string, onChange: () => void): () => void;
  getReposOf(m: string, dir: string): { roots?: string[]; error?: string };
  watchReposOf(m: string, dir: string, onChange: () => void): () => void;
  openDiff(m: string, view: GitDiffView, from?: string, opts?: { own?: boolean; beside?: boolean }): void | Promise<unknown>;
  /** Read the same revisions, rename and conflict fallback that openDiff shows. */
  readDiff(m: string, view: GitDiffView, signal: AbortSignal, maxBytes: number): Promise<{ left: GitBlob; right: GitBlob }>;
}

export const GitRepoService = pluginService<GitRepoApi>('git', 'repo');

// ---- GitAiHooksService ----

export interface GitCommitActionProps {
  machine: string;
  repo: string;
  stagedCount: number;
  stagedFingerprint: string;
  draft: string;
  amend: boolean;
  busy: boolean;
  onApplyDraft: (text: string) => void;
  /** Places the action's button (in the commit row, which stays one line)
   * and its notes (an error, a notice, a result kept apart; below the row).
   * Without it they follow each other. */
  layout?: (button: ReactNode, notes: ReactNode) => ReactNode;
}

export interface GitDiffReviewContext extends GitDiffView {
  machine: string;
  pane?: string;
  binary: boolean;
  tooLarge: boolean;
  ready: boolean;
  inline: boolean;
  fold: boolean;
  leftText: string;
  rightText: string;
  monaco?: typeof MonacoNs;
  editor?: MonacoNs.editor.IStandaloneDiffEditor;
  diffVersion: number;
}

export type GitBatchTarget = { machine: string; repo: string } & (
  | { mode: 'staged' | 'worktree'; rev?: never; rev2?: never; parent?: never }
  | { mode: 'commit'; rev: string; rev2?: never; parent?: number }
  | { mode: 'compare'; rev: string; rev2: string; parent?: never }
);

export type GitBatchReviewProps = GitBatchTarget & {
  files: ReadonlyArray<{ path: string; orig?: string; binary?: boolean; untracked?: boolean; submodule?: boolean }>;
};

/** A hunk of Git's review queue whose one-sentence summary the AI plugin
 * writes (hunkSummary): the commit it was found in and its file's path. */
export interface GitHunkSummaryProps {
  machine: string;
  repo: string;
  rev: string;
  path: string;
  hunk: ReviewHunk;
}

export interface DiffJumpTarget {
  machine: string;
  repo: string;
  path: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  startLine: number;
  hunkId?: string;
  contentHash?: string;
}

export interface GitAiHooksState {
  commitAction?: ComponentType<GitCommitActionProps>;
  diffToolbarAction?: ComponentType<{ ctx: GitDiffReviewContext }>;
  diffOverlay?: ComponentType<{ ctx: GitDiffReviewContext }>;
  batchReviewAction?: ComponentType<GitBatchReviewProps>;
  /** The review queue's sentence of a hunk: why it was made, what it does. */
  hunkSummary?: ComponentType<GitHunkSummaryProps>;
  pendingJump?: DiffJumpTarget;
}

export interface DiffJumpMatch {
  machine: string;
  repo: string;
  path: string;
  mode: string;
  rev?: string;
  rev2?: string;
}

export interface GitAiHooksApi {
  register(hooks: Omit<GitAiHooksState, 'pendingJump'>): () => void;
  useHooks: ReadonlyServiceStore<GitAiHooksState>;
  requestDiffJump(target: DiffJumpTarget): void;
  consumeDiffJump(match: DiffJumpMatch): DiffJumpTarget | undefined;
}

export const GitAiHooksService = pluginService<GitAiHooksApi>('git', 'aiHooks');

// ---- DatabasesService ----

export interface DatabasesApi {
  openDatabaseTab(m: string, opts?: { connId?: string; path?: string }): Promise<string | undefined>;
  showSqliteInPane(m: string, pane: string, source: { plugin: string; kind: string; path: string }): void;
  hasSqliteExtension(path: string): boolean;
  hasSqliteHeader(bytes: Uint8Array): boolean;
  sniffSqliteFile(m: string, path: string, signal?: AbortSignal): Promise<boolean>;
}

export const DatabasesService = pluginService<DatabasesApi>('databases');

// ---- SearchService ----

export interface SearchApi {
  /** Find in Folder: Project Search shown, searching dir of machine m. */
  findInFolder(m: string, dir: string): void;
}

export const SearchService = pluginService<SearchApi>('search');

// ---- ChatImportService ----

export interface ChatImportTarget {
  kind: string;
  session: string;
  cwd: string;
  chat?: string;
}

export interface ChatImportApi {
  importSession(m: string, target: ChatImportTarget, from?: string): Promise<string | undefined>;
}

export const ChatImportService = pluginService<ChatImportApi>('chat', 'import');

// ---- CollabLinkService ----

/** A chat pane, for what Agent Collaboration says of it in its header. */
export interface CollabChatIndicatorProps {
  m: string;
  chat: string;
  /** The pane's key (view:<id>): where the chat is shown. */
  pane: string;
}

export interface CollabLinkApi {
  /** Whether the chat's agent has its collaboration MCP server, and what it
   * reaches through it; draws nothing for a chat that does not collaborate. */
  ChatIndicator: ComponentType<CollabChatIndicatorProps>;
  /** A browser pane's notice of the agents (under its address): an agent
   * drives its page (Take Over, Stop), or the user took it over (Give
   * Back); nothing otherwise. viewId is the pane's `<machine>|<pane id>`. */
  BrowserAgentNotice?: ComponentType<{ viewId: string }>;
  /** Returns the takeover session id if `chat` was superseded by a handover. */
  getChatSupersededBy?(m: string, chat: string): string | undefined;
  /** Subscribes to supersession updates (for useSyncExternalStore consumers). */
  subscribeChatSuperseded?(onChange: () => void): () => void;
}

export const CollabLinkService = pluginService<CollabLinkApi>('collab', 'link');

// ---- PdfViewerService ----

/** A PDF to show: its bytes (blob) or, for a file too large to keep, its
 * URL, read with range requests. */
/** One-based page and PDF user-space coordinates (before crop, rotation
 * and zoom). Version ties a point to exactly one document build. */
export interface PdfPoint {
  version: string;
  page: number;
  x: number;
  y: number;
}

export interface PdfViewerProps {
  /** Change the target to navigate. Clearing it removes the highlight. */
  target?: PdfPoint & {
    width?: number;
    height?: number;
    /** A new request repeats the jump even at identical coordinates. */
    request?: number;
    /** Starts when the page can display the mark. Omit to keep it until cleared. */
    highlightMs?: number;
  };
  onPoint?: (point: PdfPoint) => void;
  blob?: Blob;
  url?: string;
  /** Changes when the file does: the new version takes the old one's place. */
  version?: string;
  title: string;
  /** Whether the hosting pane is currently visible (false while kept hidden
   * in an inactive tab or behind Settings). Defaults to true. */
  shown?: boolean;
  /** The views it scrolls with (the Git diff's two versions). */
  scroll?: ScrollLink;
  /** Where the reader's place (page, zoom, scroll) is kept, if anywhere. */
  storageKey?: DocKey;
  /** Explicit opt-out from reading-position persistence (e.g. Git binary diffs). */
  persist?: boolean;
  /** The file's own entries (Download, Copy Path, Reveal…), after the
   * document's in its context menu. */
  menu?: () => MenuEntry[];
}

export interface PdfViewerApi {
  PdfView: ComponentType<PdfViewerProps>;
}

export const PdfViewerService = pluginService<PdfViewerApi>('pdf', 'viewer');

// ---- CodeEditorService ----

export interface CodeEditorApi {
  readonly icon: ComponentType<{ className?: string }>;
  /** Localized "Open in VS Code" label for toolbar buttons (e.g. PreviewPane). */
  readonly openLabel: string;
  openFolder(m: string, folder?: string): Promise<void>;
  openFile(m: string, path: string, opts?: { line?: number; col?: number; from?: string }): Promise<void>;
  openDiff(m: string, folder?: string, from?: string): Promise<void>;
  openGitGraph(m: string, folder?: string, from?: string): Promise<void>;
  reloadPane(m: string, id: string): void;
  stopServer(m: string): Promise<void>;
}

export const CodeEditorService = pluginService<CodeEditorApi>('vscode', 'editor');

// ---- WorkspaceEnvService ----

export interface EnvInjectionNotice {
  locked?: boolean;
  corrupt?: boolean;
  logFailed?: boolean;
  missing?: readonly string[];
}

export interface WorkspaceEnvApi {
  /** Surfaces a backend-reported env injection notice using the owning plugin's
   * localized copy and panel action. */
  reportInjectionResult(result: EnvInjectionNotice): void;
}

export const WorkspaceEnvService = pluginService<WorkspaceEnvApi>('vault', 'workspaceEnv');

// ---- FileOpenerService ----

export interface FileOpenerApi {
  /** Opens a file in the editor pane immediately (synchronous layout mutation;
   * EditorPane chunk loads lazily inside the opened pane). */
  openEditor(m: string, path: string, opts?: OpenEditorOptions): Promise<string>;
  /** Opens multiple files as kept editor tabs. */
  openFiles(m: string, paths: readonly string[]): Promise<void>;
  /** Checks via lightweight stat whether path is a directory; if so, opens the
   * Files panel and lazily reveals+expands it, returning true. Returns false
   * immediately for files or errors without loading the explorer UI. */
  openFolder(m: string, path: string, current?: () => boolean): Promise<boolean>;
  /** Shows the Files panel immediately and lazily expands/selects path. */
  revealInExplorer(m: string, path: string): void;
  /** Shows the Files panel immediately and lazily roots it at dir. */
  openFolderInExplorer(m: string, dir: string): void;
  /** Checks once per machine whether system file manager reveal is available. */
  loadRevealable(m: string | undefined): void;
  useRevealable: ReadonlyServiceStore<Record<string, boolean>>;
  /** Opens path in Finder / system file manager on the hub host. */
  revealInSystem(m: string, path: string): Promise<void>;
  /** Builds file-path context menu entries eagerly without requiring FileExplorerService to load first. */
  fileMenuEntries?(m: string, paths: readonly string[], opts?: FileMenuOptions): MenuEntry[];
}

export const FileOpenerService = pluginService<FileOpenerApi>('files', 'opener');

// ---- FileWatchService ----

export interface FollowedFileState extends FileVersion {
  exists: boolean;
  /** Directory changes observed inside the watched path. */
  rev?: number;
}

export interface FileWatchOptions {
  notifyGone?: boolean;
  /** Prioritize the watch as a directory, below open documents. */
  dir?: boolean;
  /** Deliver polled changes without waiting for a second observation. */
  immediateOnPoll?: boolean;
}

export interface FileWatchApi {
  /** Window-wide read counts, without path or machine identifiers. */
  readCounts?(): Record<
    'directory' | 'filter' | 'editor' | 'poll' | 'confirmation' | 'oldestMs' | 'completed' | 'cancelled' | 'failed',
    number
  >;
  followFile(m: string, path: string, listener?: (s: FollowedFileState) => void, opts?: FileWatchOptions): () => void;
  useFileGone(m: string, path: string): boolean;
  /** Localized gone annotation (e.g. "deleted") when gone, else undefined. */
  useFileGoneLabel(m: string, path: string): string | undefined;
  /** Non-hook reactive accessors so consumers can subscribe safely via
   * useSyncExternalStore while FileWatchService loads lazily or is disabled. */
  getFileGoneLabel?(m: string, path: string): string | undefined;
  subscribeFileGone?(m: string, path: string, onChange: () => void): () => void;
}

export const FileWatchService = pluginService<FileWatchApi>('files', 'watch');

// ---- OutputService ----

export interface OutputLogEntry {
  readonly channel?: string;
  readonly level?: 'info' | 'warn' | 'error';
  readonly code?: string;
  readonly pluginId?: string;
  readonly machineId?: string;
  readonly message: string;
  readonly detail?: string;
}

export interface OutputApi {
  /** Opens the Output panel (in its placed location, bottom dock by default), optionally selecting a channel. */
  open(channel?: string): void;
  /** Records a redacted diagnostic entry into the local UI output stream. */
  log(entry: OutputLogEntry): void;
}

export const OutputService = pluginService<OutputApi>('output', 'diagnostics');

// ---- UnpricedModelsService ----

export interface UnpricedModelsState {
  /** Bare model identifiers without a provider prefix (matching `pricing.prices` prefixes). */
  readonly models: readonly string[];
}

export interface UnpricedModelsApi {
  readonly useUnpriced: ReadonlyServiceStore<UnpricedModelsState>;
}

export const UnpricedModelsService = pluginService<UnpricedModelsApi>('usage', 'unpricedModels');
