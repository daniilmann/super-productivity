type TokenField = boolean | number | string | null | readonly TokenField[];
type TokenPurpose = 'lifecycle' | 'priority' | 'restore';

export type WeeklyOverviewTokenEncoder = (
  purpose: TokenPurpose,
  ...fields: readonly TokenField[]
) => Promise<string>;

const textEncoder = new TextEncoder();

export const createWeeklyOverviewTokenEncoder = (): WeeklyOverviewTokenEncoder => {
  let key: Promise<CryptoKey> | undefined;
  return async (purpose, ...fields) => {
    key ??= crypto.subtle.generateKey(
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    );
    const bytes = textEncoder.encode(JSON.stringify([1, purpose, ...fields]));
    const signature = await crypto.subtle.sign('HMAC', await key, bytes);
    return Array.from(new Uint8Array(signature), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  };
};
