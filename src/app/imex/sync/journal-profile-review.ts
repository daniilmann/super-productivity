import type { JournalCredential } from './web-journal-profile';
import type { JournalArea } from './web-journal-profile-store';

export interface JournalProfileReview {
  readonly endpoint: string;
}

export const canReviewJournalArea = (area: JournalArea): boolean =>
  !area.backup &&
  area.phase === 'paused' &&
  (area.replacementReady === true || (!area.replacement && !area.clean && !area.subject));

export const sameJournalCredential = (
  left: JournalCredential,
  right: JournalCredential | null,
): boolean => left.endpoint === right?.endpoint && left.bearerToken === right.bearerToken;

export class JournalProfileReviews {
  private readonly _offers = new WeakMap<
    JournalProfileReview,
    { area: JournalArea; attemptId: number; credential: JournalCredential }
  >();

  offer(
    area: JournalArea,
    attemptId: number,
    credential: JournalCredential,
  ): JournalProfileReview | undefined {
    if (area.endpoint && area.endpoint !== credential.endpoint) return undefined;
    const review = Object.freeze({ endpoint: credential.endpoint });
    this._offers.set(review, { area, attemptId, credential: { ...credential } });
    return review;
  }

  take(
    review: JournalProfileReview,
    area: JournalArea | undefined,
    attemptId: number,
  ): JournalCredential | undefined {
    const offer = this._offers.get(review);
    this._offers.delete(review);
    return offer?.area === area && offer?.attemptId === attemptId
      ? offer.credential
      : undefined;
  }
}
