// Hub AI Assistant built-in plugin definition (default off).
import { t } from '@host/i18n';
import { keyHint } from '@host/keymap';
import type { PaletteItem, PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { dictationAvailable } from './available';
import { disposeDictation, hasDictationSession, isDictationLive, useDictation } from './dictation';
import { BatchReviewButton } from './BatchReview';
import { CommitButton } from './CommitButton';
import { bindDiffReviews } from './diffReviews';
import { bindAiEvents } from './events';
import { DiffHunkOverlay, DiffToolbarReview } from './DiffReview';
import { HunkSentence } from './HunkSentence';
import { bindService, GitAiHooksService } from '@host/services';
import { AiHostBridge, SpeechHostBridge } from './HostBridge';
import { DefaultLanguageControl } from './LanguagePicker';
import { aiManifest, speechManifest, PUSH_TO_TALK } from './manifest';
import { RESULT_VIEW } from './pinned';
import { ResultPane } from './ResultPane';
import { AiSettingsPage } from './SettingsPage';
import { TerminalSpeechButton } from './SpeechButton';
import { bindAi, useAi, resyncAi } from './state';
import { TranslateLanguageItem } from './TranslateLanguageItem';

export const aiPlugin: PluginDef = {
  ...manifestBase(aiManifest, {
    widgets: { 'ai.translate': TranslateLanguageItem },
    layout: AiSettingsPage,
    controls: { 'ai.translate.defaultLanguage': DefaultLanguageControl, 'ai.commit.language': DefaultLanguageControl },
  }),
  activate(ctx) {
    ctx.onDeactivate(bindAi(ctx.signal));
    ctx.onDeactivate(bindAiEvents());
    bindService(ctx, GitAiHooksService, (git, owned) => {
      owned.addFn(bindDiffReviews());
      owned.addFn(
        git.register({
          commitAction: CommitButton,
          diffToolbarAction: DiffToolbarReview,
          diffOverlay: DiffHunkOverlay,
          batchReviewAction: BatchReviewButton,
          hunkSummary: HunkSentence,
        }),
      );
    });
  },
  overlays: [{ ...aiManifest.overlays[0], component: AiHostBridge }],
  // A result of Explain or Translate pinned beside the work (the result
  // card's Pin as Pane).
  paneViews: { [RESULT_VIEW]: { ...aiManifest.paneViews[RESULT_VIEW], component: ResultPane } },
  onMessageGap: resyncAi,
  onMessage(_m, data) {
    useAi.getState().handleHubMessage(data);
  },
};

export const speechPlugin: PluginDef = {
  ...manifestBase(speechManifest),
  activate(ctx) {
    ctx.onDeactivate(disposeDictation);
  },
  overlays: [{ ...speechManifest.overlays[0], component: SpeechHostBridge }],
  headerActions: [{ ...speechManifest.headerActions[0], component: TerminalSpeechButton }],
  commands: {
    // Its keys are held or tapped (pushToTalk.ts); a chord of several
    // strokes (from terminals, editors and fields alike) and a key a browser
    // pane forwards, whose release the page does not see, run it here: it
    // starts, pauses or resumes listening. It can whenever dictation can.
    // Held down (gestures), it is no item of the palette, whose own items
    // below do that by name.
    [PUSH_TO_TALK]: {
      ...speechManifest.commands[PUSH_TO_TALK],
      run() {
        if (dictationAvailable()) void useDictation.getState().toggle();
      },
    },
  },
  paletteItems(): PaletteItem[] {
    if (!dictationAvailable()) return [];
    const phase = useDictation.getState().phase;
    if (phase === 'ending') return [];
    const listening = isDictationLive(phase);
    const items: PaletteItem[] = [];
    if (phase !== 'switching') {
      items.push({
        id: 'ai:dictation',
        label: t(listening ? 'ai.speech.commandPause' : hasDictationSession(phase) ? 'ai.speech.commandResume' : 'ai.speech.commandStart'),
        hint: keyHint(PUSH_TO_TALK) || undefined,
        run: () => void useDictation.getState().toggle(),
      });
    }
    if (hasDictationSession(phase))
      items.push({ id: 'ai:dictation-end', label: t('ai.speech.commandEnd'), run: () => void useDictation.getState().finish() });
    return items;
  },
};
