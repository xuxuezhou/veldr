// Background host bridge mounted while plugins.ai.enabled is on:
// attaches cycle-free hooks into Monaco editors (Explain, Translate and
// Dictate actions of the command palette, Dictate in the editor's menu,
// editors as dictation targets, FIM inline completion), the menus of
// selected text in terminals, chat transcripts, Markdown previews and
// editors (Explain, Translate: selectionActions.ts, monacoMenu.tsx),
// GitPanel/DiffPane/GraphDetail, Conversation, push-to-talk
// (the keys of ai.pushToTalk), tab-switch/unmount speech teardown, and renders the shared
// Explain/Translate and Dictation HUD floats (portals to the body: this is
// a status bar item, whose styles must not reach them).
import { useEffect, useRef } from 'react';
import { Languages, Mic, Sparkles } from 'lucide-react';
import { APP_SLUG } from '../../brand';
import { t } from '../../i18n';
import { useSettings } from '../../settings';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { shownRect } from '../../components/anchoredFloat';
import { registerSelectionAction, type SelectionAction, type SelectionContext, type SelectionSurface } from '../../selectionActions';
import { registerConversationAiHooks, useConversationAiHooks } from '../../conversation/aiHooks';
import { useTerminalAiHooks } from '../../term/aiHooks';
import { useProviders } from '../../ai/providers';
import { GitAiHooksService, serviceRegistry } from '../platform';
import { registerMonacoEditorHook } from '../monacoHooks';
import { addEditorMenuItems, editorSelection } from '../monacoMenu';
import { sliceUtf8Head, sliceUtf8Tail } from '../../lib/utf8';
import { HunkSentence } from './HunkSentence';
import { dictationAvailable } from './available';
import { BatchReviewButton } from './BatchReview';
import { CommitButton } from './CommitButton';
import { DictationHud } from './DictationHud';
import { DiffHunkOverlay, DiffToolbarReview } from './DiffReview';
import { resetDiffReviews } from './diffReviews';
import { dictationComposerSent, useDictation } from './dictation';
import { attachEditorDictation, useEditorDictationTargets } from './editorDictation';
import { createInlineCompleteManager } from './inlineComplete';
import { toggleDictation } from './MicButton';
import { installPushToTalk } from './pushToTalk';
import { ResultOverlay } from './ResultOverlay';
import { SpeechButton } from './SpeechButton';
import { editorSourceHint, useAi } from './state';
import './ai.css';

const MAX_SURROUNDING_BYTES = 4 << 10;

/** What a translation of text selected on a surface keeps: a chat's
 * Markdown, a document's prose, a terminal's text as it is, an editor's by
 * its language (a Markdown file's whole, code's comments). */
const SELECTION_SOURCE_HINT: Record<Exclude<SelectionSurface, 'editor'>, 'chat_message' | 'text'> = {
  terminal: 'text',
  chat: 'chat_message',
  document: 'text',
};
const sourceHintOf = (at: SelectionContext) =>
  at.surface === 'editor' ? editorSourceHint(at.codeLanguage ?? '') : SELECTION_SOURCE_HINT[at.surface];

/** The editors' context key the Dictate action shows by. */
const DICTATION_KEY = 'aiDictationAvailable';

/** Explain and Translate on selected text, in the menus of selected text
 * and as the editors' actions. */
const EXPLAIN: SelectionAction = {
  id: `${APP_SLUG}.ai.explain`,
  label: 'ai.menu.explain',
  icon: <Sparkles />,
  run: (text, at) =>
    useAi.getState().openExplain({
      text,
      filePath: at.filePath,
      codeLanguage: at.codeLanguage,
      surrounding: at.surrounding && {
        before: sliceUtf8Tail(at.surrounding.before, MAX_SURROUNDING_BYTES) || undefined,
        after: sliceUtf8Head(at.surrounding.after, MAX_SURROUNDING_BYTES) || undefined,
      },
      anchor: at.anchor,
    }),
};
const TRANSLATE: SelectionAction = {
  id: `${APP_SLUG}.ai.translate`,
  label: 'ai.menu.translate',
  icon: <Languages />,
  run: (text, at) =>
    useAi.getState().openTranslate({
      text,
      sourceHint: sourceHintOf(at),
      codeLanguage: at.codeLanguage,
      anchor: at.anchor,
    }),
};

