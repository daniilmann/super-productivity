import type { PluginAPI } from '@super-productivity/plugin-api';

export const KR_READ_DOCUMENT_ARGUMENT = '--planner-assistant-kr-read';
export const KR_EVIDENCE_REVISION = 'assistant-plugin:kr-evidence-revision';
export const KR_PROJECTION_SOURCE_CHANGED = 'assistant-kr-projection:source-changed';
export const KR_BLOCK_REQUEST = 'assistant-kr-block:set';
export const KR_BLOCK_LAYOUT = 'assistant-kr-block:layout';
export const KR_BLOCK_PLACE = 'assistant-kr-block:place';

export type KrBlockWatch = NonNullable<PluginAPI['watchAssistantKrBlocks']>;
export type KrBlockList = Parameters<KrBlockWatch>[0];
export type KrBlockLayout = Parameters<Parameters<KrBlockWatch>[1]>[0];

export interface KrBlockPlacement {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hiddenTop: number;
}

export interface KrProjectionPreload {
  watch(
    id: string,
    receive: (version: number, layout: KrBlockLayout) => void,
  ): () => void;
  set(id: string, version: number, list: KrBlockList | null): void;
  place(id: string, placements: readonly KrBlockPlacement[]): void;
  sourceChanged(documentId: string): void;
}
