import { deepEqual } from '@sp/sync-core';
import type { SyncConfig } from '../../features/config/global-config.model';
import type { PrivateCfgByProviderId } from '../../op-log/core/types/sync.types';
import type { SyncProviderId } from '../../op-log/sync-providers/provider.const';
import {
  admitJournalProfile,
  journalAdmissionRequest,
  type AdmissionHost,
  type AdmissionRequest,
  type AdmissionResult,
  type VerifiedBinding,
} from './journal-profile-admission';
import {
  sameJournalCredential,
  type JournalProfileReview,
} from './journal-profile-review';
import type {
  JournalArea,
  JournalPublicSettings,
  JournalSettingsBackup,
} from './web-journal-profile-store';
import type { JournalCredential } from './web-journal-profile';
import { restoreJournalSettings } from './web-journal-profile-store';

interface JournalSettingsWriter {
  privateConfig?: (config: PrivateCfgByProviderId<SyncProviderId>) => Promise<void>;
  publicConfig?: (config: Partial<SyncConfig>) => void;
}

export type PersistJournalSettings = (
  settings: SyncConfig,
  writer?: JournalSettingsWriter,
) => Promise<void>;

export const publicSettings = (config: SyncConfig): JournalPublicSettings => ({
  isEnabled: config.isEnabled,
  syncProvider: config.syncProvider,
  syncInterval: config.syncInterval,
  isEncryptionEnabled: config.isEncryptionEnabled,
  isCompressionEnabled: config.isCompressionEnabled,
  isManualSyncOnly: config.isManualSyncOnly,
  isUseSplitSyncFiles: config.isUseSplitSyncFiles,
});

export type LoadJournalCredential = () => Promise<JournalCredential | null>;

export interface JournalSettingsAttempt {
  review?: JournalProfileReview;
  credential?: LoadJournalCredential;
  drain: () => Promise<boolean>;
  prepare: () => Promise<JournalSettingsBackup>;
  stage: (
    credential: JournalCredential,
    assertCurrent: () => void,
  ) => Promise<{ install(): Promise<void>; publish(): void }>;
  savePublicAndOrdinary: (assertCurrent: () => void) => Promise<void>;
  restore: (backup: JournalSettingsBackup) => Promise<void>;
  retryUnchanged?: (
    previous: JournalSettingsBackup,
    credential: JournalCredential,
  ) => Promise<LoadJournalCredential | undefined>;
}

interface JournalSettingsCommitHost {
  assertCurrent: () => void;
  record: (area: JournalArea) => Promise<void>;
  recover: (area: JournalArea) => Promise<unknown>;
}

interface JournalProfileWriter extends Pick<
  AdmissionHost,
  'isCurrent' | 'onNetworkFailure'
> {
  record: JournalSettingsCommitHost['record'];
  serialize: <T>(write: () => T | Promise<T>) => Promise<T>;
}

export const unchangedJournalSaveRetry = async (
  settings: SyncConfig,
  persist: PersistJournalSettings,
  previous: JournalSettingsBackup,
  credential: JournalCredential,
  readCurrent: () => Promise<JournalSettingsBackup>,
  savedCredential: JournalCredential | null,
): Promise<LoadJournalCredential | undefined> => {
  if (!sameJournalCredential(credential, savedCredential)) return;
  const loadUnchanged = async (): Promise<JournalCredential | null> =>
    deepEqual(previous, await readCurrent()) ? credential : null;
  if (!(await loadUnchanged())) return;

  // Inspect the ordinary Save projection without writing either settings store.
  const matches = { public: false, private: false };
  await persist(settings, {
    privateConfig: (candidate) => {
      matches.private = deepEqual(previous.privateConfig, candidate);
      return Promise.resolve();
    },
    publicConfig: (patch) => {
      matches.public = deepEqual(previous.publicConfig, {
        ...previous.publicConfig,
        ...patch,
      });
    },
  });
  return matches.public && matches.private && (await loadUnchanged())
    ? loadUnchanged
    : undefined;
};

interface JournalSettingsSaveResult {
  settled: boolean;
  saved: boolean;
  admission?: AdmissionResult;
  retry?: LoadJournalCredential;
}

export const saveJournalSettings = async (
  id: number,
  area: JournalArea,
  attempt: JournalSettingsAttempt,
  review: JournalCredential | undefined,
  canRetry: boolean,
  host: JournalProfileWriter & JournalSettingsCommitHost,
): Promise<JournalSettingsSaveResult> => {
  const saveOrdinary = (): Promise<void> =>
    host.serialize(async () => {
      host.assertCurrent();
      await attempt.savePublicAndOrdinary(host.assertCurrent);
    });
  if (!attempt.credential) {
    await saveOrdinary();
    return { settled: true, saved: true };
  }

  const previous =
    canRetry && attempt.retryUnchanged
      ? structuredClone(await attempt.prepare())
      : undefined;
  const credential = await attempt.credential();
  host.assertCurrent();
  if (review && !sameJournalCredential(review, credential)) {
    return { settled: false, saved: false };
  }
  const pinned =
    credential &&
    (review
      ? { ...area, endpoint: review.endpoint }
      : await host.serialize(() => {
          host.assertCurrent();
          return pinCleanJournalEndpoint(area, credential.endpoint, host.record);
        }));
  const { result, started, networkFailed } = pinned
    ? await admitAndCommitJournalSettings(
        journalAdmissionRequest(id, pinned, credential, !!review),
        review ? area : pinned,
        credential,
        attempt,
        host,
      )
    : { result: { status: 'closed' } as const, started: false, networkFailed: false };
  host.assertCurrent();
  if (result.status !== 'ready' && !started) {
    const retry =
      previous && networkFailed && credential
        ? await attempt.retryUnchanged?.(previous, credential)
        : undefined;
    if (!review && !retry) await saveOrdinary();
    return { settled: true, saved: false, retry };
  }
  const ready = result.status === 'ready';
  return { settled: ready, saved: ready, admission: result };
};

