'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLinkHandler } = require('../src/commands/community/ets');

function setup({ departed = false, linked = false, billing = true } = {}) {
    const user = '222222222222222222';
    const driver = {
        id: '101', userName: 'Testfahrer', inSped: true,
        spedition: { id: '42' }, rank: { name: 'Fahrer' },
    };

    const state = {
        departed, linked, pending: null, profile: '',
        lookups: 0, roles: 0, writes: 0, entries: [],
        clock: Date.parse('2026-12-02T10:00:00Z'),
        failBooking: false,
    };

    const link = () => state.linked
        ? { verified: true, discordId: user, spedvUserId: '101', spedvName: 'Testfahrer' }
        : null;

    const store = {
        isDepartedDriver(id) {
            assert.equal(id, '101');
            return state.departed;
        },
        recordReentry(event) {
            assert.equal(state.departed, true);
            if (state.failBooking) throw new Error('Simulierter SQLite-Fehler');
            state.departed = false;
            state.entries.push(event);
            return { updated: true, effectiveAt: event.now.toISOString() };
        },
    };

    const deps = {
        env: {
            GUILD_ID: 'guild', SPEDV_API_KEY: 'test', ETS_ROLE_ID: 'role',
            ETS_ALLOWED_RANKS: 'Fahrer', SPEDV_SPEDITION_ID: '42',
            BILLING_ENABLED: billing ? 'true' : 'false',
        },
        now: () => new Date(state.clock),
        logger: { warn() {}, error() {} },
        isModuleEnabled: () => true,
        getBillingContext: () => {
            assert.equal(billing, true, 'Bei abgeschalteter Abrechnung nicht auf SQLite zugreifen');
            return { enabled: true, store };
        },
        api: {
            async fetchUsers(options) {
                assert.deepEqual(options, { fresh: true });
                state.lookups++;
                return [{ ...driver }];
            },
            findDriver: users => users[0] ?? null,
            isRankAllowed: () => true,
            getLinkRecord: link,
            getLinkRecordBySpedvUserId: link,
            setLink(name, discordId, id) {
                assert.deepEqual([name, discordId, id], ['Testfahrer', user, '101']);
                state.writes++;
                state.linked = true;
            },
            async fetchAboutMe() { return state.profile; },
        },
        verification: {
            TTL_MS: 30 * 60_000,
            getPending: () => state.pending,
            clearPending() { state.pending = null; },
            createPending(discordId, spedvName, spedvUserId) {
                state.pending = { discordId, spedvName, spedvUserId, code: 'HKC-TEST' };
                return state.pending;
            },
            codeInText: (text, code) => text.includes(code),
        },
        async applyRoles() {
            state.roles++;
            return { added: 0, removed: 0, skipped: false };
        },
    };

    const handler = createLinkHandler(deps);
    async function call() {
        state.clock += 16_000;
        let reply;
        await handler({
            guild: { id: 'guild' }, user: { id: user }, member: {},
            options: { getString: () => 'Testfahrer' },
            async deferReply() {},
            async editReply(payload) { reply = payload; },
        });
        assert.ok(reply?.embeds?.length, 'Der Handler muss dem Fahrer antworten');
        return reply.embeds[0].data;
    }
    return { state, driver, deps, call, user };
}

test('Erstverifizierung verknüpft das Konto, erzeugt aber keinen Wiedereintritt', async () => {
    const { state, call } = setup();
    await call();
    assert.equal(state.writes, 0);
    state.profile = 'HKC-TEST';
    await call();
    assert.equal(state.linked, true);
    assert.equal(state.roles, 1);
    assert.equal(state.entries.length, 0);
});

test('Rückkehrer: erst mit Profilcode buchen, spätere Aufrufe verschieben nichts', async () => {
    const { state, call, user } = setup({ departed: true });
    await call();
    await call(); // Profilcode fehlt weiterhin
    assert.equal(state.linked, false);
    assert.equal(state.roles, 0);
    assert.equal(state.entries.length, 0);

    state.profile = 'Mein Code: HKC-TEST';
    const answer = await call();
    assert.match(answer.description, /Wiedereintritt bestätigt/);
    assert.equal(state.entries.length, 1);
    assert.equal(state.entries[0].actor, user);
    assert.equal(state.entries[0].spedvUserId, '101');
    const boundary = state.entries[0].now.getTime();
    assert.equal(boundary, state.clock);

    await call();
    assert.equal(state.entries.length, 1);
    assert.equal(state.entries[0].now.getTime(), boundary);
    assert.equal(state.writes, 1);
});

test('Restlink nach Austritt ersetzt keinen Profilnachweis', async () => {
    const { state, call } = setup({ departed: true, linked: true });
    await call();
    assert.ok(state.pending);
    assert.equal(state.entries.length, 0);
    assert.equal(state.roles, 0);
});

test('Mitgliedschaft beim letzten Abruf unklar: weder Link noch Buchung', async () => {
    const { state, call, deps, driver } = setup({ departed: true });
    await call();
    state.profile = 'HKC-TEST';
    let n = 0;
    deps.api.fetchUsers = async () => [{ ...driver, inSped: ++n === 1 ? true : undefined }];
    await call();
    assert.equal(n, 2);
    assert.equal(state.writes, 0);
    assert.equal(state.entries.length, 0);
    assert.equal(state.roles, 0);
});

test('SQLite-Teilfehler: kein falscher Erfolg, erneuter Versuch bucht genau einmal', async () => {
    const { state, call } = setup({ departed: true });
    await call();
    state.profile = 'HKC-TEST';
    state.failBooking = true;
    const answer = await call();
    assert.match(answer.description, /nicht abgeschlossen/);
    assert.equal(state.linked, true);
    assert.equal(state.departed, true);
    assert.equal(state.roles, 0);

    state.failBooking = false;
    await call();
    assert.equal(state.entries.length, 1);
    assert.equal(state.roles, 1);
});

test('Bei deaktivierter Abrechnung funktioniert die normale Verknüpfung ohne SQLite', async () => {
    const { state, call } = setup({ billing: false });
    await call();
    state.profile = 'HKC-TEST';
    await call();
    assert.equal(state.linked, true);
    assert.equal(state.entries.length, 0);
});
