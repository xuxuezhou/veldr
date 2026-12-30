# 43 · AI Assistant

The optional assistant uses the [provider registry](44-ai-providers.md) shared with chats. A choice applies to one task because permission to send selected prose to a provider need not include permission to send source code or dictation history.

## Trust and execution

The hub owns credentials, provider calls, model workers, review storage and usage accounting. A machine supplies file and Git data through its existing protocols. This keeps credentials and model installations off remote nodes. See [provider security](44-ai-providers.md#security) and [the assistant's security boundaries](../../SECURITY.md#ai-assistant).

The assistant starts disabled. A request that needs Git data depends on the Git service for that machine.

The local engine uses verified workers on the hub host. A readiness check or download plan must use one catalog revision, since an update can change a model's requirements. Unloading can overlap another install. Before deleting dependencies, check their identity and whether another model still uses them.

Subscription tasks run outside chat sessions and project directories. The assistant owns the worker pool for one activation, so turning off Chat leaves these tasks available. Drain the pool before starting a new activation. The hub requires a verified isolation policy for the installed agent version. An agent that depends on shared sign-in requires explicit consent. Startup and probes must never launch Antigravity or prompt for Keychain access. A warm agent must prove its credentials are still current before reuse. Pi needs a private agent directory even with persistence disabled because user configuration can execute commands or inject context.

## Provider choice and fallback

Only a backup explicitly chosen for this task may receive the same prompt. A disabled task stays disabled. An unavailable provider or a model failure can trigger one fallback. Cancellation, a task deadline, a busy hub, a warming worker or failure to read the staged changes cannot. Those conditions apply independently of the provider.

A fallback result identifies both choices. Usage counts a failed primary call separately. Both attempts use the [Model pricing](57-model-pricing.md) snapshot from request start. Missing rates leave token counts intact. Pending requests keep individual prompt sizes for later pricing because a daily total cannot reconstruct tiers. Existing charges retain their original pricing version. Audit records and logs contain metadata only.

## Prompts and Git reviews

Input can contain instructions, including text that imitates a closing delimiter. Frame untrusted data with a fresh nonce and keep the assistant's rules outside it. User commit instructions may shape the message but cannot replace the rules. Read the diff between HEAD and the index so unstaged edits stay private. Recent commit subjects provide style examples without sending full messages.

Batch and interactive review must agree on hunk boundaries. Computing both from the same line matching rules lets batch results appear in the editor. A change can move or be staged without changing its explanation. Its normalized changed lines and file identity matter more than line numbers. Scope the cache to the machine, repository, path, language, model, provider and prompt version. Store only successful explanations under the provider that produced them. Cache-only reads never invoke a provider or increment billed usage. The review queue's brief one-sentence summary uses the same review task and cache with its own prompt version (`brief-v1`) so brief and full explanations never mix.

A file review can outlive its pane because switching tabs unmounts the view. Its lifetime belongs to the Git service registration. The assistant observes that service without activating Git. Losing either plugin retires pending reviews. Replacing a machine invalidates its own diffs.

A batch and its confirmation belong to one comparison, including the repository and selected merge parent. Recheck the original Git registration before jumping to a hunk. A stale jump could otherwise land in an unrelated diff. Cancelling a batch releases its own waiters. A submitted cache deletion can still commit. Panes sharing a diff must also share invalidation so late reads and model replies cannot restore cleared explanations.

Usage events belong to the plugin activation that observed them. A failed delivery must wait before retrying, even with a full queue. Disabling the plugin discards pending events.

## Editor and selection

The completion prompt takes whole lines around the cursor within a token budget. A fixed line count gives unpredictable latency because the local worker evaluates the full context on every request. Start loading a cold model separately so that loading does not consume the generation budget. Only a newer request from the same authenticated user and editor session may supersede a completion.

Explain and Translate stay beside the selection as the editor scrolls. A dismiss-on-outside-click popover would interrupt work alongside the result. The language chooser accepts unlisted tags and follows the [shared control conventions](52-ui-components.md#choosing-a-control). Changing the preference elsewhere invalidates an open choice.

A pinned result stays with the originating client. Putting its text in the layout would send it to every client on each change. Other clients can see the pane and where the result lives. [Hand to Agent](07-agent-native-workflow.md#handing-work-to-agents) transfers the result into a composer for review.

## Dictation

The desktop grants audio capture only to its own top-level frame. Transcription runs locally and audio stays in memory. Even in a remote window, follow the built-in hub’s [speech capability](../reference.md#hub) independently of the selected hub’s assistant. Optional polish can send the transcript and the user's bounded history of corrections to the selected provider. A chat correction becomes eligible only after a confirmed send. Its pending record expires or is released when the composer is replaced, the plugin stops or the destination changes.

A recording belongs to a registration of a particular composer, terminal or editor document. Reusing an address cannot transfer late recognition, polish, undo, learning or keyboard focus to its replacement. Each session sequences its own utterances so a slow response cannot hold up the next recording.

Changing machines, workspaces or tabs pauses insertion. Reordering a tab or focusing another split can leave the original target intact. Show the destination before resuming. Without bracketed paste, replace terminal line breaks with spaces so that dictation cannot submit a command. Push-to-talk belongs with keybindings so gesture conflicts are visible alongside other shortcuts.
