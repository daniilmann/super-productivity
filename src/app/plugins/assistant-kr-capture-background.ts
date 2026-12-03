import type {
  KrCaptureBinding,
  KrCaptureCommand,
  KrCapturePreload,
} from '../../../electron/assistant-exchange/kr-capture-protocol';
import type { KrLine } from '../../../electron/assistant-exchange/kr-host-protocol';
import type { KrCapturePage } from './assistant-kr-authenticated-reader';
import {
  describeKrCapturePage,
  describeKrCaptureStock,
} from './assistant-kr-capture-descriptors';
import type {
  KrHostObservation,
  KrPosition,
  KrReadAuthorityPort,
} from './assistant-kr-readback-ports';
import { bindKrSessionAuthority } from './assistant-kr-session-authority';

interface CaptureSource {
  watch(
    wake: () => void,
    invalidate: (cursorChanged?: boolean) => void,
    reset: () => void,
  ): void;
  ready(): boolean;
  client(): Promise<string | null>;
  read(
    scope: KrLine,
    isCurrent: () => boolean,
    authority: KrReadAuthorityPort,
    page: KrCapturePage,
  ): Promise<KrHostObservation | undefined>;
  confirm(
    scope: KrLine,
    head: KrPosition,
    isCurrent: () => boolean,
    authority: KrReadAuthorityPort,
  ): Promise<boolean>;
}

export const connectKrCapture = (port: KrCapturePreload, source: CaptureSource): void => {
  let binding: KrCaptureBinding | null = null;
  let revision = 0;
  let enabled = false;
  let pending = false;
  let running = false;
  let retained: { head: KrPosition; client: string } | undefined;

  const write = (
    current: KrCaptureBinding,
    command: KrCaptureCommand,
  ): Promise<boolean> => port.write(current.id, command).catch(() => false);

  const invalidate = (): void => {
    revision++;
    if (binding) void write(binding, { action: 'invalidate' });
  };

  const capture = async (current: KrCaptureBinding): Promise<void> => {
    const at = revision;
    const live = (): boolean =>
      at === revision && current === binding && enabled && source.ready();
    const { scope } = current.authority;
    const { authority, isCurrent } = bindKrSessionAuthority(
      scope,
      current.authority,
      live,
    );
    const client = await source.client();
    if (!client || !isCurrent()) return;

    if (retained?.client === client) {
      const { head } = retained;
      if (await source.confirm(scope, head, isCurrent, authority)) {
        if (isCurrent() && (await source.client()) === client && isCurrent())
          await write(current, { action: 'confirm', head });
        return;
      }
    }

    retained = undefined;
    if (!isCurrent() || !(await write(current, { action: 'begin' }))) return;
    let committed = false;
    try {
      const observation = await source.read(
        scope,
        isCurrent,
        authority,
        async (wire, ops) => {
          const rows = await describeKrCapturePage(wire, ops);
          return isCurrent() && (await write(current, { action: 'page', rows }));
        },
      );
      if (!observation?.isCurrent()) return;
      const physical = await describeKrCaptureStock(observation.current);
      const last = observation.readback.operations.at(-1);
      if (!last) return;
      const { serverSeq: head, opId, wireDigest } = last;
      if (
        !observation.isCurrent() ||
        !(await write(current, { action: 'prepare', head, physical })) ||
        (await source.client()) !== client ||
        !(await observation.refreshHead()) ||
        !observation.isCurrent()
      )
        return;
      if (await write(current, { action: 'commit', head })) {
        committed = true;
        if (isCurrent())
          retained = { head: { serverSeq: head, opId, wireDigest }, client };
      }
    } finally {
      if (!committed && current === binding && at === revision)
        await write(current, { action: 'invalidate' });
    }
  };

  const drain = async (): Promise<void> => {
    running = true;
    try {
      while (pending && enabled && binding && source.ready()) {
        pending = false;
        await capture(binding).catch(() => undefined);
      }
    } finally {
      running = false;
    }
  };

  const wake = (): void => {
    pending = true;
    if (!running)
      queueMicrotask(() => {
        if (!running) void drain();
      });
  };

  port.connect((next) => {
    if (next?.id === binding?.id) return;
    binding = next;
    revision++;
    retained = undefined;
    if (binding) wake();
  });
  source.watch(
    () => {
      enabled = true;
      wake();
    },
    (cursorChanged?: boolean) => {
      if (cursorChanged !== true) enabled = false;
      invalidate();
      if (enabled) wake();
    },
    () => {
      retained = undefined;
      invalidate();
      wake();
    },
  );
};
