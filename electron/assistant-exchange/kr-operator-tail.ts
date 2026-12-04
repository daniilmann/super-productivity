import type {
  KrLiveCut,
  KrOperatorTailPort,
  KrPosition,
} from '../../src/app/plugins/assistant-kr-readback-ports';
import type { KrArchiveIdentity } from './kr-capture-protocol';
import type { KrRetainedCapture } from './kr-capture-store';
import { openRetainedKrCapture } from './kr-capture-store';
import { jcs } from './kr-format';
import { bindKrLiveCut, sameKrPosition } from './kr-live-cut';

const bindCut = async (
  retained: KrRetainedCapture,
  row: Pick<KrPosition, 'serverSeq' | 'opId'>,
): Promise<Pick<KrLiveCut, 'cut' | 'observedHead'> | undefined> =>
  bindKrLiveCut(
    {
      initial: retained.capture.initial,
      readback: {
        head: retained.capture.head.serverSeq,
        operations: retained.capture.rows.map(({ position }) => position),
      },
      isCurrent: retained.isCurrent,
      refreshHead: () => Promise.resolve(retained.isCurrent()),
    },
    row,
  );

export const openKrOperatorCut = async (
  root: string,
  identity: KrArchiveIdentity,
  row: Pick<KrPosition, 'serverSeq' | 'opId'>,
): Promise<(KrRetainedCapture & Pick<KrLiveCut, 'cut' | 'observedHead'>) | undefined> => {
  const retained = openRetainedKrCapture(root, identity);
  const bound = retained && (await bindCut(retained, row));
  return bound && { ...retained, cut: bound.cut, observedHead: bound.observedHead };
};

export const createKrOperatorTailPort = (
  root: string,
  identity: KrArchiveIdentity,
): KrOperatorTailPort => ({
  readVerifiedTail: async (request, sink) => {
    try {
      if (jcs(request.scope) !== jcs(identity.scope)) return false;
      const retained = await openKrOperatorCut(root, identity, request.cut);
      if (
        !retained ||
        !sameKrPosition(retained.cut, request.cut) ||
        !sameKrPosition(retained.observedHead, request.observedHead)
      )
        return false;
      for (const { position, wire } of retained.capture.rows.slice(
        retained.cut.serverSeq,
      )) {
        if (!retained.isCurrent()) return false;
        const op = JSON.parse(wire) as Parameters<typeof sink>[1];
        // Freeze nested wire headers as well as the operation itself.
        Object.freeze(op.vectorClock);
        if (op.entityIds) Object.freeze(op.entityIds);
        await sink(Object.freeze(position), Object.freeze(op));
      }
      return retained.isCurrent();
    } catch {
      return false;
    }
  },
});
