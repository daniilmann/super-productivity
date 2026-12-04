import type { KrHostObservation } from '../../src/app/plugins/assistant-kr-readback-ports';
import type { KrPublicRegistry } from './kr-public-registry';

// M7 consumes a snapshot and verifies signatures independently. The observation
// ID can be checked in its original verified document, never restored from a copy.
export interface KrM7Observation extends Pick<
  KrHostObservation,
  'registryRevision' | 'line' | 'current' | 'readback'
> {
  readonly observationId: string;
}

export type KrEvidenceRequest =
  | { readonly operation: 'read-registry' }
  | { readonly operation: 'observe' }
  | { readonly operation: 'check-observation'; readonly observationId: string };

export interface KrVerifiedEvidencePort {
  revision(): string | null;
  onRevisionChange(invalidate: () => void): () => void;
  readRegistry(): Promise<KrPublicRegistry | undefined>;
  observe(): Promise<KrM7Observation | undefined>;
  checkObservation(observationId: string): Promise<boolean>;
}
