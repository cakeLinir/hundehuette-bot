'use strict';

const { StoreError, plain, plainAll, requireText } = require('./db');
const { parseTimestamp } = require('./time');

const DEPARTURE_REASON = 'Austritt aus der Spedition';
const DEPARTED = 'driver_departed';
const REENTERED = 'driver_reentered';

function requireUserId(value) {
    const id = String(value ?? '').trim();
    if (!/^\d+$/.test(id)) throw new StoreError('Ungültige SpedV-ID des Fahrers.');
    return id;
}

function requireInstant(value) {
    const date = value instanceof Date ? value : parseTimestamp(value);
    if (!date || !Number.isFinite(date.getTime())) {
        throw new StoreError('Ungültiger Zeitpunkt. Ein Datum als Text benötigt eine Zeitzone.');
    }
    return date.toISOString();
}

// Bestehende Austritte vor diesem Update haben noch kein effectiveAt.
// Für sie ist der protokollierte Audit-Zeitpunkt maßgeblich.
function effectiveAt(row) {
    const details = row.details_json ? JSON.parse(row.details_json) : {};
    return requireInstant(details.effectiveAt ?? row.at);
}

function createDepartureApi({ db, transaction, writeAudit }) {
    const st = {
        latest: db.prepare(`
            SELECT action, at, details_json
            FROM audit
            WHERE subject = ? AND action IN ('driver_departed', 'driver_reentered')
            ORDER BY id DESC LIMIT 1
        `),
        latestAll: db.prepare(`
            SELECT a.subject, a.action, a.at, a.details_json
            FROM audit a
            JOIN (
                SELECT subject, MAX(id) AS last_id
                FROM audit
                WHERE action IN ('driver_departed', 'driver_reentered')
                GROUP BY subject
            ) last ON last.last_id = a.id
        `),
        openInvoices: db.prepare(`
            SELECT * FROM invoices
            WHERE spedv_user_id = ? AND status IN ('draft', 'sent')
            ORDER BY billing_month, number
        `),
        paidSummary: db.prepare(`
            SELECT COUNT(*) AS count, COALESCE(SUM(total_eur), 0) AS total_eur
            FROM invoices WHERE spedv_user_id = ? AND status = 'paid'
        `),
        voidInvoice: db.prepare(`
            UPDATE invoices SET status = 'void', void_at = ?, void_by = ?, void_reason = ?
            WHERE id = ?
        `),
        deactivateLines: db.prepare('UPDATE invoice_lines SET active = 0 WHERE invoice_id = ?'),
        uninvoicedFines: db.prepare(`
            SELECT e.task_id, e.visible_id, e.billing_month, e.effective_fine_eur AS fine_eur,
                   e.decision_id, e.decision_kind
            FROM task_effective e
            WHERE e.spedv_user_id = ? AND e.effective_status = 'fine'
              AND NOT EXISTS (
                  SELECT 1 FROM invoice_lines l
                  WHERE l.task_id = e.task_id AND l.active = 1
              )
            ORDER BY e.billing_month, e.completed_at, e.task_id
        `),
        openReviews: db.prepare(`
            SELECT task_id, visible_id, billing_month FROM task_effective
            WHERE spedv_user_id = ? AND effective_status = 'open_review'
            ORDER BY billing_month, completed_at, task_id
        `),
        revokeDecision: db.prepare(`
            UPDATE decisions SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ?
        `),
        insertDecision: db.prepare(`
            INSERT INTO decisions
                (task_id, kind, speed_kmh, excess_kmh, fine_eur, reason, decided_by, decided_at)
            VALUES (?, ?, NULL, NULL, 0, ?, ?, ?)
        `),
    };

    // Ein Snapshot für die Vorauswahl oder Generalprüfung. Direkt vor dem
    // Speichern kann dieselbe Regel ohne Snapshot den aktuellen Stand prüfen.
    function membershipSnapshot() {
        return new Map(st.latestAll.all().map(row => [String(row.subject), row]));
    }

    function membershipOf(id, snapshot) {
        if (id == null) return null;
        const key = String(id);
        return snapshot ? snapshot.get(key) ?? null : st.latest.get(key) ?? null;
    }

    function isDepartedDriver(id, snapshot) {
        return membershipOf(id, snapshot)?.action === DEPARTED;
    }

    function departedDriverIds() {
        const result = new Set();
        for (const [id, row] of membershipSnapshot()) {
            if (row.action === DEPARTED) result.add(id);
        }
        return result;
    }

    function mayImportTrip(id, startTime, snapshot) {
        const row = membershipOf(id, snapshot);
        if (!row) return true;
        if (row.action === DEPARTED) return false;

        // Ein unbekannter Fahrtstart beweist nicht, dass die Fahrt nach
        // dem Wiedereintritt begonnen hat. Keine automatische Belastung.
        const start = parseTimestamp(startTime);
        return start !== null && start.getTime() >= Date.parse(effectiveAt(row));
    }

    function recordReentry({ spedvUserId, actor, now = new Date() }) {
        const user = requireUserId(spedvUserId);
        const who = requireText(actor, 'Die ausführende Person', 1, 64);
        const iso = requireInstant(now);

        return transaction(() => {
            const last = st.latest.get(user);
            if (!last) {
                throw new StoreError('Für diesen Fahrer ist kein bestätigter Austritt gespeichert.');
            }
            if (last.action === REENTERED) {
                return { updated: false, spedvUserId: user, effectiveAt: effectiveAt(last) };
            }
            if (iso < effectiveAt(last)) {
                throw new StoreError('Der Wiedereintritt darf nicht vor dem Austritt liegen.');
            }

            writeAudit(who, REENTERED, user, { effectiveAt: iso });
            return { updated: true, spedvUserId: user, effectiveAt: iso };
        });
    }

    function previewDeparture(spedvUserId) {
        const user = requireUserId(spedvUserId);
        const openInvoices = plainAll(st.openInvoices.all(user)).map(invoice => ({
            number: invoice.number,
            month: invoice.billing_month,
            status: invoice.status,
            totalEur: invoice.total_eur,
        }));
        const uninvoicedFines = plainAll(st.uninvoicedFines.all(user)).map(fine => ({
            taskId: fine.task_id,
            visibleId: fine.visible_id,
            month: fine.billing_month,
            fineEur: fine.fine_eur,
        }));
        const openReviews = plainAll(st.openReviews.all(user)).map(review => ({
            taskId: review.task_id,
            visibleId: review.visible_id,
            month: review.billing_month,
        }));
        const paid = plain(st.paidSummary.get(user));

        return {
            spedvUserId: user,
            openInvoices,
            uninvoicedFines,
            openReviews,
            paid: { count: Number(paid.count), totalEur: Number(paid.total_eur) },
            nothingToDo: !openInvoices.length && !uninvoicedFines.length && !openReviews.length,
        };
    }

    function recordDeparture({ spedvUserId, actor, reason = DEPARTURE_REASON, now = new Date() }) {
        const user = requireUserId(spedvUserId);
        const who = requireText(actor, 'Die ausführende Person', 1, 64);
        const why = requireText(reason, 'Die Begründung', 3, 500);
        const iso = requireInstant(now);

        return transaction(() => {
            const last = st.latest.get(user);
            if (last?.action === REENTERED && iso < effectiveAt(last)) {
                throw new StoreError('Der Austritt darf nicht vor dem letzten Wiedereintritt liegen.');
            }

            const voided = [];
            const waived = [];
            const dismissed = [];

            for (const invoice of st.openInvoices.all(user)) {
                st.voidInvoice.run(iso, who, why, invoice.id);
                st.deactivateLines.run(invoice.id);
                writeAudit(who, 'invoice_voided', invoice.number, {
                    reason: why, previousStatus: invoice.status,
                    totalEur: invoice.total_eur, departure: true,
                });
                voided.push(invoice.number);
            }

            for (const fine of st.uninvoicedFines.all(user)) {
                if (fine.decision_kind === 'assess') {
                    st.revokeDecision.run(iso, who, why, fine.decision_id);
                    writeAudit(who, 'decision_revoked', fine.task_id, {
                        kind: 'assess', reason: why, departure: true,
                    });
                }
                st.insertDecision.run(fine.task_id, 'waive', why, who, iso);
                writeAudit(who, 'decision_waive', fine.task_id, {
                    reason: why, fineEur: 0, previousFineEur: fine.fine_eur, departure: true,
                });
                waived.push(fine.task_id);
            }

            for (const review of st.openReviews.all(user)) {
                st.insertDecision.run(review.task_id, 'dismiss', why, who, iso);
                writeAudit(who, 'decision_dismiss', review.task_id, {
                    reason: why, fineEur: 0, departure: true,
                });
                dismissed.push(review.task_id);
            }

            if (last?.action !== DEPARTED || voided.length || waived.length || dismissed.length) {
                writeAudit(who, DEPARTED, user, {
                    effectiveAt: last?.action === DEPARTED ? effectiveAt(last) : iso,
                    reason: why, voided, waived, dismissed,
                });
            }
            return { spedvUserId: user, voided, waived, dismissed };
        });
    }

    return {
        previewDeparture, recordDeparture, recordReentry,
        departedDriverIds, isDepartedDriver, membershipSnapshot, mayImportTrip,
    };
}

module.exports = { createDepartureApi, DEPARTURE_REASON };
