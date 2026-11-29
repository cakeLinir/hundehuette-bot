'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openStore } = require('../src/billing/store');
const { runBilling } = require('../src/billing/runner');

const FORMER = '101';
const ACTIVE = '202';
const COMPANY = '42';
const OCT = '2026-10-20';
const NOV = '2026-11-20';
const exitAt = new Date('2026-11-29T18:00:00Z');
const closeAt = new Date('2026-12-01T06:00:00Z');

// Die Listenposition kommt erst nach dem Austritt an. Die Fahrt selbst lag davor.
function trip(id, driver, day) {
    return { id, state: 2, userID: Number(driver), startTime: `${day}T10:00:00Z`, currency: 'EUR' };
}

function clientFor(rows) {
    return {
        async fetchTasks() { return rows.map(row => ({ ...row })); },
        async fetchTaskDetails(id) {
            const row = rows.find(entry => String(entry.id) === String(id));
            assert.ok(row, `Unbekannter Testauftrag: ${id}`);
            return {
                state: row.state, spedition: { id: COMPANY },
                user: { id: row.userID, userName: `Fahrer-${row.userID}` },
                currency: row.currency, starttime: row.startTime,
                endtime: row.startTime.replace('10:00', '11:00'), maxVelocityKMH: 100,
            };
        },
        async fetchDriveData(id) {
            const row = rows.find(entry => String(entry.id) === String(id));
            return [{ timestamp: row.startTime, velocity: 100, speedLimit: 90 }];
        },
    };
}

test('Nach Austritt: verspätete Fahrt erzeugt weder offene Strafe noch Entwurf; bezahlte Historie und anderer Fahrer bleiben korrekt', async t => {
    const store = openStore({ file: ':memory:' });
    t.after(() => store.close());
    const rows = [trip(11, FORMER, OCT)];
    const client = clientFor(rows);
    const run = now => runBilling({ client, store, speditionId: COMPANY, now });

    // Eine bereits bezahlte Oktoberrechnung ausschließlich in der Testdatenbank aufbauen.
    const first = await run(exitAt);
    assert.deepEqual(first.errors, []);
    const [october] = store.listInvoices({ month: '2026-10', spedvUserId: FORMER });
    assert.equal(october?.total_eur, 500, 'Testvoraussetzung: Oktoberrechnung über 500 EUR');
    store.recordSendAttempt({ number: october.number, discordId: '222222222222222222', actor: 'test', now: exitAt });
    store.recordDeliveryResult({ number: october.number, delivery: 'delivered', actor: 'test' });
    store.markPaid({ number: october.number, actor: 'test', now: exitAt });
    const paidBefore = store.getInvoice(october.number);
    store.recordDeparture({ spedvUserId: FORMER, actor: 'test-gf', now: exitAt });

    rows.push(trip(12, FORMER, NOV), trip(13, ACTIVE, NOV));
    const report = await run(closeAt);
    assert.deepEqual(report.errors, [], 'Ein Importfehler ist keine Austrittssperre');
    assert.deepEqual(store.getInvoice(october.number), paidBefore, 'Bezahlte Rechnung samt Zeilen bleibt unverändert');
    const activeDrafts = store.listInvoices({ month: '2026-11', spedvUserId: ACTIVE, status: 'draft' });
    assert.deepEqual(activeDrafts.map(row => row.total_eur), [500], 'Anderer Fahrer wird ohne Discord-Link normal abgerechnet');

    // Gemeinsam prüfen: die Fehlermeldung zeigt sowohl die Strafe als auch den Entwurf.
    assert.deepEqual({
        neueStrafen: report.newFines.filter(row => row.spedvUserId === FORMER).length,
        offeneStrafen: store.listFines({ month: '2026-11', spedvUserId: FORMER }).length,
        offenePrueffaelle: store.listOpenReviews({ month: '2026-11' }).filter(row => row.spedv_user_id === FORMER).length,
        entwuerfe: store.listInvoices({ month: '2026-11', spedvUserId: FORMER, status: 'draft' }).length,
    }, { neueStrafen: 0, offeneStrafen: 0, offenePrueffaelle: 0, entwuerfe: 0 });
});
