export interface AssistantKrBlocksApi {
  // Method syntax preserves parameter variance when referenced by PluginAPI.
  watchAssistantKrBlocks(
    list: {
      krKey: string;
      kind: 'card' | 'quarter';
      manual: readonly { key: string; at: number }[];
    },
    receive: (layout: {
      state: 'checking' | 'incomplete' | 'ready';
      rows: readonly { id: string; before: number; height: number }[];
      journal?: { id: string; height: number };
    }) => void,
  ): {
    update: (manual: readonly { key: string; at: number }[]) => void;
    close: () => void;
  };
}
