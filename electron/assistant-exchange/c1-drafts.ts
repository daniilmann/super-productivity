import type { WebFrameMain } from 'electron';
import type { AssistantDialogue } from './assistant-dialogue';
import { readDialogueSources } from './dialogue-provenance';
import type { ReadAssistantSource } from './dialogue-provenance';
import type { AssistantScope } from './consent-broker';
import type { AssistantMeasurementSnapshot } from './measurement-model';
import type {
  AssistantDraftReadResult,
  AssistantDraftStore,
  AssistantOwnerInput,
} from './draft-channel';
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
  transferRef?: (
    krRef: string,
    snapshot: AssistantMeasurementSnapshot,
  ) => string | undefined;
  scope: Readonly<AssistantScope>;
  krRef?: string;
  store?: AssistantDraftStore;
  memory?: AssistantMemoryDraft;
  isLive: (sender: WebFrameMain) => boolean;
}

export interface C1Drafts {
  initialize: (sender: WebFrameMain) => Promise<AssistantC1InitialDraft | undefined>;
  retryRead: (sender: WebFrameMain) => Promise<AssistantC1Draft>;
  preview: (
    sender: WebFrameMain,
    text: string,
    transferRef?: string | null,
  ) => Promise<AssistantC1Preview | undefined>;
  cancel: (sender: WebFrameMain) => void;
  hasKeyResult: () => boolean;
  removeKeyResult: (sender: WebFrameMain) => boolean;
  acceptReplacement: () => void;
}

