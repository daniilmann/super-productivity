export interface SaveState {
  sync: 'ok' | 'error' | 'offline';
  keys: Record<
    string,
    | { state: 'failed' | 'pending' | 'unknown' }
    | { state: 'saved'; savedAt: number; valueSha256: string }
  >;
}
