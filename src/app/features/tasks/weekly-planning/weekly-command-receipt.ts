import { createEquals } from 'typia';
import { sha256 } from '../../../plugins/save-confirmation/receipt-store';

/** Local acceptance evidence carried beside the native outcome in the same operation. */
export interface WeeklyCommandReceipt {
  readonly pluginId: string;
  readonly commandSha256: string;
  readonly resultId: string;
}

const isReceipt = createEquals<WeeklyCommandReceipt>();

export const readWeeklyCommandReceipt = (
  value: unknown,
): WeeklyCommandReceipt | undefined =>
  isReceipt(value) &&
  value.pluginId.length > 0 &&
  /^[0-9a-f]{64}$/.test(value.commandSha256) &&
  value.resultId.length > 0
    ? value
    : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const canonicalWeeklyJson = (input: unknown): string =>
  JSON.stringify(input, (_key, value: unknown): unknown =>
    isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );

export const hashWeeklyJson = (json: string): Promise<string> =>
  sha256(new TextEncoder().encode(json));
