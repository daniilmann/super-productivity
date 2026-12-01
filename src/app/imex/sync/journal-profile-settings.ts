import type { VerifiedBinding } from './journal-profile-admission';
import type { JournalProfileReview } from './journal-profile-review';
import type { JournalArea, JournalSettingsBackup } from './web-journal-profile-store';
import type { JournalCredential } from './web-journal-profile';
import { restoreJournalSettings } from './web-journal-profile-store';

export interface JournalSettingsAttempt {
  review?: JournalProfileReview;
  credential?: () => Promise<JournalCredential | null>;
  drain: () => Promise<boolean>;
  prepare: () => Promise<JournalSettingsBackup>;
  stage: (
    credential: JournalCredential,
    assertCurrent: () => void,
  ) => Promise<{ install(): Promise<void>; publish(): void }>;
  savePublicAndOrdinary: (assertCurrent: () => void) => Promise<void>;
  restore: (backup: JournalSettingsBackup) => Promise<void>;
}

interface JournalSettingsCommitHost {
  assertCurrent: () => void;
  record: (area: JournalArea) => Promise<void>;
  recover: (area: JournalArea) => Promise<unknown>;
}

export const prepareJournalResume = async (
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

export const commitJournalSettings = async (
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
