import { randomUUID } from 'node:crypto';
import type {
  AssistantKrDisplay,
  AssistantKrDisplayMeasurement,
  AssistantKrDisplayRow,
} from './kr-display-result';
import { isKrRef, isRecord, isUuid } from './kr-format';
import type { KrBlockLayout, KrBlockList } from './kr-projection-protocol';

export type KrBlockContent =
  | { kind: 'rows'; rows: readonly AssistantKrDisplayMeasurement[]; timed: boolean }
  | { kind: 'journal'; rows: readonly AssistantKrDisplayRow[]; overlay: boolean };

const ROW_HEIGHT = 48;
export const krJournalHeight = (rows: number): number => {
  const rowsHeight = 126 * rows;
  return Math.min(320, 52 + rowsHeight);
};
const MAX_MANUAL_ROWS = 10_000;

type Order = { key: string; at: number };
const compare = (a: Order, b: Order): number => a.at - b.at || a.key.localeCompare(b.key);

export const parseKrBlockList = (raw: unknown): KrBlockList | undefined => {
  if (!isRecord(raw)) return undefined;
  const { krKey, kind, manual } = raw;
  if (
    typeof krKey !== 'string' ||
    !isKrRef(krKey) ||
    (kind !== 'card' && kind !== 'quarter') ||
    !Array.isArray(manual) ||
    manual.length > MAX_MANUAL_ROWS
  )
    return undefined;
  const keys = new Set<string>();
  const ordered: Order[] = [];
  for (const value of manual as unknown[]) {
    if (!isRecord(value)) return undefined;
    const { key, at } = value;
    if (
      typeof key !== 'string' ||
      !key.startsWith('kr-value:') ||
      !isUuid(key.slice('kr-value:'.length)) ||
      keys.has(key) ||
      typeof at !== 'number' ||
      !Number.isSafeInteger(at) ||
      at < 0
    )
      return undefined;
    keys.add(key);
    const next = { key, at };
    const previous = ordered.at(-1);
    if (previous && compare(previous, next) > 0) return undefined;
    ordered.push(next);
  }
  return { krKey, kind, manual: ordered };
};

export const layoutKrBlocks = (
  list: KrBlockList,
  current: AssistantKrDisplay | undefined,
  state: KrBlockLayout['state'],
  previous: ReadonlyMap<string, string>,
): {
  layout: KrBlockLayout;
  blocks: ReadonlyMap<string, KrBlockContent>;
  anchors: ReadonlyMap<string, string>;
} => {
  const blocks = new Map<string, KrBlockContent>();
  const anchors = new Map<string, string>();
  const rows: { id: string; before: number; height: number }[] = [];
  const keepId = (anchor: string, block: KrBlockContent): string => {
    const id = previous.get(anchor) ?? randomUUID();
    anchors.set(anchor, id);
    blocks.set(id, block);
    return id;
  };
  const facts = current?.measurements.filter(({ krKey }) => krKey === list.krKey) ?? [];
  const groups = new Map<number, AssistantKrDisplayMeasurement[]>();
  let before = 0;
  for (const fact of facts.sort(compare)) {
    while (before < list.manual.length && compare(list.manual[before], fact) <= 0)
      before++;
    const group = groups.get(before);
    if (group) group.push(fact);
    else groups.set(before, [fact]);
  }
  for (const [index, group] of groups) {
    const id = keepId(list.manual[index]?.key ?? 'end', {
      kind: 'rows',
      rows: group,
      timed: list.kind === 'quarter',
    });
    rows.push({ id, before: index, height: ROW_HEIGHT * group.length });
  }
  const history =
    list.kind === 'card'
      ? current?.history.filter(({ offered }) => offered.krRef === list.krKey)
      : undefined;
  const journal = history?.length
    ? {
        id: keepId('journal', { kind: 'journal', rows: history, overlay: false }),
        height: krJournalHeight(history.length),
      }
    : undefined;
  return { layout: { state, rows, ...(journal && { journal }) }, blocks, anchors };
};
