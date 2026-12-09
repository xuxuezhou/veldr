// Canonical cross-plugin ServiceToken contracts.
// Strictly type-only imports plus createServiceToken() calls: ZERO imports from
// any plugin directory (../git, ../files, ../ai, ../databases, ../chat, etc.).
import type { ComponentType } from 'react';
import type * as MonacoNs from 'monaco-editor';
import type { MenuEntry } from '../../contextMenu';
import type { ReviewHunk } from '../../lib/hunks';
import type { LineChange } from '../../lib/lineDiff';
import { createServiceToken } from './services';

export type { LineChange };

/** Minimal read-only reactive store interface satisfied by Zustand stores. */
export interface ReadonlyServiceStore<T> {
  (): T;
  <U>(selector: (state: T) => U): U;
  getState(): T;
  subscribe(listener: (state: T, prevState: T) => void): () => void;
}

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
  setTreeNote(id: string, text: string | undefined): void;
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

export const FileDecorationsService = createServiceToken<FileDecorationsApi>('files.decorations');

// ---- QuickDiffService ----

export interface QuickDiffProvider {
  follow(m: string, path: string): () => void;
  original(m: string, path: string): Promise<string | undefined>;
  openChanges?(m: string, path: string): void;
}

export interface QuickDiffApi {
  registerProvider(provider: QuickDiffProvider): () => void;
  lineChanges(base: string, text: string): LineChange[];
  quickDiff(): QuickDiffProvider | undefined;
  /** Optional diff utility helpers shared with AI diff review. */
  matchLines?(a: readonly string[], b: readonly string[], maxD?: number): Int32Array | undefined;
  hasBinaryNul?(s: string): boolean;
  isDiffSafeText?(s: string): boolean;
  maxDiffBytes?: number;
}

export const QuickDiffService = createServiceToken<QuickDiffApi>('files.quickDiff');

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
}

export interface FileMenuOptions {
  isDir?(p: string): boolean;
  root?: string;
  el?: HTMLElement | null;
  reveal?: boolean;
}

export interface FileStatEntry {
  path: string;
  exists: boolean;
  is_dir?: boolean;
  size: number;
  mtime: number;
  error?: string;
}

export interface FileWriteResult {
  paths?: string[];
  entry?: FileStatEntry;
  failed?: Record<string, string>;
}

export type FileWriteExpect = { mtime: number; size: number } | 'new' | 'force';

export interface FileExplorerApi {
  openEditor(m: string, path: string, opts?: OpenEditorOptions): void | Promise<unknown>;
  openFiles(m: string, paths: readonly string[]): Promise<void>;
  reveal(m: string, path: string): void;
  revealInExplorer(m: string, path: string): void;
  openFolderInExplorer?(m: string, dir: string): void;
  revealInSystem(m: string, path: string): Promise<void>;
  loadRevealable(m: string | undefined): void;
  useRevealable: ReadonlyServiceStore<Record<string, boolean>>;
  fileMenuEntries(m: string, paths: readonly string[], opts?: FileMenuOptions): MenuEntry[];
  followedDir(): string | undefined;
  recentDirectory(): string | undefined;
  copyText(text: string): Promise<void>;
  stat(m: string, paths: string[]): Promise<FileStatEntry[]>;
  write(m: string, path: string, text: string, expect: FileWriteExpect): Promise<FileWriteResult>;
  /** Optional error classification helpers for callers writing files. */
  errorText?(err: unknown): string;
  isConflictError?(err: unknown): err is Error & { current: FileStatEntry };
  isPartialWriteError?(err: unknown): boolean;
  /** Follows external changes of a path on machine m (watches + fallback stat). */
  followFile?(
    m: string,
    path: string,
    listener?: (s: { exists: boolean; size: number; mtime: number; rev?: number }) => void,
    opts?: { notifyGone?: boolean; dir?: boolean; immediateOnPoll?: boolean },
  ): () => void;
  useFileGone?(m: string, path: string): boolean;
}

export const FileExplorerService = createServiceToken<FileExplorerApi>('files.explorer');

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

export type GitBlobSource = 'worktree' | 'index' | 'head' | string;

export interface GitBlob {
  exists: boolean;
  binary?: boolean;
  tooLarge?: boolean;
  text: string;
  size: number;
  mtime?: number;
  digest?: string;
  submodule?: boolean;
  commit?: string;
}

export interface GitDiffStat {
  worktree: Record<string, [number, number]>;
  staged: Record<string, [number, number]>;
  worktreeBinary?: string[];
  stagedBinary?: string[];
}

export interface GitRepoApi {
  useRepoBranch(m: string | undefined, root: string | undefined): string | undefined;
  useReposOf(m: string | undefined, dir: string | undefined): { roots?: string[]; error?: string };
  /** Non-hook reactive accessors so consumers can subscribe safely via
   * useSyncExternalStore while Git loads lazily or is disabled/suspended. */
  getRepoBranch?(m: string, root: string): string | undefined;
  watchRepoBranch?(m: string, root: string, onChange: () => void): () => void;
  getReposOf?(m: string, dir: string): { roots?: string[]; error?: string };
  watchReposOf?(m: string, dir: string, onChange: () => void): () => void;
  openDiff(m: string, view: GitDiffView, from?: string, opts?: { own?: boolean; beside?: boolean }): void | Promise<unknown>;
  readBlob(
    m: string,
    repo: string,
    path: string,
    source: GitBlobSource,
    parent?: number,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<GitBlob>;
  diffStat(m: string, repo: string, opts?: { stagedOnly?: boolean; signal?: AbortSignal }): Promise<GitDiffStat>;
}

export const GitRepoService = createServiceToken<GitRepoApi>('git.repo');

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
}

export interface GitDiffReviewContext {
  machine: string;
  pane?: string;
  repo: string;
  path: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  orig?: string;
  parent?: number;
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

export interface GitBatchReviewProps {
  machine: string;
  repo: string;
  mode: GitDiffMode;
  rev?: string;
  rev2?: string;
  parent?: number;
  files: ReadonlyArray<{ path: string; orig?: string; binary?: boolean; untracked?: boolean; submodule?: boolean }>;
}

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
  nonce: number;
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
  requestDiffJump(target: Omit<DiffJumpTarget, 'nonce'>): void;
  consumeDiffJump(match: DiffJumpMatch): DiffJumpTarget | undefined;
}

export const GitAiHooksService = createServiceToken<GitAiHooksApi>('git.aiHooks');

// ---- DatabasesService ----

export interface DatabasesApi {
  openDatabaseTab(m: string, opts?: { connId?: string; path?: string }): Promise<string | undefined>;
  showSqliteInPane(m: string, pane: string, path: string): void;
  hasSqliteExtension(path: string): boolean;
  hasSqliteHeader(bytes: Uint8Array): boolean;
  sniffSqliteFile(m: string, path: string, signal?: AbortSignal): Promise<boolean>;
}

export const DatabasesService = createServiceToken<DatabasesApi>('databases');

// ---- SearchService ----

export interface SearchApi {
  /** Find in Folder: Project Search shown, searching dir of machine m. */
  findInFolder(m: string, dir: string): void;
}

export const SearchService = createServiceToken<SearchApi>('search');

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

export const ChatImportService = createServiceToken<ChatImportApi>('chat.import');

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
  /** Toolbar button shown in a browser pane whose page the user took over,
   * handing control back to agents without switching to the Collab panel. */
  BrowserTakeoverButton?: ComponentType<{ viewId: string }>;
}

export const CollabLinkService = createServiceToken<CollabLinkApi>('collab.link');
