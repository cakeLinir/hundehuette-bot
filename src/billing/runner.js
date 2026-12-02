'use strict';

const rules = require('./rules');
const { StoreError } = require('./db');
const {
    OUTCOMES, REASONS, evaluateTask, detectGame, isBillableState, stateName,
} = require('./evaluate');
const { berlinMonth, isMonthClosed, monthWindowMs, monthsBetween } = require('./time');

const STORABLE = [OUTCOMES.FINE, OUTCOMES.CLEAR, OUTCOMES.REVIEW];
const MAX_REPORTED_OPEN_TASKS = 50;
let running = false;

function provisionalMonth(listItem, currentMonth, billingStartMonth) {
    const start = new Date(listItem.startTime);
    const month = Number.isFinite(start.getTime()) ? berlinMonth(start) : currentMonth;
    return month < billingStartMonth ? billingStartMonth : month;
}

function summarizeBatch(batch) {
    return {
        month: batch.month,
        created: batch.created,
        updated: batch.updated,
        blocked: batch.blocked,
        lateFines: batch.lateFines,
        drivers: batch.results.map(result => ({
            spedvUserId: result.spedvUserId,
            created: Boolean(result.created),
            updated: Boolean(result.updated),
            reason: result.reason ?? null,
            number: result.invoice?.number ?? null,
            totalEur: result.invoice?.total_eur ?? null,
            blockers: result.blockers ?? [],
            lateTaskIds: result.lateTaskIds ?? [],
        })),
    };
}

