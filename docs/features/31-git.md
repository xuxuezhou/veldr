# 31 · Git

VS Code's Source Control and the Git Graph extension in one plugin, for the repository of the focused pane's directory on any machine: reviewing what coding agents changed, staging part of it, committing, and Git Graph's branch actions.

## Context

VS Code panes ([05](05-vscode-panes.md)) have Source Control and Git Graph, but code-server is slow to start and takes a pane's room; the plugin sidebar ([27](27-plugins.md)) and Monaco's diff editor ([28](28-file-explorer.md)) do the review lighter. git runs with the user's permissions, as in a terminal, from requests a browser page makes; [SECURITY.md](../../SECURITY.md) ("Git from the browser") lists the guardrails.

## Decisions

### The user's git, with argument vectors of our own

- Every action runs the machine's `git`, whose hooks, credential helpers, worktrees and configuration the user's terminals use. Rejected: go-git or libgit2, another git with its own gaps in exactly those.
- The machine side builds each argument vector itself: no shell, no option from the request, revisions, ref names and remotes checked (`machine/check.ts`), paths after `--` as `:(literal)` pathspecs. Rejected: a generic "run git with these arguments" route, since options such as `--upload-pack`, `-c` or `--exec` run programs; and `GIT_LITERAL_PATHSPECS`, which hooks would inherit.
- The environment drops the `GIT_*` variables (except ssh's and the author's and committer's) and askpass, so nothing points git at another repository, configuration or program (`machine/run.ts`).

### No credentials in the UI

git runs without a terminal and with `GIT_TERMINAL_PROMPT=0`, so an action that needs credentials fails with `auth_required` and the UI says to run it in a terminal, where git can ask. Rejected: credentials typed into the UI, which would cross the hub.

### Reads run nothing the repository configures

Reads take no optional locks and run no file system monitor, textconv, external diff or maintenance; clean filters still run, as with a shell prompt's `git status`. This holds for a viewer's reads too. A fetch runs programs the repository's configuration names, so `git.autoFetch` is off by default and Sync, Pull, Push and Fetch never pick a remote silently.

### What cannot be taken back asks

Force push, aborting a merge, rebase, cherry-pick or revert, and rebasing onto another branch ask whatever `git.confirmSync` says; that setting covers only Pull, Push and Sync. Stage All names the changed paths when there are conflicts, so staging never marks a conflict resolved. Discarding asks.

### Writes never overwrite what changed meanwhile

The diff's working-tree side saves through the file explorer's write with the size and time `blob` returned, so a file changed meanwhile is never overwritten; a selected range becomes a patch applied only if the file is unchanged.

### Followed by push, not by polling every repository

The hub follows the union of the repositories its pages show through one `watchStream` per machine, opened with the first and closed with the last (`watch.ts`). Rejected: watchers for every repository on a machine, which waste handles on trees nobody looks at. Where the stream cannot follow a tree (network mounts, Linux trees past the directory budget, a node without `watchStream`) the page polls instead.

### Diff gutter actions are Monaco's

Stage and Unstage of a change sit in Monaco's own diff gutter beside its Revert, as VS Code places them, through Monaco's menu registry (`web/src/plugins/monaco.ts`). Rejected: widgets of the pane's own, which would sit elsewhere and clash with the AI review's chips and glyphs.

### The graph's lanes are computed in the browser

Filters and pages change there, so lanes are a pure function of the page's commits (`graph.ts`).

### Review queue

A personal checklist of what landed on the current branch, hunk by hunk: each hunk of its history from HEAD back is Unreviewed or Reviewed, moved with a key or a sideways swipe, with Undo.

- **A mark names the hunk, not its commit**: machine, repository, path and the hunk's content hash, the identity the AI Assistant's reviews use (`web/src/lib/hunks.ts`). A change checked before a rebase, an amend or a cherry-pick stays checked in its new commit, and the same change in two commits is checked once. Rejected: commit and hunk as the key, which every rebase of a working branch would throw away. The commit and the time are kept only to show.
- **Marks are the hub's, per user**, in its shared database, so every device of that hub sees the same checklist and each person has their own. Rejected: the browser's storage, which one device keeps; and the repository (a file, git notes), which would show in the user's tree and history and reach others on push. Another device sees new marks when it opens or refreshes the queue; marks are not pushed live, since one person works through the list on one screen at a time.
- **Merge commits are left out**: what a merge brings is its parents' commits, already in the list; its own diff against the first parent would list those changes twice.
- **One sentence per hunk is the AI Assistant's**, a brief variant of its review ([43](43-ai-assistant.md#reviews-and-their-cache)), asked only for rows that come into view and from the cache first, since a branch's history has thousands of hunks. Without the assistant the queue works and each row says how to turn it on. The Git plugin reaches the sentence through a hook the AI plugin registers, never by importing it ([27](27-plugins.md)).
- **A swipe is a sideways wheel stroke without a modifier** over a row; with Cmd or Alt held it is the app's tab and sidebar swipe (`web/src/swipe.ts`). A stroke keeps the axis it started on, so scrolling down the list never moves a row, and the trackpad's momentum after a move moves nothing more.
- **Reads per commit are bounded** in files, hunks and bytes; binary and oversized files and the files past the bounds stay in the list as notes, so a commit shown as reviewed never hides what nobody read.

### Non-goals

Interactive rebase, three-way conflict resolution, submodule management, blame.

## Invariants

- No run of git takes an option, a program or a configuration from the request.
- `blob` and `raw` refuse the hub's own state files on its host, as the file routes do (`features/files/guard.ts`), and `raw` is served with `nosniff` and a sandboxing CSP.
- A failed read (machine offline, busy, timeout) is never remembered as "no repository" (`web/src/plugins/git/state.ts`).
- Nodes of earlier releases answer `watchStream`, `repos` and `summaries` with `bad_params` "unknown action"; the UI then polls, and watches collapsed nested repositories instead of counting them.
- A review mark is read, written and removed only for the user who calls (`hub.ts`), and a viewer below `operate` cannot change marks.
- A change to the hunk identity rule of `web/src/lib/hunks.ts` orphans every review mark as well as the AI Assistant's cache.
