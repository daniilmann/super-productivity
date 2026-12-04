import type {
  KrLiveCut,
  KrPosition,
  KrServerReadback,
} from '../../src/app/plugins/assistant-kr-readback-ports';

const exactPosition = ({ serverSeq, opId, wireDigest }: KrPosition): KrPosition => ({
  serverSeq,
  opId,
  wireDigest,
});

export const sameKrPosition = (a: KrPosition, b: KrPosition): boolean =>
  a.serverSeq === b.serverSeq && a.opId === b.opId && a.wireDigest === b.wireDigest;

/** SQL supplies coordinates. Digest evidence comes from a verified observation. */
export const bindKrLiveCut = async <
  T extends Pick<KrServerReadback, 'head'> & {
    readonly operations: readonly KrPosition[];
  },
>(
  observation: {
    readonly readback: T;
    readonly initial?: KrLiveCut['initial'];
    isCurrent(): boolean;
    refreshHead(): Promise<boolean>;
  },
  sqlRow: Pick<KrPosition, 'serverSeq' | 'opId'>,
): Promise<(Omit<KrLiveCut, 'readback'> & { readonly readback: T }) | undefined> => {
  const { readback } = observation;
  if (!Number.isSafeInteger(sqlRow.serverSeq) || sqlRow.serverSeq < 1) return undefined;
  const cut = readback.operations.at(sqlRow.serverSeq - 1);
  const head = readback.operations.at(readback.head - 1);
  if (
    cut?.serverSeq !== sqlRow.serverSeq ||
    cut.opId !== sqlRow.opId ||
    head?.serverSeq !== readback.head
  )
    return undefined;
  if (!(await observation.refreshHead()) || !observation.isCurrent()) return undefined;
  return {
    cut: exactPosition(cut),
    initial: observation.initial,
    observedHead: exactPosition(head),
    readback,
  };
};
