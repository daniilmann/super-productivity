import type { KrReadAuthorityCapture } from './assistant-kr-readback-ports';
import type { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import type {
  KrHostOperations,
  KrLine,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import type { KrReadAuthorityPort } from './assistant-kr-readback-ports';
import { bindKrSessionAuthority } from './assistant-kr-session-authority';

export const checkKrPairing = async (
  reader: Pick<AssistantKrAuthenticatedReadService, 'admit'>,
  authority: KrReadAuthorityCapture,
  deadline: number,
): Promise<boolean> => {
  const isLive = (): boolean => Date.now() < deadline;
  const { authority: port } = bindKrSessionAuthority(authority.scope, authority, isLive);
  const admitted = await reader.admit(authority.scope, isLive, port, deadline);
  return admitted?.() === true;
};

interface Observation {
  readonly id: string;
  isCurrent(): boolean;
  refreshHead(): Promise<boolean>;
}

export const createKrEvidenceHost = (
  reader: Pick<AssistantKrAuthenticatedReadService, 'observe'>,
  line: KrLine,
  authority: KrReadAuthorityPort,
  isLive: () => boolean,
): {
  observe: (
    responding: () => boolean,
  ) => Promise<KrHostOperations['observe'][1] | undefined>;
  check: (id: string, responding: () => boolean) => Promise<boolean>;
} => {
  let latestId: string | undefined;
  let previous: Observation | undefined;
  return {
    observe: async (responding) => {
      latestId = crypto.randomUUID();
      const observationId = latestId;
      previous = undefined;
      const observation = await reader.observe(line, isLive, authority);
      if (!responding() || !observation?.isCurrent() || latestId !== observationId)
        return undefined;
      const { registryRevision, line: observedLine, current, readback } = observation;
      previous = {
        id: observationId,
        isCurrent: () => observation.isCurrent(),
        refreshHead: () => observation.refreshHead(),
      };
      return { observationId, registryRevision, line: observedLine, current, readback };
    },
    check: async (id, responding) => {
      const observed = previous;
      return (
        observed?.id === id &&
        observed.isCurrent() &&
        (await observed.refreshHead()) &&
        previous === observed &&
        responding() &&
        observed.isCurrent()
      );
    },
  };
};
