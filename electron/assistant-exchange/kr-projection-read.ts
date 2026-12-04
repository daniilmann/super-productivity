import type { BrowserWindow, WebFrameMain } from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { isSameAssistantScope } from './assistant-binding';
import { createKrHostChannel } from './kr-host-channel';
import { captureKrReadAuthority, readKrBinding } from './kr-read-authority';
import { FACT, jcs, sha256 } from './kr-format';
import { incompleteKrDisplay, narrowKrDisplay } from './kr-display-result';
import type { AssistantKrDisplay } from './kr-display-result';
import type { KrM7Observation } from './kr-evidence-protocol';
import { readAssistantPluginAssets } from './plugin-assets';
import { createAssistantPluginDocument } from './plugin-document';
import type { AssistantPluginPorts } from './plugin-loader';

export interface KrProjectionRead {
  read(): Promise<AssistantKrDisplay>;
  check(): Promise<boolean>;
  isCurrent(): boolean;
}

export const openKrProjectionRead = async (
  parent: BrowserWindow,
  frame: WebFrameMain,
  ports: AssistantPluginPorts,
  lifetime: AbortSignal,
  revoke: () => void,
): Promise<KrProjectionRead | undefined> => {
  const contents = parent.webContents;
  const { profile, readArchive, verifyArchive } = ports;
  const scope = profile.getActiveScope();
  const binding = scope && readKrBinding(scope, profile.getKrBinding);
  const authority =
    binding && captureKrReadAuthority(binding.line, profile.getKrReadAuthority);
  if (!scope || !binding || !authority || !profile.getKrRegistry) return undefined;
  const bindingBytes = jcs(binding);
  const authorityBytes = jcs(authority);
  const registry = profile.getKrRegistry();
  if (!registry || registry.revision !== authority.registryRevision) return undefined;
  const registryBytes = jcs(registry);
  const deadline = performance.now() + Math.max(0, authority.until - Date.now());
  const armExpiry = (): void => {
    const remaining = Math.min(
      deadline - performance.now(),
      authority.until - Date.now(),
    );
    if (remaining <= 0) {
      revoke();
      return;
    }
    timer = setTimeout(armExpiry, Math.min(remaining, 2_147_483_647));
  };
  let timer: ReturnType<typeof setTimeout>;
  lifetime.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
    },
    { once: true },
  );
  armExpiry();

  const getScope = (): typeof scope | undefined => {
    if (
      lifetime.aborted ||
      getIsLocked() ||
      getIsQuiting() ||
      contents.isDestroyed() ||
      contents.isLoadingMainFrame() ||
      frame.detached ||
      contents.mainFrame !== frame ||
      performance.now() >= deadline ||
      Date.now() >= authority.until
    )
      return undefined;
    const current = profile.getActiveScope();
    return current && isSameAssistantScope(current, scope) ? scope : undefined;
  };
  const registryIsCurrent = (): boolean => {
    const current = captureKrReadAuthority(binding.line, profile.getKrReadAuthority);
    const currentBinding = readKrBinding(scope, profile.getKrBinding);
    const currentRegistry = profile.getKrRegistry?.();
    return (
      !!getScope() &&
      !!currentBinding &&
      jcs(currentBinding) === bindingBytes &&
      !!current &&
      jcs(current) === authorityBytes &&
      !!currentRegistry &&
      jcs(currentRegistry) === registryBytes
    );
  };
  const readPinned = async (): Promise<Buffer | undefined> =>
    verifyArchive(await readArchive().catch(() => undefined));
  if (!registryIsCurrent()) return undefined;
  const zip = await readPinned();
  if (!zip || !registryIsCurrent()) return undefined;
  const archiveDigest = sha256(zip);
  const assets = readAssistantPluginAssets(zip);
  const document = createAssistantPluginDocument(
    parent,
    assets,
    binding.line,
    getScope,
    revoke,
    undefined,
    true,
  );
  lifetime.addEventListener(
    'abort',
    () => {
      document.close();
    },
    { once: true },
  );
  const isLive = (): boolean => document.isLive() && !!getScope();
  if (!(await document.verify()) || !isLive()) return undefined;
  const channel = createKrHostChannel(contents, frame, binding.line, isLive, undefined, {
    authority,
    changed: revoke,
  });
  lifetime.addEventListener(
    'abort',
    () => {
      channel.close();
    },
    { once: true },
  );
  const revision = await channel.request({ operation: 'readRevision' });
  if (!revision || !isLive()) return undefined;
  let observation: KrM7Observation | undefined;
  let checkedId: string | undefined;
  document.setKrEvidence(async (request) => {
    if (!isLive()) return undefined;
    if (request.operation === 'read-registry')
      return registryIsCurrent() ? registry : undefined;
    if (request.operation === 'observe') {
      const current = await channel.request({ operation: 'observe' });
      if (!current || !isLive()) return undefined;
      observation = current;
      return current;
    }
    return (
      request.observationId === observation?.observationId &&
      (await channel.request({
        operation: 'checkObservation',
        observationId: request.observationId,
      }))
    );
  });
  document.setEvidenceRevision(revision);
  const check = async (): Promise<boolean> => {
    if (!checkedId || !isLive() || !registryIsCurrent()) return false;
    const currentZip = await readPinned();
    if (!currentZip || sha256(currentZip) !== archiveDigest || !isLive()) return false;
    const current = await channel.request({
      operation: 'checkObservation',
      observationId: checkedId,
    });
    return (
      current === true &&
      (await channel.request({ operation: 'readRevision' })) === revision &&
      isLive() &&
      registryIsCurrent()
    );
  };
  return {
    check,
    isCurrent: () => isLive() && registryIsCurrent(),
    read: async () => {
      const result = await document.requestKr({ operation: 'kr-read-history' });
      const observed = observation;
      observation = undefined;
      checkedId = observed?.observationId;
      if (!observed || !isLive()) return incompleteKrDisplay;
      const display = narrowKrDisplay(result, revision);
      if (display.revision === null || !(await check())) return incompleteKrDisplay;
      const saved = new Set<string>();
      const byKey = new Map(observed.current.map((record) => [record.key, record.bytes]));
      for (const fact of display.measurements) {
        const bytes = byKey.get(fact.key);
        if (bytes === undefined || !isLive()) return incompleteKrDisplay;
        const confirmation = await channel.request({
          operation: 'confirmRead',
          attemptId: fact.key.slice(FACT.length),
        });
        if (
          confirmation?.state === 'saved' &&
          confirmation.serverSeq === observed.readback.head &&
          confirmation.valueSha256 === sha256(bytes)
        )
          saved.add(fact.proposalId);
      }
      if (!(await check()) || !registryIsCurrent()) return incompleteKrDisplay;
      return {
        ...display,
        history: display.history.map((row) =>
          saved.has(row.proposalId) ? { ...row, status: 'saved' } : row,
        ),
        measurements: display.measurements.map((fact) =>
          saved.has(fact.proposalId) ? { ...fact, confirmation: 'saved' } : fact,
        ),
      };
    },
  };
};
