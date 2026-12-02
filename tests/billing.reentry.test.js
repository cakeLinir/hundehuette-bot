'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openStore } = require('../src/billing/store');
const { runBilling } = require('../src/billing/runner');

const user = '101';
const exit = new Date('2026-11-15T12:00:00Z');
const reentry = new Date('2026-11-20T10:00:00Z'); // 11:00 Uhr Berlin
const close = new Date('2026-12-01T06:00:00Z');

test('Nach bestätigtem Wiedereintritt zählt der Fahrtstart, einschließlich des Grenzzeitpunkts', async t => {
    const store = openStore({ file: ':memory:' });
    t.after(() => store.close());
    store.recordDeparture({ spedvUserId: user, actor: 'test-gf', now: exit });
    assert.equal(typeof store.recordReentry, 'function', 'Speicherfunktion recordReentry für bestätigten Wiedereintritt fehlt');
    store.recordReentry({ spedvUserId: user, actor: 'test-gf', now: reentry });

    // Alle vier erscheinen erst im Dezember-Import und enden nach dem Wiedereintritt.
    const starts = {
        11: '2026-11-14T10:00:00Z',      // alte Mitgliedschaft
        12: '2026-11-20T09:59:59.999Z',  // eine Millisekunde davor
        13: '2026-11-20T11:00:00+01:00', // exakt an der Grenze, anderer UTC-Offset
        14: '2026-11-20T10:00:00.001Z',  // eine Millisekunde danach
    };
    const client = {
        async fetchTasks() { return Object.entries(starts).map(([id,startTime]) => ({ id, userID: user, state: 2, currency: 'EUR', startTime })); },
        async fetchTaskDetails(id) { return {
            state: 2, spedition: { id: '42' }, user: { id: user, userName: 'Testfahrer' }, currency: 'EUR',
            starttime: starts[id], endtime: '2026-11-20T12:00:00Z', maxVelocityKMH: 100,
        }; },
        async fetchDriveData() { return [{ timestamp: '2026-11-20T11:15:00Z', velocity: 100, speedLimit: 90 }]; },
    };
    const run = () => runBilling({ client, store, speditionId: '42', now: close });
    const first = await run();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.newFines.map(f => f.taskId).sort(), ['13', '14']);
    for (const id of ['11','12']) assert.equal(store.getEffective(id), null);
    const invoices = store.listInvoices({ month: '2026-11', spedvUserId: user });
    assert.equal(invoices.length, 1);
    assert.equal(invoices[0].status, 'draft');
    assert.equal(invoices[0].total_eur, 1000);
    const invoice = store.getInvoice(invoices[0].number);
    assert.deepEqual(invoice.lines.map(l => l.task_id).sort(), ['13', '14']);
    const second = await run();
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.newFines, []);
    assert.deepEqual(store.getInvoice(invoice.number), invoice);
});