export function AiHostBridge() {
  const refreshStatus = useAi((s) => s.refreshStatus);
  const aiConfigSig = useSettings((s) =>
    JSON.stringify(
      Object.entries(s.values)
        .filter(([k]) => k.startsWith('ai.') || k.startsWith('purpose.ai.') || k === 'plugins.ai.enabled')
        .map(([k, v]) => [k, v?.value]),
    ),
  );
  // The providers changing (one turned off, a key set) changes what tasks can run.
  const registryRev = useProviders((s) => s.rev);

  // Track active machine / workspace / tab so switching tabs cancels live mic recording immediately.
  const activeMachine = useStore((s) => s.machineId ?? '');
  const activeTabSig = useTerms((s) => {
    const l = activeMachine ? s.machines[activeMachine]?.layout : undefined;
    const ws = l?.workspaces.find((w) => w.id === l.activeWorkspace) ?? l?.workspaces[0];
    return `${activeMachine}\0${ws?.id ?? ''}\0${ws?.activeTab ?? -1}`;
  });
  const prevTabSig = useRef(activeTabSig);
  useEffect(() => {
    if (prevTabSig.current !== activeTabSig) {
      prevTabSig.current = activeTabSig;
      // Another tab: listening pauses (its target is out of sight); the
      // dictation stays until Esc or Done.
      void useDictation.getState().pause();
    }
  }, [activeTabSig]);

  useEffect(() => {
    const t = setTimeout(() => void refreshStatus(), 150);
    return () => clearTimeout(t);
  }, [aiConfigSig, registryRev, refreshStatus]);

  useEffect(() => {
    const inlineMgr = createInlineCompleteManager();
    const offMonaco = registerMonacoEditorHook((mount) => {
      const { editor } = mount;
      // Explain and Translate for the command palette; the editor's menu
      // lists them as actions on its selection (monacoMenu.tsx).
      const [d1, d2] = [EXPLAIN, TRANSLATE].map((a) =>
        editor.addAction({
          id: a.id,
          label: t(a.label),
          precondition: 'editorHasSelection',
          run(ed) {
            const s = editorSelection(ed);
            if (s) a.run(s.text, s.at);
          },
        }),
      );
      // Dictation into the editor (file, working tree diff, scratchpad):
      // a target, and "Dictate" in the palette and in the editor's menu
      // after Explain and Translate while voice dictation is on and the
      // editor takes text.
      const dictation = attachEditorDictation(mount);
      let d3: { dispose(): void } | undefined;
      let offMenu: (() => void) | undefined;
      let offAvailable: (() => void) | undefined;
      if (dictation) {
        const key = editor.createContextKey?.(DICTATION_KEY, dictationAvailable());
        let last = dictationAvailable();
        const sync = () => {
          const now = dictationAvailable();
          if (now !== last) key?.set((last = now));
        };
        const offSettings = useSettings.subscribe(sync);
        const offStore = useStore.subscribe(sync);
        offAvailable = () => {
          offSettings();
          offStore();
        };
        const dictate = () => {
          if (!dictationAvailable() || dictation.target.readOnly()) return;
          toggleDictation({ kind: 'editor', id: dictation.target.id, label: dictation.target.label });
        };
        d3 = editor.addAction({
          id: `${APP_SLUG}.ai.dictate`,
          label: t('ai.menu.dictate'),
          precondition: `!editorReadonly && ${DICTATION_KEY}`,
          run: dictate,
        });
        offMenu = addEditorMenuItems(editor, () =>
          dictationAvailable() && !dictation.target.readOnly() ? [{ label: t('ai.menu.dictate'), icon: <Mic />, run: dictate }] : [],
        );
      }
      const offInline = inlineMgr.attach(mount);
      return () => {
        d1.dispose();
        d2.dispose();
        d3?.dispose();
        offMenu?.();
        offAvailable?.();
        dictation?.dispose();
        offInline?.();
      };
    });

    // Explain and Translate in the menus of selected text (a terminal's, a
    // chat transcript's, a Markdown preview's, an editor's): for any
    // selection that is not only white space.
    const offSelection = [registerSelectionAction(EXPLAIN), registerSelectionAction(TRANSLATE)];

    const offGit = serviceRegistry.get(GitAiHooksService)?.register({
      commitAction: CommitButton,
      diffToolbarAction: DiffToolbarReview,
      diffOverlay: DiffHunkOverlay,
      batchReviewAction: BatchReviewButton,
      hunkSummary: HunkSentence,
    });

    const offConv = registerConversationAiHooks({
      messageActions: [
        {
          id: 'ai.translate',
          label: () => t('ai.menu.translate'),
          onSelect: (target, anchorEl) => {
            if (!target.text.trim()) return;
            useAi.getState().openTranslate({
              text: target.text,
              sourceHint: 'chat_message',
              anchor: anchorEl ? { rect: () => shownRect(anchorEl), align: 'end' } : undefined,
            });
          },
        },
      ],
      composerSpeech: SpeechButton,
    });

    // A dictation ends when its target goes away; a terminal's Insert can no
    // longer be taken back once the user types there; a composer's message
    // sent tells what its dictation became.
    const offCompWatch = useConversationAiHooks.subscribe((state, prev) => {
      const d = useDictation.getState();
      if (d.target?.kind === 'chat' && !state.composers[d.target.id]) d.endIfTarget({ kind: 'chat', id: d.target.id });
      if (state.sent && state.sent !== prev.sent) dictationComposerSent(state.sent.id, state.sent.text);
    });
    const offTermWatch = useTerminalAiHooks.subscribe((state, prev) => {
      const d = useDictation.getState();
      if (d.target?.kind === 'terminal' && !state.targets[d.target.id]) d.endIfTarget({ kind: 'terminal', id: d.target.id });
      if (state.lastUserInput && state.lastUserInput !== prev.lastUserInput) d.clearTerminalUndo(state.lastUserInput.id);
    });
    const offEditorWatch = useEditorDictationTargets.subscribe((state) => {
      const d = useDictation.getState();
      if (d.target?.kind === 'editor' && !state.targets[d.target.id]) d.endIfTarget({ kind: 'editor', id: d.target.id });
    });

    const offPtt = installPushToTalk({
      isEnabled: dictationAvailable,
      isListening: () => ['connecting', 'listening'].includes(useDictation.getState().phase),
      // Listening goes on in a dictation already open; letting a held key
      // go pauses; Esc ends it.
      onStart: () => void useDictation.getState().start(),
      onStop: () => void useDictation.getState().pause(),
      onCancel: () => useDictation.getState().cancel(),
    });

    return () => {
      offPtt();
      offCompWatch();
      offTermWatch();
      offEditorWatch();
      offMonaco();
      for (const off of offSelection) off();
      inlineMgr.dispose();
      offGit?.();
      // Reviews of diffs that went on while their panes were away end with the plugin.
      resetDiffReviews();
      offConv();
      useAi.getState().closeOverlay();
      useDictation.getState().cancel();
    };
  }, []);

  return (
    <>
      <ResultOverlay />
      <DictationHud />
    </>
  );
}
