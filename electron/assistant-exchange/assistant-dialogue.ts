import {
  createAssistantBinding,
  getAssistantAvailability,
  getPinnedAssistantRecipient,
  isSameAssistantRecipient,
  isSameAssistantSurface,
  MAX_TURN_BYTES,
  readAssistantCredential,
  type PendingPreview,
} from './assistant-binding';
import type { AssistantSurface } from './consent-broker';
import {
  getDialogueHistory,
  matchesDialogueSources,
  readDialogueSources,
  readDraftInput,
  type AssistantDraftInput,
  type AssistantSource,
  type SentTurn,
} from './dialogue-provenance';
import { readDialogueReply, type AssistantDialogueResponse } from './dialogue-response';

import {
  createMeasurementPackage,
  measurementScope,
  mergeRecoveredDecisions,
  registerMeasurementOffer,
  type AssistantVerifiedMeasurement,
} from './measurement-package';

import type {
  AssistantDialogue,
  AssistantDialoguePorts,
  AssistantDialogueStatus,
} from './dialogue-api';
export type {
  AssistantDialogue,
  AssistantDialoguePorts,
  AssistantDialogueRuntime,
  AssistantDialogueStatus,
  AssistantDialogueTurn,
  AssistantDialogueView,
  AssistantOfferedMeasurement,
} from './dialogue-api';

interface PreparedTurn {
  draft: AssistantDraftInput;
  binding: PendingPreview;
  sources: Map<string, AssistantSource>;
  stop?: () => void;
  dispatched: boolean;
}

interface DialogueSession {
  surface: AssistantSurface;
  draft: string;
  revision: number;
  current?: PreparedTurn;
  turns: Map<string, SentTurn>;
  outcomes: Map<string, AssistantDialogueStatus>;
  offered: Map<string, AssistantVerifiedMeasurement>;
  measurements?: ReturnType<typeof createMeasurementPackage>;
}

const DEFAULT_TURN_TIMEOUT_MS = 120_000;
const STOPPED = Symbol('assistant turn stopped');

const revokeCurrent = (session: DialogueSession): void => {
  session.revision++;
  const current = session.current;
  session.current = undefined;
  if (!current) {
    return;
  }
  current.stop?.();
  session.outcomes.set(current.binding.shown.bindingId, {
    status: current.dispatched ? 'unknown' : 'denied',
  });
};

