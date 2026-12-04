import type { AssistantDialogueTurn } from './dialogue-api';
import { assistantScope } from './assistant-binding';
import type { AssistantMeasurementSnapshot } from './measurement-package';
import type { AssistantScope } from './consent-broker';
import { hasOnlyFields, isDialogueText } from './dialogue-response';
import { isKrRef } from './kr-format';
import { sameSnapshot } from './kr-records';

interface KrTransfer {
  readonly ref: string;
  readonly krRef: string;
  readonly snapshot: AssistantMeasurementSnapshot;
}

interface KrTransferPort {
  get: (ref: string) => KrTransfer | undefined;
  register: (krRef: string, snapshot: AssistantMeasurementSnapshot) => string | undefined;
  clear: () => void;
}

export const createKrTransfer = (isLive: () => boolean): KrTransferPort => {
  let transfer: KrTransfer | undefined;
  return {
    get: (ref: string) => (transfer?.ref === ref ? transfer : undefined),
    register: (krRef: string, snapshot: AssistantMeasurementSnapshot) => {
      if (!isLive() || !isKrRef(krRef)) return undefined;
      transfer ??= { ref: randomUUID(), krRef, snapshot };
      return transfer.krRef === krRef && sameSnapshot(transfer.snapshot, snapshot)
        ? transfer.ref
        : undefined;
    },
    clear: () => {
      transfer = undefined;
    },
  };
};

export interface AssistantDraftInput {
  text: string;
  krRef?: string;
  historyTurnIds?: readonly string[];
  transferRef?: string;
}

export interface AssistantSource {
  kind: 'goal' | 'key-result' | 'transfer' | 'reply' | 'journal';
  text: string;
  parentRefs: readonly string[];
  krSnapshot?: AssistantMeasurementSnapshot;
}

export type ReadAssistantSource = (
  scope: Readonly<AssistantScope>,
  ref: string,
) => Promise<AssistantSource | undefined>;

export const readDraftInput = (input: unknown): AssistantDraftInput | undefined => {
  if (
    !hasOnlyFields(input, ['text'], ['krRef', 'historyTurnIds', 'transferRef']) ||
    !isDialogueText(input.text)
  ) {
    return undefined;
  }
  const { text, krRef, historyTurnIds, transferRef } = input;
  const draft: AssistantDraftInput = { text };
  if (krRef !== undefined) {
    if (!isDialogueText(krRef)) {
      return undefined;
    }
    draft.krRef = krRef;
  }
  if (transferRef !== undefined) {
    if (!isDialogueText(transferRef)) {
      return undefined;
    }
    draft.transferRef = transferRef;
  }
  if (historyTurnIds !== undefined) {
    if (!isRefList(historyTurnIds)) {
      return undefined;
    }
    draft.historyTurnIds = [...historyTurnIds];
  }
  return draft;
};

const isRefList = (value: unknown): value is string[] =>
  Array.isArray(value) && Array.from<unknown>(value).every(isDialogueText);

export const readDialogueSources = async (
  scope: AssistantScope,
  refs: Iterable<string>,
  readSource: ReadAssistantSource,
  isCurrent: () => boolean,
): Promise<Map<string, AssistantSource> | undefined> => {
  const sources = new Map<string, AssistantSource>();
  const ancestors = new Set<string>();

  const visit = async (ref: string): Promise<boolean> => {
    if (!isCurrent() || ancestors.has(ref)) {
      return false;
    }
    if (sources.has(ref)) {
      return true;
    }
    const source = await readSource(assistantScope(scope), ref);
    if (
      !isCurrent() ||
      !source ||
      typeof source.text !== 'string' ||
      !isRefList(source.parentRefs)
    ) {
      return false;
    }
    const { kind, text, parentRefs, krSnapshot } = source;
    const parents = [...parentRefs];
    if (
      kind !== 'goal' &&
      kind !== 'key-result' &&
      ((kind !== 'transfer' && kind !== 'reply') || parents.length === 0)
    ) {
      return false;
    }
    ancestors.add(ref);
    for (const parent of parents) {
      if (!(await visit(parent))) {
        return false;
      }
    }
    if (kind === 'transfer' && krSnapshot) {
      const parent = parents.length === 1 ? sources.get(parents[0]) : undefined;
      if (
        parent?.kind !== 'key-result' ||
        parent.text !== text ||
        !sameSnapshot(krSnapshot, parent.krSnapshot)
      )
        return false;
    }
    ancestors.delete(ref);
    sources.set(ref, {
      kind,
      text,
      parentRefs: parents,
      ...(krSnapshot && { krSnapshot }),
    });
    return true;
  };

  try {
    for (const ref of refs) {
      if (!(await visit(ref))) {
        return undefined;
      }
    }
    return sources;
  } catch {
    return undefined;
  }
};

export const matchesDialogueSources = (
  expected: ReadonlyMap<string, AssistantSource>,
  current: ReadonlyMap<string, AssistantSource>,
): boolean => {
  for (const [ref, source] of expected) {
    const latest = current.get(ref);
    if (
      !latest ||
      latest.kind !== source.kind ||
      latest.text !== source.text ||
      latest.krSnapshot?.bytes !== source.krSnapshot?.bytes ||
      latest.krSnapshot?.wipeBytes !== source.krSnapshot?.wipeBytes ||
      latest.parentRefs.length !== source.parentRefs.length ||
      latest.parentRefs.some((parent, index) => parent !== source.parentRefs[index])
    ) {
      return false;
    }
  }
  return true;
};
import { randomUUID } from 'node:crypto';

export interface SentTurn {
  turn: AssistantDialogueTurn;
  sources: Map<string, AssistantSource>;
}

export const getDialogueHistory = (
  turns: ReadonlyMap<string, SentTurn>,
  ids: readonly string[],
): SentTurn[] | undefined => {
  const history: SentTurn[] = [];
  for (const id of new Set(ids)) {
    const previous = turns.get(id);
    if (!previous?.turn.response) {
      return undefined;
    }
    history.push(previous);
  }
  return history;
};