export const createC1Drafts = ({
  dialogue,
  readSource,
  transferRef,
  scope,
  krRef: initialKrRef,
  store,
  memory,
  isLive,
}: C1DraftPorts): C1Drafts => {
  let krRef = initialKrRef;
  let inputVersion = 0;
  let internalSource: string | null | undefined;
  let cancelVersion = 0;
  let admitted: { input: AssistantOwnerInput; version: number } | undefined;
  let attemptedRead = false;
  let reading: Promise<AssistantC1Draft> | undefined;
  let replacementPending = false;
  let failedSaveVersion: number | undefined;
  let warning: 'read-failed' | 'unavailable' | undefined =
    store || memory ? undefined : 'unavailable';
  const excludedHistory = new Set<string>();

  const getWarning = (): AssistantC1DraftWarning | undefined => {
    if (replacementPending && admitted?.version === inputVersion) {
      return 'replace-required';
    }
    return warning ?? (failedSaveVersion === inputVersion ? 'save-failed' : undefined);
  };

  const restore = async (sender: WebFrameMain): Promise<AssistantC1Draft> => {
    const cancellation = cancelVersion;
    const canRestore = (): boolean =>
      isLive(sender) && inputVersion === 0 && cancelVersion === cancellation;
    let result: AssistantDraftReadResult | undefined;
    try {
      result = await store?.read(initialKrRef);
    } catch {
      result = { status: 'failed' };
    }
    if (!isLive(sender)) {
      return {};
    }
    if (store && (!result || result.status === 'failed')) {
      warning = 'read-failed';
      return { warning };
    }
    if (store) {
      replacementPending = result?.status === 'occupied' || result?.status === 'found';
      warning = undefined;
    }
    const storedText = result?.status === 'found' ? result.input.text : undefined;
    const text = store ? storedText : memory?.restore;
    if (text === undefined || !dialogue || !canRestore()) {
      return { warning: getWarning() };
    }
    const prepared = await dialogue.prepareDraft(sender, { text, krRef: initialKrRef });
    if (canRestore()) {
      if (prepared) {
        replacementPending = false;
        return { restored: { text, preview: prepared.preview }, warning };
      }
      if (store) {
        warning = 'read-failed';
      } else {
        memory?.forget();
      }
    }
    return { warning: getWarning() };
  };

  const read = (sender: WebFrameMain): Promise<AssistantC1Draft> => {
    attemptedRead = true;
    reading = restore(sender).finally(() => {
      reading = undefined;
    });
    return reading;
  };

  const selection = async (
    sender: WebFrameMain,
  ): Promise<AssistantC1InitialDraft['selection']> => {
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
    return source?.kind === 'key-result'
      ? {
          label: source.text,
          transferRef: source.krSnapshot && transferRef?.(selected, source.krSnapshot),
        }
      : {};
  };

  const persist = async (
    sender: WebFrameMain,
    draft: NonNullable<typeof admitted>,
  ): Promise<void> => {
    const isCurrent = (): boolean => isLive(sender) && inputVersion === draft.version;
    if (
      !store ||
      !isCurrent() ||
      !attemptedRead ||
      reading ||
      warning === 'read-failed' ||
      replacementPending
    ) {
      return;
    }
    let saved: boolean;
    try {
      saved = await store.save(draft.input);
    } catch {
      saved = false;
    }
    if (isCurrent()) {
      failedSaveVersion = saved ? undefined : draft.version;
    }
  };

  const preview = async (
    sender: WebFrameMain,
    text: string,
    pasted?: string | null,
  ): Promise<AssistantC1Preview | undefined> => {
    const version = ++inputVersion;
    if (pasted !== undefined) {
      internalSource =
        internalSource === undefined || internalSource === pasted ? pasted : null;
    } else if (text === '') {
      internalSource = undefined;
    }
    if (internalSource === null) {
      dialogue?.cancel(sender);
      return { warning: getWarning() };
    }
    const source = internalSource;
    const cancellation = cancelVersion;
    const isCurrent = (): boolean => isLive(sender) && inputVersion === version;
    const isPreviewCurrent = (): boolean => isCurrent() && cancelVersion === cancellation;
    const historyTurnIds = dialogue
      ?.getDialogue(sender)
      ?.turns.flatMap(({ response, turnId }) =>
        response && !excludedHistory.has(turnId) ? [turnId] : [],
      );
    const prepared = await dialogue?.prepareDraft(sender, {
      text,
      krRef,
      historyTurnIds,
      transferRef: source,
    });
    if (prepared && isPreviewCurrent() && source === undefined) {
      const input = krRef === undefined ? { text } : { text, krRef };
      const draft = { input, version };
      admitted = draft;
      memory?.save(input);
      // The pending read decides whether this input can replace the stored draft.
      if (reading) {
        await reading;
      }
      await persist(sender, draft);
    }
    return isCurrent()
      ? {
          preview: isPreviewCurrent() ? prepared?.preview : undefined,
          warning: getWarning(),
        }
      : undefined;
  };

  const cancel = (sender: WebFrameMain): void => {
    cancelVersion++;
    dialogue?.cancel(sender);
  };

  return {
    initialize: async (sender) => {
      const [draft, selected] = await Promise.all([
        attemptedRead ? { warning: getWarning() } : read(sender),
        selection(sender),
      ]);
      return isLive(sender)
        ? { ...draft, selection: selected, hasDialogue: !!dialogue }
        : undefined;
    },
    retryRead: async (sender) => {
      if (warning !== 'read-failed' || reading) {
        return { warning: getWarning() };
      }
      const previous = admitted;
      const result = await read(sender);
      if (previous && !result.restored) {
        await persist(sender, previous);
      }
      return isLive(sender) ? { ...result, warning: getWarning() } : {};
    },
    preview,
    cancel,
    hasKeyResult: () => krRef !== undefined,
    removeKeyResult: (sender: WebFrameMain): boolean => {
      if (krRef === undefined) return true;
      inputVersion++;
      cancel(sender);
      for (const { turnId } of dialogue?.getDialogue(sender)?.turns ?? []) {
        excludedHistory.add(turnId);
      }
      krRef = undefined;
      return true;
    },
    acceptReplacement: (): void => {
      if (replacementPending && admitted?.version === inputVersion) {
        replacementPending = false;
      }
    },
  };
};
