/**
 * LetterDelivery.service.js — telling people a letter happened.
 *
 * Two moments, two audiences:
 *   • A letter was ISSUED          → tell the SUBJECT   (LetterType.policy.emailOnIssue)
 *   • A letter needs APPROVAL      → tell the APPROVER  (LetterType.policy.approverMode)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * EVERYTHING HERE IS NON-FATAL, AND THAT IS THE WHOLE DESIGN.
 *
 * By the time any of this runs the letter is already issued, already numbered and already
 * stored. A failed email must never turn a completed, legally-numbered issuance into a
 * failed request — the caller would retry, and a retry burns a second reference number and
 * puts a permanent gap in the series. So every function here swallows its own errors and
 * reports what it managed to do; none of them throw.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * NO ATTACHMENT, deliberately. The deploy has no server-side browser, so at issue time the
 * PDF does not exist yet — the canonical record is HTML and the PDF materializes in the
 * first browser that opens the letter (plan §6). The email therefore follows the existing
 * "your document is ready, log in to view" convention that sendForm16Ready and
 * sendSalarySlipReady already set, rather than inventing an attachment path.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md Phase 3 / Phase 5b.
 */

import emailService, { buildEmployeeAppUrl } from '../utils/emailService.js';
import { Organization } from '../models/Organization.model.js';

/** Where an employee reads their own letters. Blank when FRONTEND_URL is unset. */
const myLettersUrl = () => buildEmployeeAppUrl('/dashboard/my-letters');

const orgNameOf = async (organizationID) => {
    try {
        const org = await Organization.findById(organizationID).select('name').lean();
        return org?.name || '';
    } catch { return ''; }
};

/**
 * Tell the subject their letter is ready.
 *
 * ⚠️ EMPLOYEE SUBJECTS ONLY — a candidate is never emailed from here, even though the
 * shipped `offer` letter type has `emailOnIssue: true`. Issuing an offer letter and
 * EXTENDING the offer are two different decisions taken by two different people:
 * `HandleSendOffer` is what emails a candidate and moves the application to
 * `offerStatus: 'sent'`. Emailing from issuance would put an offer in a candidate's inbox
 * the moment HR generated a draft-quality letter for internal review — the same reasoning
 * that keeps `linkOfferLetterToApplication` from advancing the pipeline. A candidate's
 * copy reaches them through the OTP-gated careers offer page instead.
 *
 * @returns {Promise<{emailed: boolean, notified: boolean, reason?: string}>}
 */
export const notifyLetterIssued = async ({ letter, letterType }) => {
    const out = { emailed: false, notified: false };

    if (letterType?.policy?.emailOnIssue !== true) { out.reason = 'emailOnIssue is off'; return out; }
    if (letter?.subject?.kind !== 'employee' || !letter.subject.employeeID) {
        out.reason = 'not an employee subject — candidate delivery belongs to the ATS offer flow';
        return out;
    }
    // Only a letter that actually exists as a document is announced. A letter awaiting
    // approval has no reference number and may still be rejected.
    if (!['issued', 'materialized', 'acknowledged'].includes(letter.status)) {
        out.reason = `status "${letter.status}" is not an issued letter`;
        return out;
    }

    const companyName = await orgNameOf(letter.organizationID);
    const name = letter.subject.snapshotName || 'Colleague';
    const needsSignature = letter.acknowledgement?.required === true;

    // ── Email ──
    const to = (letter.subject.snapshotEmail || '').trim();
    if (to) {
        try {
            await emailService.sendLetterReady({
                to, name,
                letterLabel: letter.letterTypeLabel || 'Document',
                referenceNumber: letter.referenceNumber || '',
                companyName,
                needsSignature,
                loginUrl: myLettersUrl(),
            });
            out.emailed = true;
        } catch (e) {
            console.error(`[LetterDelivery] Email failed for ${letter._id}:`, e.message);
        }
    } else {
        out.reason = 'the subject has no email address on record';
    }

    // ── In-app (+ push, which NotificationService dispatches for us) ──
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js');
        await NotificationService.emit({
            type: 'letterIssued',
            orgID: letter.organizationID,
            title: needsSignature ? `Please sign your ${letter.letterTypeLabel}` : `${letter.letterTypeLabel} issued`,
            body: needsSignature
                ? `Your ${letter.letterTypeLabel}${letter.referenceNumber ? ` (${letter.referenceNumber})` : ''} is ready and needs your acknowledgement.`
                : `Your ${letter.letterTypeLabel}${letter.referenceNumber ? ` (${letter.referenceNumber})` : ''} is available under My Letters.`,
            recipients: [{ user: letter.subject.employeeID }],
            link: '/my-letters',
            relatedModel: 'IssuedLetter',
            relatedId: letter._id,
            ...(needsSignature ? { priority: 'high' } : {}),
        });
        out.notified = true;
    } catch (e) {
        console.error(`[LetterDelivery] Notification failed for ${letter._id}:`, e.message);
    }

    // Record what was actually sent, so "did this person ever get told?" is answerable
    // from the letter itself rather than from mail-server logs. A document write, because
    // IssuedLetter's subject rule is a path validator and path validators do not run on
    // query-level writes.
    if (out.emailed && typeof letter.save === 'function') {
        try {
            letter.delivery = {
                ...(letter.delivery?.toObject?.() || letter.delivery || {}),
                emailedAt: new Date(),
                emailTo: to,
            };
            await letter.save();
        } catch (e) {
            console.error(`[LetterDelivery] Could not stamp delivery on ${letter._id}:`, e.message);
        }
    }

    return out;
};

