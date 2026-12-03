import {
  createAssistantBinding,
  getPinnedAssistantRecipient,
  isSameAssistantRecipient,
  MAX_TURN_BYTES,
  type PendingPreview,
} from './assistant-binding';
import type { AssistantSurface } from './consent-broker';
import type { AssistantDialoguePorts, AssistantOAuthPort } from './dialogue-api';
import {
  getDialogueHistory,
  matchesDialogueSources,
  readDialogueSources,
  readDraftInput,
  type AssistantDraftInput,
  type AssistantSource,
  type SentTurn,
} from './dialogue-provenance';

type Account = ReturnType<AssistantOAuthPort['getAccount']>;

interface PreparedPreview {
  draft: AssistantDraftInput;
  sources: Map<string, AssistantSource>;
  binding: PendingPreview;
  account: Account;
}

interface PreviewPorts extends Pick<
  AssistantDialoguePorts,
  'getRecipient' | 'readSource' | 'oauth' | 'prepareTurn'
> {
  getAccount: () => Account;
}

export const prepareDialoguePreview = async (
  { getRecipient, readSource, oauth, prepareTurn, getAccount }: PreviewPorts,
  { surface, turns }: { surface: AssistantSurface; turns: ReadonlyMap<string, SentTurn> },
  input: AssistantDraftInput,
  isCurrent: () => boolean,
): Promise<PreparedPreview | undefined> => {
  const draft = readDraftInput(input);
  const recipient = getPinnedAssistantRecipient(getRecipient);
  if (!draft || !recipient || Buffer.byteLength(draft.text) > MAX_TURN_BYTES) {
    return undefined;
  }
  const history = getDialogueHistory(turns, draft.historyTurnIds ?? []);
  if (!history) {
    return undefined;
  }
  const refs = new Set<string>();
  for (const ref of [draft.krRef, draft.transferRef]) {
    if (ref !== undefined) {
      refs.add(ref);
    }
  }
  for (const previous of history) {
    for (const ref of previous.sources.keys()) {
      refs.add(ref);
    }
  }
  const sources = await readDialogueSources(surface, refs, readSource, isCurrent);
  if (
    !sources ||
    !isCurrent() ||
    (draft.krRef !== undefined && sources.get(draft.krRef)?.kind !== 'key-result') ||
    (draft.transferRef !== undefined &&
      (sources.get(draft.transferRef)?.kind !== 'transfer' ||
        sources.get(draft.transferRef)?.text !== draft.text)) ||
    !history.every((previous) => matchesDialogueSources(previous.sources, sources))
  ) {
    return undefined;
  }
  const currentRecipient = getPinnedAssistantRecipient(getRecipient);
  if (!currentRecipient || !isSameAssistantRecipient(recipient, currentRecipient)) {
    return undefined;
  }

  const context: { ref: string; text: string }[] = [];
  const keyResult = draft.krRef && sources.get(draft.krRef);
  if (keyResult && draft.krRef) {
    context.push({ ref: draft.krRef, text: keyResult.text });
  }
  const payload = JSON.stringify({
    input: draft.text,
    context,
    history: history.map(({ turn }) => turn),
  });
  const account = getAccount();
  const binding =
    (!oauth || account) &&
    createAssistantBinding(prepareTurn?.(payload) ?? payload, recipient);
  if (!binding) return undefined;
  return { draft, sources, binding, account };
};
