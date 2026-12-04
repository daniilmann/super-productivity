import { FACT, fitsRecord, isKrRef, isRecord, isUuid } from './kr-format';

/** A display snapshot from the desktop host. It cannot authorize an assistant action. */
export interface AssistantKrDisplay {
  /** Each admitted snapshot has a new revision. Null withdraws the previous snapshot. */
  readonly revision: string | null;
  readonly incomplete: boolean;
  readonly history: readonly AssistantKrDisplayRow[];
  readonly measurements: readonly AssistantKrDisplayMeasurement[];
}

export interface AssistantKrDisplayRow {
  readonly proposalId: string;
  readonly status:
    | 'offered'
    | 'deferred'
    | 'rejected'
    | 'applied'
    | 'saved'
    | 'deleted'
    | 'incomplete';
  readonly offered: {
    readonly krRef: string;
    readonly value: number;
    readonly at: number;
    readonly quoteRef: { readonly start: number; readonly end: number };
    readonly agent: { readonly providerId: string; readonly model: string };
  };
  readonly decision?:
    | { readonly status: 'approved'; readonly approvedValue: string }
    | { readonly status: 'rejected' | 'deferred' };
}

/** A currently applicable displayed measurement. */
export interface AssistantKrDisplayMeasurement {
  readonly key: string;
  readonly krKey: string;
  readonly proposalId: string;
  readonly value: string;
  readonly at: number;
  readonly confirmation: 'applied' | 'saved';
}

export const incompleteKrDisplay: AssistantKrDisplay = {
  revision: null,
  incomplete: true,
  history: [],
  measurements: [],
};

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && fitsRecord(value);
const isTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  Number.isFinite(new Date(value).getTime());
const isOffset = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const decisionFrom = (value: unknown): AssistantKrDisplayRow['decision'] => {
  if (!isRecord(value)) return undefined;
  const { status, approvedValue } = value;
  if (status === 'rejected' || status === 'deferred') return { status };
  return status === 'approved' && isText(approvedValue)
    ? { status, approvedValue }
    : undefined;
};

const rowFrom = (row: unknown): AssistantKrDisplayRow | undefined => {
  if (!isRecord(row)) return undefined;
  const { proposalId, status, offered, decision } = row;
  if (!isUuid(proposalId) || !isRecord(offered)) return undefined;
  const { krRef, value, at, quoteRef, agent } = offered;
  if (
    typeof krRef !== 'string' ||
    !isKrRef(krRef) ||
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !isTime(at) ||
    !isRecord(quoteRef) ||
    !isOffset(quoteRef.start) ||
    !isOffset(quoteRef.end) ||
    quoteRef.start >= quoteRef.end ||
    !isRecord(agent) ||
    !isText(agent.providerId) ||
    !isText(agent.model)
  )
    return undefined;
  const projected = decisionFrom(decision);
  if (decision !== undefined && !projected) return undefined;
  switch (status) {
    case 'offered':
    case 'deferred':
    case 'rejected':
    case 'applied':
    case 'deleted':
    case 'incomplete':
      break;
    default:
      // Only the stock C1 receipt check can attach a local confirmation.
      return undefined;
  }
  return {
    proposalId,
    status,
    offered: {
      krRef,
      value,
      at,
      quoteRef: { start: quoteRef.start, end: quoteRef.end },
      agent: { providerId: agent.providerId, model: agent.model },
    },
    ...(projected && { decision: projected }),
  };
};

const measurementFrom = (
  fact: unknown,
  rows: ReadonlyMap<string, AssistantKrDisplayRow>,
): AssistantKrDisplayMeasurement | undefined => {
  if (!isRecord(fact)) return undefined;
  const { key, krKey, proposalId, value, at, confirmation } = fact;
  if (
    typeof key !== 'string' ||
    !key.startsWith(FACT) ||
    !isUuid(key.slice(FACT.length)) ||
    typeof krKey !== 'string' ||
    !isKrRef(krKey) ||
    !isUuid(proposalId) ||
    !isText(value) ||
    !isTime(at) ||
    confirmation !== 'applied'
  )
    return undefined;
  const row = rows.get(proposalId);
  if (
    row?.status !== 'applied' ||
    row.offered.krRef !== krKey ||
    row.decision?.status !== 'approved' ||
    row.decision.approvedValue !== value
  )
    return undefined;
  return { key, krKey, proposalId, value, at, confirmation };
};

export const narrowKrDisplay = (reply: unknown, revision: string): AssistantKrDisplay => {
  if (!isRecord(reply) || reply.revision !== revision || !isRecord(reply.projection))
    return incompleteKrDisplay;
  const { incomplete, history, measurements } = reply.projection;
  if (incomplete !== false || !Array.isArray(history) || !Array.isArray(measurements))
    return incompleteKrDisplay;
  const rows = new Map<string, AssistantKrDisplayRow>();
  const facts = new Map<string, AssistantKrDisplayMeasurement>();
  const ids = new Set<string>();
  for (const raw of history as unknown[]) {
    const row = rowFrom(raw);
    if (!row || rows.has(row.proposalId)) return incompleteKrDisplay;
    rows.set(row.proposalId, row);
  }
  for (const raw of measurements as unknown[]) {
    const fact = measurementFrom(raw, rows);
    if (!fact || facts.has(fact.key) || ids.has(fact.proposalId))
      return incompleteKrDisplay;
    facts.set(fact.key, fact);
    ids.add(fact.proposalId);
  }
  if (
    [...rows.values()].some((row) => row.status === 'applied' && !ids.has(row.proposalId))
  )
    return incompleteKrDisplay;
  return {
    revision,
    incomplete,
    history: [...rows.values()],
    measurements: [...facts.values()],
  };
};