const admitAndCommitJournalSettings = async (
  request: AdmissionRequest,
  paused: JournalArea,
  credential: JournalCredential,
  attempt: JournalSettingsAttempt,
  host: JournalProfileWriter & JournalSettingsCommitHost,
): Promise<{ result: AdmissionResult; started: boolean; networkFailed: boolean }> => {
  let started = false;
  let networkFailed = false;
  const result = await admitJournalProfile(request, {
    isCurrent: host.isCurrent,
    onNetworkFailure: () => {
      networkFailed = true;
    },
    commitBinding: (binding) =>
      host.serialize(async () => {
        host.assertCurrent();
        started = true;
        await commitJournalSettings(paused, binding, credential, attempt, host);
      }),
  });
  return { result, started, networkFailed };
};

export const resumeJournalSettings = async (
  id: number,
  loadCredential: LoadJournalCredential,
  restore: JournalSettingsAttempt['restore'],
  retrySave: LoadJournalCredential | undefined,
  host: JournalProfileWriter & { currentArea: () => JournalArea | undefined },
): Promise<AdmissionResult | undefined> => {
  const isCurrent = (): boolean => host.isCurrent(id);
  const area = await host.serialize(() => {
    const saved = host.currentArea();
    if (!saved || !isCurrent()) return;
    return retrySave
      ? { ...saved, phase: 'active' as const }
      : prepareJournalResume(saved, restore, host.record, isCurrent);
  });
  if (!area || !isCurrent()) return;
  const credential = await (retrySave ?? loadCredential)();
  if (!credential || !isCurrent()) return;
  return admitJournalProfile(journalAdmissionRequest(id, area, credential), {
    isCurrent: host.isCurrent,
    onNetworkFailure: host.onNetworkFailure,
    commitBinding: () =>
      host.serialize(async () => {
        if ((retrySave && !(await retrySave())) || !isCurrent()) {
          throw new Error('Saved sync settings are no longer current');
        }
        await host.record(area);
      }),
  });
};

const prepareJournalResume = async (
  saved: JournalArea,
  restore: JournalSettingsAttempt['restore'],
  record: JournalSettingsCommitHost['record'],
  isCurrent: () => boolean,
): Promise<JournalArea | undefined> => {
  await restoreJournalSettings(saved, restore, record);
  if (
    (saved.phase !== 'active' && !saved.resumePending) ||
    saved.backup ||
    !isCurrent()
  ) {
    return undefined;
  }
  if (!saved.resumePending) {
    await record({ ...saved, phase: 'paused', resumePending: true });
  }
  return { ...saved, phase: 'active', resumePending: undefined };
};

export const pauseJournalSettings = async (
  area: JournalArea,
  attempt: JournalSettingsAttempt,
  record: JournalSettingsCommitHost['record'],
  assertCurrent: () => void,
): Promise<JournalArea> => {
  const recovered = await restoreJournalSettings(area, attempt.restore, record);
  assertCurrent();
  const paused = {
    ...recovered,
    phase: 'paused',
    resumePending: undefined,
    replacement: attempt.review ? recovered.replacement : undefined,
  } as const;
  await record(paused);
  return paused;
};

export const pinCleanJournalEndpoint = async (
  area: JournalArea,
  endpoint: string,
  record: JournalSettingsCommitHost['record'],
): Promise<JournalArea | undefined> => {
  if (area.endpoint) return area;
  if (!area.clean) return undefined;
  const pinned = { ...area, endpoint };
  await record(pinned);
  return pinned;
};

const commitJournalSettings = async (
  paused: JournalArea,
  binding: VerifiedBinding,
  credential: JournalCredential,
  attempt: JournalSettingsAttempt,
  { assertCurrent, record, recover }: JournalSettingsCommitHost,
): Promise<void> => {
  const backup = await attempt.prepare();
  assertCurrent();
  const pending = { ...paused, backup };
  await record(pending);
  try {
    assertCurrent();
    const staged = await attempt.stage(credential, assertCurrent);
    assertCurrent();
    // Keep recovery armed through the credential install and settings projection.
    await record({ ...pending, phase: 'active', installing: true });
    assertCurrent();
    await staged.install();
    assertCurrent();
    await record({
      ...paused,
      clean: false,
      endpoint: binding.endpoint,
      subject: binding.userId,
      phase: 'active',
      replacement: undefined,
      replacementReady: undefined,
      awaitingReviewSync: attempt.review ? true : paused.awaitingReviewSync,
    });
    assertCurrent();
    staged.publish();
  } catch (error) {
    await recover(pending);
    throw error;
  }
};
