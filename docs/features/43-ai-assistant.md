# 43 · AI Assistant

An optional plugin, off by default, for bounded help from models: commit messages from staged changes, explanations of a diff's hunks, explaining and translating selected text, inline code completion, and dictation with an optional polish. Which provider and model each task uses is one of its purposes in the AI provider registry ([44](44-ai-providers.md)), shared with chats.

## Context

The hub reaches remote machines over ssh, and its users work in the desktop app and the Mobile PWA. Machines must not receive API keys or model weights, and no client should carry the logic of its own. What a task sends is the user's code, diffs and words, so where it goes is the user's choice, task by task.

## Decisions

### Everything runs on the hub's host

- **Credentials, provider calls, the local engine's workers and models, the review cache and the statistics stay on the hub's host**; machines supply only Git and file data through their existing protocols. Commit messages are built from the existing `status`, `diffStat` and `blob` reads of HEAD and the index, the diff assembled on the hub. Rejected: a new git operation on machines, which existing machine builds would lack.
- **A commit message describes the staged changes only**, never unstaged edits of the working tree (`tasks/commit.ts`).
- **The local engine is hub-only**: llama.cpp and sherpa-onnx workers are stdio child processes of the hub, pinned by SHA-256 per platform (`backend/shared/ai-runtime/manifest.ts`), installed by the hub on demand or carried by the desktop app; machine archives and `scripts/install.sh` never carry them. musl hosts have no runtime.
- **Coding agents serve text tasks from the hub's host** (macOS and Linux; the Windows hub has none), run once per task rather than through a machine's chat host, with the isolation below.

### Off by default, and what leaves the hub

- **The plugin is off by default** (`plugins.ai.enabled`); while it is off, or a task runs on the local engine, nothing of it leaves the hub's host.
- **A task's input goes only to the entry its purpose names**: an API entry or an agent's subscription carries the code, diff or text (for polish also the user's dictation habits) off the hub's host; Settings › AI Providers says so when one is added.
- **Speech is transcribed only by the local engine** (only local models have the `speech` capability), so audio never leaves the hub's host, and it is held in memory only.
- **No silent fallback.** A task whose provider fails, or whose agent's SDK cannot be set up, fails naming the entry and model with what the provider said; it never runs on another entry. The user chooses another model or repairs the dependency.
- **Audit records and logs carry metadata only** (task, provider, model, duration, outcome), never prompts, code, responses, audio or keys; the client's statistics events carry counts only.

### Prompts treat input as data

- **Every input is fenced** in tags named by a per-request random nonce, which the input cannot predict or close, and the system prompt says that what is inside is data (`prompts.ts`).
- **The user's commit instructions shape only the message**: they sit in a block of their own between the hub's rules. Rejected: a template that replaces the whole prompt, which could drop the rule that the diff is data.
- **A repository's conventions come from the subjects of its recent commits** (one `log`). Rejected: whole messages, one `show` per commit, for little more than the subjects carry.

### Reviews and their cache

- **The unit is the hunk, computed one way** for the open diff and for a batch (Myers matching ignoring leading and trailing white space, as Monaco's diff editor shows by default), so a batch's results land on the open diff's hunks; Monaco's own line changes are not used (`web/src/lib/hunks.ts`).
- **A hunk's identity is its path and its normalized changed lines**, not line numbers: staging it or moving it keeps its cached explanation, and the same change in another file gets its own.
- **Explanations are the only AI content kept**, never source code; the cache key holds the provider, model, language and prompt version, failures are never cached, and clearing fences off answers still in flight (`tasks/review.ts`, `store.ts`).
- **Reviews run outside the pane**, keyed by the diff (`diffReviews.ts`): a pane's component unmounts whenever another tab shows, which would abort its review.
- **A brief review is one sentence per hunk**, why the change was made and what it does, for the Git review queue's rows ([31](31-git.md#review-queue)). It is the same task, routes, bounds and cache with a prompt version of its own (`prompts.ts`), so a brief answer never shows where the diff expects the full explanation, nor the other way round. Rejected: cutting the full explanation to its first sentence, which explains what changed but rarely why.

### Agents run once

- **Only agents whose isolation is verified serve tasks.** Each kind declares a tier and a minimum version (`oneShot` of its chat spec in `backend/shared/agents/kinds.ts`): `strict` agents (Claude Code, Codex) disable tools, MCP, hooks and persistence through their own flags; `ephemeral_home` agents (Kimi Code, Grok) run in a fresh 0700 home holding only a verified copy of their credentials; `opt_in` agents (Antigravity, whose sign-in is the user's own: the home and the macOS keychain) stay off until the user turns on `ai.allowOptInSubscriptions`. A kind no gate verifies, or an older CLI, is refused.
- **A run never touches the user's agent state**: no chat journal, session, project directory or vault variables, a fresh scratch directory each time; when Codex's isolated home cannot be made it is refused rather than run on the real one.
- **The failure's code is read only from the agent's structured data**, never by matching its text; its own words (a usage limit and its reset time) are the failure's detail (`oneshotfail.ts`).
- **One warm ACP process per kind**, ended after a minute idle and its credentials verified again before each reuse, so consecutive tasks skip the agent's start without keeping processes for long.

### Inline completion

- **The context is a size in tokens, filled with whole lines on both sides of the cursor**, about 1k tokens by default, because the local worker evaluates the whole prompt on every request (no KV cache reuse) and latency follows the context. Rejected: a larger default (every keystroke pays it); line counts before and after the cursor (a different size for every file, and long lines cut mid-token).
- **A newer request supersedes only its own editor's**, keyed by the authenticated user and the editor's session, never another user's or editor's.
- **A request that finds the model not loaded starts loading it and answers `503 warming` at once**, so the time limit covers generation only.

### Dictation

- **A terminal never gets a dictated newline as Enter**: without bracketed paste, line breaks become spaces, so dictation cannot run a command (`normalizeTerminalDictationText`).
- **Switching the target pauses without inserting** into the old one; the user decides where the pending text goes.
- **Push-to-talk is a command with keybindings**, which may also be modifier gestures (Option held, tapped twice). Rejected: a setting of fixed choices, beside the one place where keys are recorded, shown and checked for conflicts.
- **Habits teach polish**: while polishing is set up, what the user kept of a dictation is stored on the hub with what was heard, per user and bounded, and sent with polish prompts as fenced data. One is forgotten alone at once, and Undo keeps it again as just kept: its age is not worth an endpoint that takes a time from the page.
- **The desktop app grants the microphone only for audio, only to its own top-level frame** (`desktop/src/policy.ts`): never video, subframes, VS Code or program window views, or browser pages.

## Invariants

- Hub start, status and probes never start Antigravity or read the macOS keychain; it runs only for a task or a model-list refresh the user asked for (`backend/hosts/bun/ai-subscriptions.ts`, `backend/features/deps/hub.ts`).
- A task runs on the entry and model its purpose names or fails; nothing chooses another.
- A viewer (below `operate`) reaches no AI Assistant route or task; every read, task, dictation, install and cache clear is refused (`routes.ts`'s header, `VIEW_OPERATIONS` in `backend/kernel/access/types.ts`).

## Security

The data that leaves the hub, the agents' isolation and the viewers' limits are in [SECURITY.md](../../SECURITY.md) ("AI Assistant"); keys and endpoints are the registry's ([44](44-ai-providers.md#security)).