/**
 * Tell the NAMED approver that a letter is waiting for them.
 *
 * Only fires when the letter was actually routed to a person. In `permission` mode the
 * letter is visible to every holder of the type's `approverPermission` in the Approvals
 * tab, and there is no single inbox to ping — resolving "everyone who holds this
 * permission" to a concrete recipient list is a different feature, and guessing at it
 * would mail the whole HR team on every letter.
 *
 * @returns {Promise<boolean>} whether a notification was emitted
 */
export const notifyApproverAssigned = async ({ letter }) => {
    const approverID = letter?.approval?.assignedApproverID;
    if (!approverID) return false;

    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js');
        await NotificationService.emit({
            type: 'letterPendingApproval',
            orgID: letter.organizationID,
            title: 'Letter awaiting your approval',
            body: `A ${letter.letterTypeLabel} for ${letter.subject?.snapshotName || 'an employee'} is waiting for your approval.`,
            recipients: [{ user: approverID }],
            link: '/letters',
            relatedModel: 'IssuedLetter',
            relatedId: letter._id,
            priority: 'high',
        });
        return true;
    } catch (e) {
        console.error(`[LetterDelivery] Approver notification failed for ${letter._id}:`, e.message);
        return false;
    }
};

/**
 * CHASE a letter the subject was asked to acknowledge and has not.
 *
 * Lives here, next to `notifyLetterIssued`, and not inside the scheduler that calls it —
 * "how we reach the subject of a letter" is one decision (which email helper, which
 * notification type, which link, and the employee-subject rule), and the first version of
 * the chase re-made every one of those inline, in-app only. A second delivery path is a
 * second thing to remember to change.
 *
 * ⚠️ EMPLOYEE SUBJECTS ONLY, for the same reason `notifyLetterIssued` is: a candidate has
 * no portal inbox to chase, and their copy reaches them through the OTP-gated careers page.
 *
 * ⚠️ IT DOES NOT DECIDE WHETHER TO CHASE. Whether this letter is due a reminder, and
 * whether the org has any left, is the scheduler's query — and the counter it bumps is what
 * makes the reminders stop. Putting the "should I?" here as well would be two places
 * deciding one thing.
 *
 * @returns {Promise<{emailed: boolean, notified: boolean}>} never throws
 */
export const remindLetterAcknowledgement = async ({ letter, attempt = 1, of = 3 }) => {
    const out = { emailed: false, notified: false };
    if (letter?.subject?.kind !== 'employee' || !letter.subject.employeeID) return out;

    const companyName = await orgNameOf(letter.organizationID);
    const name = letter.subject.snapshotName || 'Colleague';
    const label = letter.letterTypeLabel || 'letter';

    const to = (letter.subject.snapshotEmail || '').trim();
    if (to) {
        try {
            await emailService.sendLetterAcknowledgementReminder({
                to, name,
                letterLabel: label,
                referenceNumber: letter.referenceNumber || '',
                companyName,
                loginUrl: myLettersUrl(),
                attempt, of,
            });
            out.emailed = true;
        } catch (e) {
            console.error(`[LetterDelivery] Reminder email failed for ${letter._id}:`, e.message);
        }
    }

    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js');
        await NotificationService.emit({
            type: 'letterAcknowledgementPending',
            orgID: letter.organizationID,
            title: 'Please acknowledge your letter',
            body: `${letter.referenceNumber ? `${label} (${letter.referenceNumber})` : `Your ${label}`} is waiting for your acknowledgement.`,
            recipients: [{ user: letter.subject.employeeID }],
            link: '/my-letters',
            relatedModel: 'IssuedLetter',
            relatedId: letter._id,
            priority: 'high',
            // One key per LETTER, so the second and third reminders update the same bell row
            // instead of stacking three identical ones.
            aggregationKey: `letterAck_${letter._id}`,
        });
        out.notified = true;
    } catch (e) {
        console.error(`[LetterDelivery] Reminder notification failed for ${letter._id}:`, e.message);
    }

    return out;
};
