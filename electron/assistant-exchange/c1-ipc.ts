import type { BrowserWindow, WebFrameMain } from 'electron';
import type { AssistantDialogue } from './assistant-dialogue';
import type { C1Drafts } from './c1-drafts';
import { assistantUnavailable } from './consent-broker';
import type { AssistantConsentBroker, AssistantSurface } from './consent-broker';
import type { KrProfileSetup } from './kr-profile-setup';
import type { KrSelection } from './kr-selection';
import type { OpenKrJournal } from './kr-projection-watch';
import { isUuid } from './kr-format';
import type { AssistantMeasurementRecovery } from './measurement-model';
import { hasOnlyFields } from './dialogue-response';
import type {
  AssistantC1Api,
  AssistantC1Availability,
  AssistantC1Preview,
} from './surface-api';

interface C1CommandPorts {
  dialogue?: AssistantDialogue;
  broker?: AssistantConsentBroker;
  drafts?: C1Drafts;
  profile: ReturnType<typeof createC1ProfileCommands>;
  selection?: KrSelection;
  isCurrent: (sender: WebFrameMain) => boolean;
  recoverMeasurements: (
    sender: WebFrameMain,
    attemptId?: string,
  ) => ReturnType<AssistantC1Api['recoverMeasurements']>;
  openJournal?: (sender: WebFrameMain, proposalId: string) => boolean;
  credentialAvailable: () => boolean;
  setCredential: (credential: string) => Promise<boolean>;
}

type C1Command = (sender: WebFrameMain, value: unknown, hasNoExtra: boolean) => unknown;

const withoutArgs =
  (run: (sender: WebFrameMain) => unknown): C1Command =>
  (sender, value, hasNoExtra) =>
    value === undefined && hasNoExtra ? run(sender) : undefined;

export const createC1Commands = ({
  dialogue,
  broker,
  drafts,
  profile,
  selection,
  isCurrent,
  recoverMeasurements,
  openJournal,
  credentialAvailable,
  setCredential,
}: C1CommandPorts): C1CommandHandler => {
  const exchange = dialogue ?? broker;
  const getAvailability = async (): Promise<AssistantC1Availability> => ({
    ...((await exchange?.getAvailability()) ??
      assistantUnavailable('adapter-unavailable')),
    canSetCredential: credentialAvailable(),
  });
  const preview = (
    sender: WebFrameMain,
    text: string,
    transferRef?: string | null,
  ): Promise<AssistantC1Preview | undefined> | AssistantC1Preview => {
    if (dialogue && drafts) return drafts.preview(sender, text, transferRef);
    if (transferRef !== undefined) {
      broker?.revokeCurrentPreview();
      return {};
    }
    return {
      preview: drafts?.hasKeyResult() ? undefined : broker?.createPreview(sender, text),
    };
  };
  const handlers = new Map<string, C1Command>([
    ...['profile-state', 'choose-profile', 'revoke-profile', 'create-profile-key'].map(
      (command): [string, C1Command] => [
        command,
        withoutArgs(() => profile.run(command)),
      ],
    ),
    ['authorize-key-result', withoutArgs(() => selection?.authorize() ?? true)],
    [
      'initialize-draft',
      withoutArgs(async (sender) => {
        const initial = await drafts?.initialize(sender);
        return initial && selection ? { ...initial, needsWriteAdmission: true } : initial;
      }),
    ],
    ['retry-draft-read', withoutArgs((sender) => drafts?.retryRead(sender))],
    ['accept-draft-replacement', withoutArgs(() => drafts?.acceptReplacement())],
    [
      'remove-key-result',
      withoutArgs(async (sender) => {
        if (drafts?.hasKeyResult() && selection) {
          const removed = selection.remove();
          dialogue?.invalidateMeasurementPreview(sender);
          if (!(await removed) || !isCurrent(sender)) return false;
        }
        dialogue?.invalidateMeasurementPreview(sender);
        return drafts?.removeKeyResult(sender) ?? true;
      }),
    ],
    ['availability', withoutArgs(getAvailability)],
    [
      'recover-measurements',
      (sender, value, hasNoExtra) => {
        if (!hasNoExtra) return undefined;
        if (value === undefined) return recoverMeasurements(sender);
        return isUuid(value) ? recoverMeasurements(sender, value) : undefined;
      },
    ],
    [
      'open-journal',
      (sender, value, hasNoExtra) =>
        hasNoExtra && isUuid(value) ? openJournal?.(sender, value) : false,
    ],
    [
      'check-measurement-decision',
      (sender, value, hasNoExtra) =>
        hasNoExtra && isUuid(value)
          ? dialogue?.checkMeasurementDecision(sender, value)
          : undefined,
    ],
    ['dialogue', (sender) => dialogue?.getDialogue(sender)],
    [
      'preview',
      (sender, value, hasNoExtra) => {
        if (!hasNoExtra) return undefined;
        if (typeof value === 'string') return preview(sender, value);
        if (
          hasOnlyFields(value, ['text', 'transferRef']) &&
          typeof value.text === 'string'
        ) {
          return preview(
            sender,
            value.text,
            isUuid(value.transferRef) ? value.transferRef : null,
          );
        }
        drafts?.cancel(sender);
        broker?.revokeCurrentPreview();
        return undefined;
      },
    ],
    [
      'cancel',
      (sender) => {
        drafts?.cancel(sender);
        broker?.revokeCurrentPreview();
      },
    ],
    [
      'send',
      (sender, value) =>
        typeof value === 'string' ? exchange?.send(sender, value) : undefined,
    ],
    [
      'status',
      (sender, value) =>
        typeof value === 'string' ? exchange?.getStatus(sender, value) : undefined,
    ],
    [
      'preview-measurements',
      (sender, value, hasNoExtra) =>
        hasNoExtra ? dialogue?.previewMeasurements(sender, value) : undefined,
    ],
    [
      'apply-measurements',
      (sender, value, hasNoExtra) =>
        hasNoExtra ? dialogue?.applyMeasurements(sender, value) : undefined,
    ],
    [
      'review-measurement',
      (sender, value, hasNoExtra) =>
        hasNoExtra &&
        hasOnlyFields(value, ['proposalId', 'action']) &&
        isUuid(value.proposalId) &&
        (value.action === 'rejected' ||
          value.action === 'deferred' ||
          value.action === 'reconsider')
          ? dialogue?.reviewMeasurement(sender, value.proposalId, value.action)
          : undefined,
    ],
    [
      'measurement-status',
      (sender, value, hasNoExtra) =>
        hasNoExtra && typeof value === 'string'
          ? dialogue?.measurementStatus(sender, value)
          : undefined,
    ],
    [
      'set-credential',
      (_sender, value, hasNoExtra) =>
        hasNoExtra && typeof value === 'string' && value.length <= 4096
          ? setCredential(value)
          : false,
    ],
  ]);

  return (sender, command, value, hasNoExtra) =>
    typeof command === 'string'
      ? handlers.get(command)?.(sender, value, hasNoExtra)
      : undefined;
};