async function execute({ client, store, speditionId, at, createDrafts, maxEvaluations, lookbackDays, actor }) {
    const startedAt = new Date();
    const billingStartMonth = rules.billingStartDate.slice(0, 7);
    const currentMonth = berlinMonth(at);
    const cutoffMs = monthWindowMs(billingStartMonth, lookbackDays).startMs;
    const listed = await client.fetchTasks();
    const byId = new Map(listed.map(task => [String(task.id), task]));
    const membership = store.membershipSnapshot();
    const known = store.knownFinalTaskIds();

    const report = {
        startedAt: startedAt.toISOString(), finishedAt: null, durationMs: 0,
        listed: listed.length, skippedOld: 0, skippedKnown: 0, deferred: 0, evaluated: 0,
        stored: { inserted: 0, updated: 0, unchanged: 0 },
        outcomes: { fine: 0, clear: 0, review: 0 },
        ignored: {}, newFines: [], newReviews: [], reopened: [], staleInvoiced: [],
        drafts: [], dueReminders: [], openTasks: [], openTaskCount: 0, errors: [],
    };
    const ignore = reason => {
        report.ignored[reason] = (report.ignored[reason] ?? 0) + 1;
    };

    const candidates = [];
    for (const task of listed) {
        if (!store.mayImportTrip(task.userID, task.startTime, membership)) {
            ignore('driver_departed');
            continue;
        }
        const startedMs = new Date(task.startTime).getTime();
        if (Number.isFinite(startedMs) && startedMs < cutoffMs) {
            report.skippedOld += 1;
            continue;
        }
        if (!isBillableState(task.state)) {
            if (rules.openStates.includes(Number(task.state))) {
                report.openTaskCount += 1;
                if (report.openTasks.length < MAX_REPORTED_OPEN_TASKS) {
                    report.openTasks.push({
                        taskId: String(task.id), state: Number(task.state),
                        stateName: stateName(task.state), startTime: task.startTime ?? null,
                    });
                }
            }
            continue;
        }
        if (known.has(String(task.id))) {
            report.skippedKnown += 1;
            continue;
        }
        candidates.push(task);
    }

    candidates.sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
    const batch = candidates.slice(0, maxEvaluations);
    report.deferred = candidates.length - batch.length;

    for (const listItem of batch) {
        const taskId = String(listItem.id);
        try {
            let details;
            try {
                details = await client.fetchTaskDetails(taskId);
            } catch {
                details = null;
            }
            const game = detectGame(listItem);
            const result = await evaluateTask(
                { listItem, details, loadDriveData: () => client.fetchDriveData(taskId) },
                { speditionId, game }
            );
            report.evaluated += 1;

            if (result.outcome === OUTCOMES.REVIEW &&
                result.reason === REASONS.DETAILS_UNAVAILABLE &&
                result.billingMonth === null) {
                result.billingMonth = provisionalMonth(listItem, currentMonth, billingStartMonth);
            }

            if (!STORABLE.includes(result.outcome)) {
                ignore(result.outcome);
                continue;
            }

            // Ohne Snapshot: Austritt oder Wiedereintritt können während der
            // asynchronen SpedV-Abfragen bestätigt worden sein.
            if (!store.mayImportTrip(listItem.userID, listItem.startTime) ||
                !store.mayImportTrip(result.spedvUserId, listItem.startTime)) {
                ignore('driver_departed');
                continue;
            }

            const saved = store.recordEvaluation(result, { actor });
            report.stored[saved.action] += 1;
            report.outcomes[result.outcome] += 1;

            if (saved.action !== 'inserted' && saved.action !== 'updated') continue;

            if (result.outcome === OUTCOMES.FINE) {
                report.newFines.push({
                    taskId, visibleId: result.visibleId,
                    spedvUserId: result.spedvUserId, spedvName: result.spedvName,
                    billingMonth: result.billingMonth, game: result.game,
                    unit: result.evidence.unit,
                    maxSpeed: result.evidence.maxSpeed ?? result.evidence.maxVelocityKmh,
                    maxVelocityKmh: result.evidence.maxVelocityKmh,
                    fineEur: result.evidence.fineEur,
                });
            } else if (result.outcome === OUTCOMES.REVIEW) {
                report.newReviews.push({
                    taskId, visibleId: result.visibleId,
                    spedvUserId: result.spedvUserId, spedvName: result.spedvName,
                    billingMonth: result.billingMonth, game: result.game,
                    reason: result.reason, message: result.message,
                });
            }
        } catch (error) {
            report.errors.push({ taskId, message: error.message });
        }
    }

    const months = monthsBetween(billingStartMonth, currentMonth);
    const latestMembership = store.membershipSnapshot();

    for (const month of months) {
        for (const row of store.summarizeMonth(month)) {
            const user = row.spedv_user_id;
            if (!row.fines || store.isDepartedDriver(user, latestMembership)) continue;

            for (const fine of store.listFines({ month, spedvUserId: user })) {
                const current = byId.get(fine.task_id);
                // Historische, bereits gebuchte Fahrten früherer Mitgliedschaften
                // sind kein neuer Prüffall. Fehlt der Listeneintrag, kann wenigstens
                // ein Abschluss vor dem Wiedereintritt die alte Fahrt sicher belegen.
                if (!store.mayImportTrip(
                    user, current ? current.startTime : fine.completed_at, latestMembership
                )) continue;

                if (current && isBillableState(current.state)) continue;
                const message = current
                    ? `Der Status ist jetzt ${stateName(current.state)}.`
                    : 'Der Auftrag ist in SpedV nicht mehr vorhanden.';

                try {
                    const reopened = store.reopenTask({
                        taskId: fine.task_id, reason: 'state_changed', message, actor,
                    });
                    if (reopened.action === 'reopened') {
                        report.reopened.push({
                            taskId: fine.task_id, visibleId: fine.visible_id,
                            spedvName: row.spedv_name, message,
                        });
                    }
                } catch (error) {
                    if (!(error instanceof StoreError)) throw error;
                    report.staleInvoiced.push({
                        taskId: fine.task_id, visibleId: fine.visible_id,
                        spedvName: row.spedv_name, billingMonth: month, message,
                    });
                }
            }
        }
    }

    if (createDrafts) {
        for (const month of months) {
            if (!isMonthClosed(month, at)) continue;
            const draftBatch = store.createDraftsForMonth({ month, actor, now: at });
            if (draftBatch.results.length) report.drafts.push(summarizeBatch(draftBatch));
        }
    }

    report.dueReminders = store.listDueForReminder(at);
    const finishedAt = new Date();
    report.finishedAt = finishedAt.toISOString();
    report.durationMs = finishedAt - startedAt;
    return report;
}

async function runBilling({
    client, store, speditionId, now = new Date(), createDrafts = true,
    maxEvaluations = 200, lookbackDays = rules.defaultLookbackDays, actor = 'system',
}) {
    if (running) return { skipped: 'Ein Abrechnungslauf ist bereits aktiv.' };
    const at = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(at.getTime())) throw new TypeError('Ungültiger Zeitpunkt.');

    running = true;
    try {
        return await execute({
            client, store, speditionId: String(speditionId), at,
            createDrafts, maxEvaluations, lookbackDays, actor,
        });
    } finally {
        running = false;
    }
}

module.exports = { runBilling };
