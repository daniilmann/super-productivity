import type { WebFrameMain } from 'electron';
import type { AssistantDialogue } from './assistant-dialogue';
import type { C1Drafts } from './c1-drafts';
import type { AssistantConsentBroker } from './consent-broker';
import { isUuid } from './kr-format';
import { hasOnlyFields } from './dialogue-response';
import type {
  AssistantC1Api,
  AssistantC1Availability,
  AssistantC1Preview,
} from './surface-api';

interface C1CommandPorts {
  dialogue?: AssistantDialogue;
  broker?: AssistantConsentBroker;
  drafts: C1Drafts;
  recoverMeasurements: (
    sender: WebFrameMain,
    attemptId?: string,
  ) => ReturnType<AssistantC1Api['recoverMeasurements']>;
  getAvailability: () => Promise<AssistantC1Availability>;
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
  recoverMeasurements,
  getAvailability,
  setCredential,
}: C1CommandPorts): C1CommandHandler => {
  const exchange = dialogue ?? broker;
  const preview = (
    sender: WebFrameMain,
    text: string,
    transferRef?: string | null,
  ): Promise<AssistantC1Preview | undefined> | AssistantC1Preview => {
    if (dialogue) return drafts.preview(sender, text, transferRef);
    if (transferRef !== undefined) {
      broker?.revokeCurrentPreview();
      return {};
    }
    return {
      preview: drafts.hasKeyResult() ? undefined : broker?.createPreview(sender, text),
    };
  };
  const handlers = new Map<string, C1Command>([
    ['initialize-draft', withoutArgs(drafts.initialize)],
    ['retry-draft-read', withoutArgs(drafts.retryRead)],
    ['accept-draft-replacement', withoutArgs(drafts.acceptReplacement)],
    [
      'remove-key-result',
      withoutArgs((sender) => {
        dialogue?.invalidateMeasurementPreview(sender);
        drafts.removeKeyResult(sender);
      }),
    ],
    ['availability', getAvailability],
    [
      'recover-measurements',
      (sender, value, hasNoExtra) => {
        if (!hasNoExtra) return undefined;
        if (value === undefined) return recoverMeasurements(sender);
        return isUuid(value) ? recoverMeasurements(sender, value) : undefined;
      },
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
        drafts.cancel(sender);
        broker?.revokeCurrentPreview();
        return undefined;
      },
    ],
    [
      'cancel',
      (sender) => {
        drafts.cancel(sender);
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