type C1CommandHandler = (
  sender: WebFrameMain,
  command: unknown,
  value: unknown,
  hasNoExtra: boolean,
) => unknown;

export const bindC1Recovery =
  (
    krRef: string | undefined,
    recover:
      | ((krRef: string) => Promise<AssistantMeasurementRecovery | undefined>)
      | undefined,
    getSurface: () => AssistantSurface | undefined,
    dialogue: AssistantDialogue | undefined,
  ): C1CommandPorts['recoverMeasurements'] =>
  async (sender, attemptId) => {
    if (getSurface()?.senderFrame !== sender) return undefined;
    if (!krRef || !recover) return { completeness: 'complete', receipts: [] };
    const result = await recover(krRef).catch(() => undefined);
    if (getSurface()?.senderFrame !== sender) return undefined;
    if (!result) return { completeness: 'partial', receipts: [] };
    dialogue?.restoreMeasurementDecisions(sender, result.decisions);
    dialogue?.restoreMeasurementReceipts(sender, result.receipts);
    return {
      completeness:
        !attemptId || result.receipts.some((receipt) => receipt.attemptId === attemptId)
          ? result.completeness
          : 'partial',
      receipts: result.receipts,
    };
  };

export const bindC1Journal =
  (
    window: BrowserWindow,
    open: OpenKrJournal | undefined,
    getSurface: () => AssistantSurface | undefined,
    dialogue: AssistantDialogue | undefined,
  ): C1CommandPorts['openJournal'] =>
  (sender, proposalId) => {
    const current = (): boolean => getSurface()?.senderFrame === sender;
    if (
      !current() ||
      !dialogue
        ?.getDialogue(sender)
        ?.measurements.some((offer) => offer.proposalId === proposalId)
    )
      return false;
    const opened = open?.(proposalId, current, () => {
      if (current()) window.show();
    });
    if (opened) {
      window.hide();
      window.getParentWindow()?.focus();
    }
    return opened ?? false;
  };

export const createC1ProfileCommands = (
  setup: KrProfileSetup | undefined,
  window: BrowserWindow,
  setupOnly: boolean,
): {
  run: (command: unknown) => Promise<unknown>;
  pending: () => boolean;
  cancel: () => void;
} => {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let pending = false;
  const actions = new Map<string, () => Promise<unknown>>([
    ['choose-profile', () => setup?.choose(window, signal) ?? Promise.resolve(false)],
    ['revoke-profile', () => setup?.revoke(window, signal) ?? Promise.resolve(false)],
    ['create-profile-key', () => setup?.createKey(signal) ?? Promise.resolve(undefined)],
  ]);
  return {
    pending: () => pending,
    cancel: () => {
      lifetime.abort();
    },
    run: async (command) => {
      if (!setup || signal.aborted || pending || typeof command !== 'string')
        return undefined;
      if (command === 'profile-state')
        return { admitted: setup.hasAdmission(), setupOnly };
      const action = actions.get(command);
      if (!action) return undefined;
      pending = true;
      try {
        return await action();
      } catch {
        return undefined;
      } finally {
        pending = false;
      }
    },
  };
};
