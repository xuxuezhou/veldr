# 31 · Git

The Git plugin works on the machine where the repository lives. The [security boundaries](../../SECURITY.md) also apply to read operations.

## Running Git

Use the machine's Git so worktrees, hooks, clean filters and credential helpers behave as they do in the user's terminal. A second implementation of Git would have to match that behavior for every repository.

The node builds argument vectors from specific operations. A general Git command or a caller-controlled option could run programs. Keep revisions, refs and remotes separate from options. Use literal pathspecs after `--` because a filename can contain pathspec syntax. Setting a global literal-pathspec variable would also affect hooks. Remove environment overrides that could redirect Git to another repository or configuration.

Never relay an interactive credential prompt through the hub. If the credential helper cannot authenticate unattended, the user can run Git in a terminal. Fetch can run programs selected by the repository, so automatic fetch requires opt-in. Never silently choose a remote.

Read operations avoid optional locks, configured filesystem monitors, external diffs, text conversion and maintenance. A status read may still run a configured clean filter. Blob reads and index writes must protect the hub's state files just as the file service does. An index edit needs write access to the corresponding working-tree path. Serve raw content with a sandboxing policy and MIME sniffing disabled.

## Following a repository

A repository selected by the user pins that panel. An unpinned panel follows the focused pane. A command with an explicit target keeps that target. Otherwise a repository command uses the last active visible Git panel, then the focused pane's directory. Never use another workspace's last selection to fill a missing answer.

The panel, chat, explorer and editor can observe one directory at the same time. They share a lookup and retry schedule. Closing one view must leave other readers intact. Only the last reader can cancel their shared request. A timeout or offline machine says nothing about membership. A confirmed absence is useful briefly, but creating a repository must invalidate it.

A branch label and a full panel share one watch per machine and repository. Opening a panel retires a pending branch-only read so that a late answer cannot roll back the full status. Closing the last panel leaves any remaining branch labels on lightweight reads.

The hub watches the union of repositories visible to its clients on each machine. Watching every repository under a project directory would exhaust handles. Count changes in collapsed repositories in batches. A node without summary support needs individual watches instead. Fall back to polling for missing stream support, network mounts and trees beyond the node's watch budget.

Explorer decorations and comparisons against the index belong to the current file service registration. Replacing that provider must retire its watches and cached comparisons even when the editor stays open. A jump between AI review and a diff belongs to the current Git activation.

## Writes and recovery

Force push, rebase onto another branch, aborting an operation and discarding changes require confirmation independently of the sync preference. Stage All names the paths to stage when there are conflicts, so it cannot accidentally resolve a conflict.

An ordinary file editor and a working-tree diff share a [working copy](28-file-explorer.md#shared-resource-working-copies). The files plugin saves both so the byte order mark, line endings, cache and change notifications agree. Only staged edits use the index writer. A reload can refresh the comparison side after more typing, but cannot replace the newer draft or its baseline. Keep a dirty editor visible while fetching the comparison, even when the machine is unreachable. A save acknowledgement belongs to that copy even after the initiating pane closes. Closing the last presentation of the editable side requires review if it is dirty. Different comparison baselines still share the same editable side. Changing the mode must recheck the displayed comparison before replacing it.

Source Control opens diffs as previews. Editing pins them across windows. A discard may succeed for only some paths. Close only the original views of successful items whose reviewed revisions still match. A replacement view or newer edit survives.

Staged content belongs to the index, including across unmounted panes. Moving a file in the working tree leaves the index entry in place. When Git reports the repository itself is gone, keep its staged drafts for copying or discard. A failed connection cannot establish that the repository is gone. A save that may also synchronize the working tree shares the [file operation reservation](28-file-explorer.md#shared-resource-working-copies). Its identity includes the machine and the exact repository boundary so that repositories with a common path prefix do not share drafts. Check pending staged edits before committing or unstaging. Publish the new mode and object ID before notifying split views of a save.

### Editing the index

A text edit checks both the blob ID and the original mode. Checking only the blob would allow a concurrent change to the executable bit to be silently undone. Only an explicitly empty baseline denotes a staged deletion, in which case HEAD supplies the displayed mode; an older node that omits either identity field fails closed before writing rather than degrading to an unchecked update. Symlinks and submodules are read-only. A distinct checked operation prevents older nodes from silently ignoring the mode condition.

Worktree diff reuse and pre-patch checks compare the node's file identity stamp alongside size and modification time; when an older node omits the stamp, the diff falls back to reading the worktree bytes rather than trusting size and time alone.

Hash with the path's clean filters before acquiring Git's index lock. Resolve the actual index path for linked worktrees. Under that lock, compare the current entry with the expected one, reject unmerged entries and commit the updated index atomically. A comparison before taking the lock would race with a concurrent `git add`. A busy lock can be retried briefly while the checked edit is still current. Overwriting a conflict requires an explicit decision.

Working-tree synchronization follows the index commit. A clean file can be replaced, and independent unstaged edits can be merged. Leave overlapping, missing, unsafe or concurrently changed files alone. Rechecking the file just before atomic replacement narrows the race with an external editor but cannot eliminate it.

A lost acknowledgement requires a fresh index read that the hub explicitly identifies as fresh. A cached response can predate the write. Even an exact byte and mode match cannot establish that the working-tree merge completed. A clean filter can also change the bytes. Preserve newer edits and stop any dependent commit or unstage operation for review.

## Review surfaces

Batch review and the diff pane must choose both sides of a comparison the same way. A rename, a missing index entry or a merge commit can otherwise make a finding refer to different lines when opened.

The [panel views](52-ui-components.md#panels) use tabs by default because stacked lists left too little space for each in a narrow sidebar. Users can split a view out when they want to compare history with changes. Commit message mentions insert plain text so the commit remains meaningful outside the app. While Amend is checked, the last commit's files form a group below the staged changes, because the amended commit is made of both. Its rows open that commit's diff and offer no staging, since they are not changes of the index or the working tree.

### The diff pane's header

Changing mode keeps the original revisions and rename source. Otherwise switching to the working tree and back could silently compare different files. Put actions on selected changes beside the affected lines to keep their scope visible. A refused display preference stays local until the exact pending choice succeeds. A reply for the same value from an earlier toggle cannot settle a newer choice.

### The graph pane's header and rows

History and the graph share pagination. Git offsets count returned commits, including overlaps that the view deduplicates. A refresh can preserve rows from the same query. A different repository or filter must never display or cache those rows as its first page.

Compute graph lanes locally because filtering and paging change the visible commit set. Inline commit details require variable row heights, which the fixed-height history table cannot provide. Opening details in a separate area would lose the commit's position in the graph.

### Review queue

The review queue lists non-merge commits on HEAD and groups each commit's hunks under Unreviewed and Reviewed. Marks live on the hub (`git_review_marks`) keyed by user, machine, repository, file path and normalized hunk content hash rather than commit hash, so a reviewed change stays reviewed across rebases and cherry-picks. Changing hunk extraction in `renderer/src/lib/hunks.ts` invalidates both review marks and the AI review cache. One-line summaries come from the AI plugin through the `hunkSummary` hook and are requested lazily as rows come into view.
