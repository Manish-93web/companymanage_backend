/**
 * letterVisibility.js — "may the SUBJECT of this letter see it yet?", in one place.
 *
 * The rule had two halves living in two files: `IssuedLetter.controller.js` held a
 * VISIBLE_TO_SUBJECT array and `SecureFile.controller.js` held its own Set of the same
 * strings. Adding the release gate to only one of them would have produced the worst
 * possible split — a letter hidden from the employee's list but still downloadable by
 * anyone with the file reference, or the reverse.
 *
 * TWO CONDITIONS, BOTH REQUIRED:
 *   1. STATUS — the letter has actually been given out. A draft, one awaiting approval, a
 *      rejected, revoked or failed letter is not a document the subject has been given.
 *   2. RELEASE — if the letter was raised under a "hold until released" policy, someone has
 *      since released it. See IssuedLetter.model.js `releaseSchema` for why this is
 *      snapshotted per letter rather than read from the letter type.
 *
 * ⚠️ A letter raised BEFORE the release feature existed has no `release` sub-document at
 * all, so `heldFromSubject` is undefined — `$ne: true` matches it and it stays visible.
 * Old letters are never retroactively hidden.
 */

/** The only statuses that mean "this document has been given to you". */
export const VISIBLE_TO_SUBJECT = ['issued', 'materialized', 'acknowledged'];

export const VISIBLE_TO_SUBJECT_SET = new Set(VISIBLE_TO_SUBJECT);

/**
 * The Mongo fragment for "not held back from the subject".
 *
 * ⚠️ Uses `$or`, so a caller that already has its own `$or` must combine via `$and` rather
 * than spreading both into one object — the second would silently replace the first.
 */
export const notHeldFromSubjectFilter = () => ({
    $or: [
        { 'release.heldFromSubject': { $ne: true } },
        { 'release.releasedAt': { $ne: null } },
    ],
});

/** The whole subject-visibility filter: status AND released. */
export const subjectVisibleFilter = () => ({
    status: { $in: VISIBLE_TO_SUBJECT },
    ...notHeldFromSubjectFilter(),
});

/** In-memory equivalent, for a letter already loaded. */
export const isVisibleToSubject = (letter) => {
    if (!letter || !VISIBLE_TO_SUBJECT_SET.has(letter.status)) return false;
    if (letter.release?.heldFromSubject !== true) return true;
    return !!letter.release?.releasedAt;
};

/** Held and not yet released — what the "Held" badge and the Release action key on. */
export const isHeldFromSubject = (letter) =>
    letter?.release?.heldFromSubject === true && !letter?.release?.releasedAt;