export const createAssistantDialogue = (
  ports: AssistantDialoguePorts,
): AssistantDialogue => {
  let session: DialogueSession | undefined;

  const revoke = (): void => {
    if (session) {
      revokeCurrent(session);
      session.measurements?.invalidate();
      session = undefined;
    }
  };

  const getSession = (): DialogueSession | undefined => {
    const liveSurface = ports.getLiveSurface();
    if (!liveSurface) {
      revoke();
      return undefined;
    }
    if (!session || !isSameAssistantSurface(session.surface, liveSurface)) {
      revoke();
      const active: DialogueSession = {
        surface: { ...liveSurface },
        draft: '',
        revision: 0,
        turns: new Map(),
        outcomes: new Map(),
        offered: new Map(),
      };
      session = active;
      const scope = measurementScope(liveSurface);
      if (scope) {
        active.measurements = createMeasurementPackage(
          scope,
          ports,
          active.offered,
          () => getSession() === active,
        );
      }
    }
    return session;
  };

  const sessionFor = (senderFrame: object): DialogueSession | undefined => {
    const active = getSession();
    return active?.surface.senderFrame === senderFrame ? active : undefined;
  };

  const updateDraft: AssistantDialogue['updateDraft'] = async (senderFrame, input) => {
    const active = sessionFor(senderFrame);
    if (!active) {
      return undefined;
    }
    revokeCurrent(active);
    const revision = active.revision;
    const isCurrent = (): boolean =>
      getSession() === active && active.revision === revision;
    const draft = readDraftInput(input);
    const recipient = getPinnedAssistantRecipient(ports.getRecipient);
    if (!draft || !recipient || Buffer.byteLength(draft.text) > MAX_TURN_BYTES) {
      return undefined;
    }
    const history = getDialogueHistory(active.turns, draft.historyTurnIds ?? []);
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
    const sources = await readDialogueSources(
      active.surface,
      refs,
      ports.readSource,
      isCurrent,
    );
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
    const currentRecipient = getPinnedAssistantRecipient(ports.getRecipient);
    if (!currentRecipient || !isSameAssistantRecipient(recipient, currentRecipient)) {
      return undefined;
    }

    const context: { ref: string; text: string }[] = [];
    const keyResult = draft.krRef && sources.get(draft.krRef);
    if (keyResult && draft.krRef) {
      context.push({ ref: draft.krRef, text: keyResult.text });
    }
    const binding = createAssistantBinding(
      JSON.stringify({
        input: draft.text,
        context,
        history: history.map(({ turn }) => turn),
      }),
      recipient,
    );
    if (!binding) {
      return undefined;
    }
    active.draft = draft.text;
    active.current = {
      draft,
      binding,
      sources,
      dispatched: false,
    };
    return { ...binding.shown, recipient: { ...recipient } };
  };

  const validateSources = async (
    active: DialogueSession,
    request: PreparedTurn,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    const sources = await readDialogueSources(
      active.surface,
      request.sources.keys(),
      ports.readSource,
      isCurrent,
    );
    return !!sources && matchesDialogueSources(request.sources, sources);
  };

  const admitResponse = async (
    active: DialogueSession,
    request: PreparedTurn,
    response: AssistantDialogueResponse,
    isCurrent: () => boolean,
  ): Promise<AssistantDialogueStatus> => {
    const { bindingId, recipient } = request.binding.shown;
    // Each registration crosses the admission boundary separately. A revoke can
    // let that call finish, but prevents the next call and removes the reply.
    for (const proposal of response.proposals) {
      const valid = await validateSources(active, request, isCurrent);
      if (!isCurrent() || !valid) {
        return { status: 'failed', reason: 'invalid-response' };
      }
      const snapshot = request.sources.get(proposal.krRef)?.krSnapshot;
      const offer = await registerMeasurementOffer(
        ports,
        active.surface,
        bindingId,
        recipient,
        proposal,
        snapshot && { text: request.draft.text, snapshot, isCurrent },
      );
      if (offer && isCurrent() && !active.offered.has(offer.proposalId)) {
        active.offered.set(offer.proposalId, offer);
      }
    }
    return { status: 'sent' };
  };

  const dispatch = async (
    active: DialogueSession,
    request: PreparedTurn,
    credential: string,
    isCurrent: () => boolean,
  ): Promise<void> => {
    const { bindingId, recipient } = request.binding.shown;
    const turn = { turnId: bindingId, input: request.draft.text };
    active.turns.set(bindingId, { turn, sources: request.sources });
    request.dispatched = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<typeof STOPPED>((resolve) => {
      request.stop = () => {
        resolve(STOPPED);
      };
      timer = setTimeout(() => {
        if (isCurrent()) {
          revokeCurrent(active);
        }
      }, ports.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
    });

    let outcome: AssistantDialogueStatus = { status: 'unknown' };
    let response: AssistantDialogueResponse | undefined;
    try {
      const raw: unknown = await Promise.race([
        stopped,
        ports.post(
          { recipient: { ...recipient }, body: request.binding.bytes },
          credential,
        ),
      ]);
      if (raw === STOPPED || !isCurrent()) {
        return;
      }
      const reply = readDialogueReply(
        raw,
        request.draft.text,
        request.draft.krRef,
        request.draft.transferRef === undefined,
      );
      if ('failure' in reply) {
        outcome = reply.failure;
      } else {
        response = reply.response;
        outcome = response.proposals.length
          ? await admitResponse(active, request, response, isCurrent)
          : (await validateSources(active, request, isCurrent))
            ? { status: 'sent' }
            : { status: 'failed', reason: 'invalid-response' };
      }
    } catch {
      // A transport or registration exception cannot prove that the effect failed.
      outcome = { status: 'unknown' };
    } finally {
      clearTimeout(timer);
      request.stop = undefined;
    }

    if (isCurrent()) {
      if (response && outcome.status === 'sent') {
        active.turns.set(bindingId, {
          turn: { ...turn, response },
          sources: request.sources,
        });
      }
      active.outcomes.set(bindingId, outcome);
      active.current = undefined;
    }
  };

  const send: AssistantDialogue['send'] = async (senderFrame, bindingId) => {
    const active = sessionFor(senderFrame);
    const known = active?.outcomes.get(bindingId);
    if (known) {
      return { ...known };
    }
    const request = active?.current;
    if (!active || !request || request.binding.shown.bindingId !== bindingId) {
      return { status: 'denied' };
    }

    active.outcomes.set(bindingId, { status: 'pending' });
    const recipient = request.binding.shown.recipient;
    const isCurrent = (): boolean =>
      getSession() === active && active.current === request;
    const credential = await readAssistantCredential(
      ports.readCredential,
      active.surface,
      recipient,
    );
    const valid = credential && (await validateSources(active, request, isCurrent));
    const pinned = getPinnedAssistantRecipient(ports.getRecipient);
    if (!isCurrent()) {
      return { status: 'denied' };
    }
    if (
      !credential ||
      !valid ||
      !pinned ||
      !isSameAssistantRecipient(recipient, pinned) ||
      [...request.sources].some(
        ([ref, source]) =>
          source.kind === 'key-result' && ports.canWriteMeasurement?.(ref) === false,
      )
    ) {
      revokeCurrent(active);
      return { status: 'denied' };
    }
    void dispatch(active, request, credential, isCurrent);
    return { status: 'pending' };
  };

  return {
    updateDraft,
    send,
    getAvailability: () => getAssistantAvailability(() => getSession()?.surface, ports),
    getStatus: (senderFrame, bindingId) => ({
      ...(sessionFor(senderFrame)?.outcomes.get(bindingId) ?? { status: 'denied' }),
    }),
    getDialogue: (senderFrame) => {
      const active = sessionFor(senderFrame);
      if (!active) {
        return undefined;
      }
      return {
        draft: active.draft,
        turns: Array.from(active.turns.values(), ({ turn }) => structuredClone(turn)),
        measurements: Array.from(active.offered.values(), (offer) =>
          structuredClone(offer),
        ),
        ...(active.measurements && {
          measurementState: {
            available: active.measurements.available,
            ...(ports.reviewMeasurement && { canReview: true as const }),
            attempts: active.measurements.listAttempts(),
          },
        }),
      };
    },
    previewMeasurements: (senderFrame, choices) =>
      sessionFor(senderFrame)?.measurements?.preview(choices),
    applyMeasurements: (senderFrame, preview) =>
      sessionFor(senderFrame)?.measurements?.apply(preview),
    checkMeasurementDecision: (senderFrame, proposalId) =>
      sessionFor(senderFrame)?.measurements?.checkDecision(proposalId),
    measurementStatus: (senderFrame, attemptId) =>
      sessionFor(senderFrame)?.measurements?.status(attemptId),
    reviewMeasurement: (senderFrame, proposalId, action) =>
      sessionFor(senderFrame)?.measurements?.review(proposalId, action),
    restoreMeasurementDecisions: (senderFrame, decisions) => {
      const active = sessionFor(senderFrame);
      if (active?.measurements) mergeRecoveredDecisions(active.offered, decisions);
    },
    restoreMeasurementReceipts: (senderFrame, receipts) =>
      sessionFor(senderFrame)?.measurements?.restoreReceipts(receipts),
    invalidateMeasurementPreview: (senderFrame) =>
      sessionFor(senderFrame)?.measurements?.invalidate(),
    cancel: (senderFrame, bindingId) => {
      const active = sessionFor(senderFrame);
      if (
        active &&
        (bindingId === undefined || active.current?.binding.shown.bindingId === bindingId)
      ) {
        revokeCurrent(active);
        active.measurements?.invalidate();
      }
    },
    revoke,
  };
};
