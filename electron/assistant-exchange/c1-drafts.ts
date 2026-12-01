import type { WebFrameMain } from 'electron';
import type { AssistantDialogue } from './assistant-dialogue';
import { readDialogueSources } from './dialogue-provenance';
import type { ReadAssistantSource } from './dialogue-provenance';
import type { AssistantScope } from './consent-broker';
import type { AssistantDraftStore, AssistantOwnerInput } from './draft-channel';
import type {
  AssistantC1Draft,
  AssistantC1DraftWarning,
  AssistantC1InitialDraft,
  AssistantC1Preview,
} from './surface-api';

interface AssistantMemoryDraft {
  restore: string | undefined;
  save: (input: AssistantOwnerInput) => void;
  forget: () => void;
}

interface C1DraftPorts {
  dialogue?: AssistantDialogue;
  readSource?: ReadAssistantSource;
  scope: Readonly<AssistantScope>;
  krRef?: string;
  store?: AssistantDraftStore;
  memory?: AssistantMemoryDraft;
  isLive: (sender: WebFrameMain) => boolean;
}

interface C1Drafts {
  initialize: (sender: WebFrameMain) => Promise<AssistantC1InitialDraft | undefined>;
  retryRead: (sender: WebFrameMain) => Promise<AssistantC1Draft>;
  preview: (sender: WebFrameMain, text: string) => Promise<AssistantC1Preview>;
  cancel: (sender: WebFrameMain) => void;
  hasKeyResult: () => boolean;
  removeKeyResult: (sender: WebFrameMain) => void;
  acceptReplacement: () => void;
}

export const createC1Drafts = ({
  dialogue,
  readSource,
  scope,
  krRef: initialKrRef,
  store,
  memory,
  isLive,
}: C1DraftPorts): C1Drafts => {
  let krRef = initialKrRef;
  let revision = 0;
  let editedText: string | undefined;
  let admitted: { input: AssistantOwnerInput; version: number } | undefined;
  let attemptedRead = false;
  let reading = false;
  let warning: AssistantC1DraftWarning | undefined =
    store || memory ? undefined : 'unavailable';
  const excludedHistory = new Set<string>();

  const restore = async (sender: WebFrameMain): Promise<AssistantC1Draft> => {
    if (reading || (attemptedRead && warning !== 'read-failed')) {
      return { warning };
    }
    attemptedRead = true;
    reading = true;
    const version = revision;
    const selected = initialKrRef;
    const isCurrent = (): boolean =>
      isLive(sender) && revision === version && krRef === selected;
    try {
      const result = await store?.read(selected);
      if (!isLive(sender)) {
        return {};
      }
      if (result?.status === 'failed') {
        warning = 'read-failed';
        return { warning };
      }
      if (store) {
        warning = undefined;
      }
      const text = result?.status === 'found' ? result.input.text : memory?.restore;
      if (text === undefined || !dialogue) {
        return { warning };
      }
      if (!isCurrent() || editedText !== undefined) {
        if (store && (editedText !== text || krRef !== selected)) {
          warning = 'replace-required';
        }
        return { warning };
      }
      const preview = await dialogue.updateDraft(sender, { text, krRef: selected });
      if (preview && isCurrent()) {
        return { restored: { text, preview }, warning };
      }
      if (store) {
        warning = isCurrent() ? 'read-failed' : 'replace-required';
      } else if (isCurrent()) {
        memory?.forget();
      }
      return { warning };
    } finally {
      reading = false;
    }
  };

  const selection = async (
    sender: WebFrameMain,
  ): Promise<{ label?: string } | undefined> => {
    const selected = krRef;
    if (!selected) {
      return undefined;
    }
    const isCurrent = (): boolean => isLive(sender) && krRef === selected;
    const sources =
      readSource && (await readDialogueSources(scope, [selected], readSource, isCurrent));
    const source = sources && sources.get(selected);
    if (!isCurrent()) {
      return undefined;
    }
    return source?.kind === 'key-result' ? { label: source.text } : {};
  };

  const persist = async (
    sender: WebFrameMain,
    draft: NonNullable<typeof admitted>,
  ): Promise<void> => {
    const isCurrent = (): boolean => isLive(sender) && revision === draft.version;
    if (
      !store ||
      !isCurrent() ||
      !attemptedRead ||
      reading ||
      warning === 'read-failed' ||
      warning === 'replace-required'
    ) {
      return;
    }
    const saved = await store.save(draft.input);
    if (isCurrent()) {
      warning = saved ? undefined : 'save-failed';
    }
  };

  const preview = async (
    sender: WebFrameMain,
    text: string,
  ): Promise<AssistantC1Preview> => {
    editedText = text;
    const version = ++revision;
    const historyTurnIds = dialogue
      ?.getDialogue(sender)
      ?.turns.flatMap(({ response, turnId }) =>
        response && !excludedHistory.has(turnId) ? [turnId] : [],
      );
    const result = await dialogue?.updateDraft(sender, { text, krRef, historyTurnIds });
    const isCurrent = (): boolean => isLive(sender) && revision === version;
    if (result && isCurrent()) {
      const input = krRef === undefined ? { text } : { text, krRef };
      admitted = { input, version };
      memory?.save(input);
      await persist(sender, admitted);
    }
    return isCurrent() ? { preview: result, warning } : {};
  };

  const cancel = (sender: WebFrameMain): void => {
    revision++;
    dialogue?.cancel(sender);
  };

  return {
    initialize: async (sender) => {
      const [draft, selected] = await Promise.all([restore(sender), selection(sender)]);
      return isLive(sender)
        ? { ...draft, selection: selected, hasDialogue: !!dialogue }
        : undefined;
    },
    retryRead: async (sender) => {
      if (warning !== 'read-failed' || reading) {
        return { warning };
      }
      const result = await restore(sender);
      if (!result.warning && !result.restored && admitted) {
        await persist(sender, admitted);
      }
      return { ...result, warning };
    },
    preview,
    cancel,
    hasKeyResult: () => krRef !== undefined,
    removeKeyResult: (sender: WebFrameMain): void => {
      if (krRef === undefined) {
        return;
      }
      cancel(sender);
      for (const { turnId } of dialogue?.getDialogue(sender)?.turns ?? []) {
        excludedHistory.add(turnId);
      }
      krRef = undefined;
    },
    acceptReplacement: (): void => {
      if (warning === 'replace-required') {
        warning = undefined;
      }
    },
  };
};
