import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import type { AssistantScope } from './consent-broker';
import type { AssistantKrBinding, AssistantProfilePort } from './plugin-loader';
import { isSameAssistantScope } from './assistant-binding';
import { isUuid, jcs, sha256 } from './kr-format';
import type { KrLine } from './kr-host-protocol';
import type { KrHostChannel } from './kr-host-channel';
import type { KrOwnerProfile } from './kr-profile';
import type { createAssistantPluginDocument } from './plugin-document';

const digest = /^[a-f0-9]{64}$/;

/** Snapshot only the public clean genesis accepted by this build's reader. */
export const captureKrReadAuthority = (
  line: KrLine,
  read?: () => KrReadAuthorityCapture | undefined,
  now = Date.now(),
): KrReadAuthorityCapture | undefined => {
  try {
    const candidate = read?.();
    if (!candidate || candidate.initial.kind !== 'clean-pairing') return undefined;
    const {
      scope,
      registryRevision,
      until,
      initial: { anchor },
    } = candidate;
    const { lineId, httpsOrigin, accountId } = line;
    const readbackLine = { lineId, httpsOrigin, accountId };
    const { serverSeq, opId, wireDigest } = anchor.source;
    const source = { serverSeq, opId, wireDigest };
    if (
      !isSameAssistantScope(scope, line) ||
      scope.lineId !== lineId ||
      scope.httpsOrigin !== httpsOrigin ||
      scope.accountId !== accountId ||
      !registryRevision.trim() ||
      registryRevision.length > 256 ||
      !Number.isSafeInteger(until) ||
      until <= now ||
      anchor.format !== 1 ||
      jcs(anchor.line) !== jcs(readbackLine) ||
      serverSeq !== 1 ||
      !isUuid(opId) ||
      !digest.test(wireDigest) ||
      anchor.stockDigest !==
        sha256(jcs(['planner.assistant-kr.stock.v1', readbackLine, source, []]))
    ) {
      return undefined;
    }
    return {
      scope: { ...line },
      registryRevision,
      until,
      initial: {
        kind: 'clean-pairing',
        anchor: {
          format: 1,
          line: readbackLine,
          source,
          stockDigest: anchor.stockDigest,
        },
      },
    };
  } catch {
    return undefined;
  }
};

export const readKrBinding = (
  scope: Readonly<AssistantScope>,
  getBinding?: AssistantProfilePort['getKrBinding'],
): AssistantKrBinding | undefined => {
  try {
    const binding = getBinding?.();
    if (!binding) return undefined;
    const {
      line: { lineId, httpsOrigin, accountId, profileId, generation },
      signerId,
      publicKeySpki,
    } = binding;
    const line = { lineId, httpsOrigin, accountId, profileId, generation };
    const url = new URL(httpsOrigin);
    if (
      !isSameAssistantScope(scope, line) ||
      url.protocol !== 'https:' ||
      url.origin !== httpsOrigin ||
      !lineId.trim() ||
      !accountId.trim() ||
      !signerId.trim() ||
      !publicKeySpki.trim()
    )
      return undefined;
    return { line, signerId, publicKeySpki };
  } catch {
    return undefined;
  }
};

export const watchKrAdmission = (
  recheck: () => boolean,
  channel: KrHostChannel,
  profile: Pick<KrOwnerProfile, 'refresh'> | undefined,
  revoke: () => void,
): (() => void) => {
  let pending = false;
  let nextStockCheck = 0;
  const timer = setInterval(() => {
    if (!recheck() || !profile || pending || performance.now() < nextStockCheck) return;
    profile.refresh();
    if (!recheck()) return;
    nextStockCheck = performance.now() + 1_000;
    pending = true;
    void channel
      .request({ operation: 'isCurrent' })
      .then((current) => {
        if (current !== true) revoke();
      }, revoke)
      .finally(() => {
        pending = false;
      });
  }, 250);
  return () => {
    clearInterval(timer);
  };
};

export const installKrEvidence = (
  document: ReturnType<typeof createAssistantPluginDocument>,
  channel: KrHostChannel,
  isKrLive: () => boolean,
  profile: AssistantProfilePort,
  authority: KrReadAuthorityCapture | undefined,
): void => {
  if (authority && profile.getKrRegistry) {
    document.setKrEvidence(async (request) => {
      if (!isKrLive()) return undefined;
      if (request.operation === 'read-registry') {
        if ((await channel.request({ operation: 'isCurrent' })) !== true || !isKrLive())
          return undefined;
        const registry = profile.getKrRegistry?.();
        return registry?.revision === authority.registryRevision ? registry : undefined;
      }
      return request.operation === 'observe'
        ? channel.request({ operation: 'observe' })
        : channel.request({
            operation: 'checkObservation',
            observationId: request.observationId,
          });
    });
  }
};
