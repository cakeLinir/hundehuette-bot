'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { createEmbed, createErrorEmbed } = require('../../utils/embedBuilder');
const { defineDeparture, executeDeparture } = require('../../utils/etsDeparture');

const COOLDOWN_MS = 15_000;
const norm = value => String(value ?? '').trim().toLowerCase();

function productionDependencies() {
    // Erst beim Aufruf laden. Tests benötigen weder echte Links noch Pending-Dateien.
    return {
        api: require('../../utils/spedvApi'),
        verification: require('../../utils/etsVerification'),
        applyRoles: require('../../utils/spedvRoleSync').applyRoles,
        isModuleEnabled: require('../../utils/moduleManager').isModuleEnabled,
        getBillingContext: require('../../billing/context').getBillingContext,
        logger: require('../../utils/logger'),
        env: process.env,
        now: () => new Date(),
    };
}

function createLinkHandler(deps) {
    const {
        api, verification, applyRoles, isModuleEnabled,
        getBillingContext, logger, env, now,
    } = deps;

    const lastUse = new Map();

    function fail(interaction, text) {
        return interaction.editReply({ embeds: [createErrorEmbed(text)] });
    }

    function billingStore() {
        if (env.BILLING_ENABLED !== 'true') return null;

        const ctx = getBillingContext();
        if (!ctx.enabled || !ctx.store ||
            typeof ctx.store.isDepartedDriver !== 'function' ||
            typeof ctx.store.recordReentry !== 'function') {
            throw new Error('Abrechnung aktiviert, Wiedereintrittsspeicher nicht verfügbar.');
        }
        return ctx.store;
    }

    function readIdentity(driver, discordId) {
        const id = String(driver.id);
        const byName = api.getLinkRecord(driver.userName);
        const byId = api.getLinkRecordBySpedvUserId(id);

        if ([byName, byId].some(link => link && link.discordId !== discordId)) {
            return { error: 'Dieses SpedV-Konto ist mit einem anderen Discord-Konto verknüpft.' };
        }
        if (byName?.spedvUserId && byName.spedvUserId !== id) {
            return { error: 'Dieser Name gehört laut Verknüpfung zu einer anderen SpedV-ID. Bitte melde dich bei der Geschäftsführung.' };
        }

        return {
            linked: byName?.verified === true &&
                byName.spedvUserId === id &&
                byId?.verified === true &&
                byId.discordId === discordId,
        };
    }

    async function lookup(name) {
        // Keine Freischaltung anhand der bis zu 60 Sekunden alten Sync-Liste.
        const users = await api.fetchUsers({ fresh: true });
        return api.findDriver(users, [name]);
    }

    function confirmedMember(driver) {
        return driver?.inSped === true &&
            Boolean(env.SPEDV_SPEDITION_ID) &&
            String(driver.spedition?.id) === String(env.SPEDV_SPEDITION_ID);
    }

    async function finish(interaction, driver, linked, reentry) {
        const extra = reentry?.updated
            ? `\nWiedereintritt bestätigt. Für die Abrechnung zählen Fahrten ab <t:${Math.floor(Date.parse(reentry.effectiveAt) / 1000)}:F>.`
            : '';

        let result;
        try {
            result = await applyRoles(interaction.member, driver, 'ETS2/ATS: SpedV-Rang geprüft');
        } catch (error) {
            logger.error('ETS: Rollenvergabe fehlgeschlagen', error);
            return fail(interaction,
                'Deine Verknüpfung ist gespeichert. Der Bot konnte deine Rollen nicht setzen. Bitte melde dich beim Team.' + extra);
        }

        if (result.skipped) {
            logger.warn(`ETS: Rollen für ${driver.userName} nicht gesetzt: ${result.reason}`);
            return fail(interaction,
                'Deine Verknüpfung ist gespeichert, aber die Rollen konnten nicht abgeglichen werden. Bitte melde dich bei der Geschäftsführung.' + extra);
        }

        const title = reentry?.updated
            ? '🚛 Willkommen zurück!'
            : linked ? '✅ Bereits verknüpft' : '🚚 Willkommen im Fuhrpark!';
        const status = result.added + result.removed > 0
            ? 'Deine Rollen sind aktualisiert' : 'Alles aktuell';

        return interaction.editReply({
            embeds: [createEmbed('success', title,
                `${status}, **${driver.userName}** (${driver.rank?.name}).${extra}`)],
        });
    }

    return async function verifySpedvName(interaction) {
        const guildId = interaction.guild?.id;
        if (!guildId || (env.GUILD_ID && guildId !== env.GUILD_ID) ||
            !isModuleEnabled(guildId, 'ets')) {
            return interaction.reply({
                embeds: [createErrorEmbed('Das ETS2/ATS-Modul ist hier nicht verfügbar.')],
                flags: MessageFlags.Ephemeral,
            });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (!env.SPEDV_API_KEY || !env.ETS_ROLE_ID || !env.ETS_ALLOWED_RANKS) {
            return fail(interaction, 'Das Modul ist noch nicht vollständig eingerichtet. Bitte melde dich beim Team.');
        }

        const discordId = interaction.user.id;
        const time = now().getTime();
        const previous = lastUse.get(discordId);
        if (previous !== undefined && time - previous < COOLDOWN_MS) {
            return fail(interaction, 'Bitte warte ein paar Sekunden, bevor du den Befehl erneut nutzt.');
        }
        lastUse.set(discordId, time);

        const name = interaction.options.getString('spedv-name', true).trim();
        if (!name) return fail(interaction, 'Bitte gib deinen exakten SpedV-Namen an.');

        let driver;
        try {
            driver = await lookup(name);
        } catch (error) {
            logger.error('ETS: SpedV-Fahrerliste nicht erreichbar', error);
            return fail(interaction, 'SpedV ist gerade nicht erreichbar. Versuch es später nochmal.');
        }

        if (!driver) {
            return fail(interaction, 'Ich finde diesen Namen nicht in unserer Spedition. Prüfe die Schreibweise und deine Mitgliedschaft.');
        }
        if (!api.isRankAllowed(driver)) {
            return fail(interaction, 'Dein Rang ist noch nicht freigeschaltet. Du brauchst mindestens **Fahrer auf Probe**.');
        }

        const id = String(driver.id ?? '').trim();
        if (!/^\d+$/.test(id)) {
            return fail(interaction, 'Die SpedV-ID ist ungültig. Eine sichere Zuordnung ist nicht möglich.');
        }

        let store;
        let departed;
        let identity;
        try {
            store = billingStore();
            departed = store?.isDepartedDriver(id) === true;
            identity = readIdentity(driver, discordId);
        } catch (error) {
            logger.error('ETS: Verknüpfung oder Mitgliedschaftsstatus nicht lesbar', error);
            return fail(interaction, 'Dein Status konnte nicht sicher geprüft werden. Bitte später erneut versuchen.');
        }

        if (identity.error) return fail(interaction, identity.error);
        if (departed && !confirmedMember(driver)) {
            return fail(interaction, 'SpedV bestätigt deine aktive HKC-Mitgliedschaft noch nicht. Der Wiedereintritt wurde nicht gebucht.');
        }

        // Normaler Rollenabgleich. Bei gespeichertem Austritt ausdrücklich NICHT
        // abkürzen – auch dann nicht, wenn nach einem Teilfehler noch ein Link besteht.
        if (identity.linked && !departed) {
            return finish(interaction, driver, true, null);
        }

        const pending = verification.getPending(discordId);
        if (!pending || String(pending.spedvUserId) !== id ||
            norm(pending.spedvName) !== norm(driver.userName)) {
            verification.clearPending(discordId);
            const created = verification.createPending(discordId, driver.userName, id);
            return interaction.editReply({
                embeds: [createEmbed('info', '🔐 SpedV-Profil bestätigen',
                    `1. Trage diesen Code in SpedV unter **Über mich** ein: **\`${created.code}\`**\n` +
                    `2. Speichere dein Profil.\n` +
                    `3. Führe **/ets link** mit demselben Namen erneut aus.\n\n` +
                    `Der Code ist ${verification.TTL_MS / 60_000} Minuten gültig.`)],
            });
        }

        let profile;
        try {
            profile = await api.fetchAboutMe(id);
        } catch (error) {
            logger.error('ETS: Profil nicht lesbar', error);
            return fail(interaction, 'Dein SpedV-Profil ist gerade nicht erreichbar. Versuch es später nochmal.');
        }

        if (!verification.codeInText(profile, pending.code)) {
            return fail(interaction,
                `Ich finde den Code noch nicht. Speichere **\`${pending.code}\`** unter **Über mich** und nutze erneut **/ets link**.`);
        }

        // Vor der verbindlichen Buchung nochmals frisch prüfen. Ein API-Fehler,
        // Rangwechsel oder anderer Fahrer unter demselben Namen darf nicht genügen.
        try {
            driver = await lookup(name);
        } catch (error) {
            logger.error('ETS: abschließende Mitgliedschaftsprüfung fehlgeschlagen', error);
            return fail(interaction, 'Die abschließende SpedV-Prüfung ist fehlgeschlagen. Es wurde kein Wiedereintritt gebucht.');
        }

        if (!driver || String(driver.id) !== id || !api.isRankAllowed(driver)) {
            return fail(interaction, 'Mitgliedschaft, Konto oder Rang haben sich geändert. Bitte prüfe deinen SpedV-Status.');
        }

        let linkSaved = false;
        let reentry = null;
        try {
            // getPending prüft auch den Ablaufzeitpunkt. Nach den API-Aufrufen
            // darf kein inzwischen abgelaufener oder ersetzter Code verwendet werden.
            const current = verification.getPending(discordId);
            if (!current || current.code !== pending.code || String(current.spedvUserId) !== id ||
                norm(current.spedvName) !== norm(driver.userName)) {
                return fail(interaction, 'Der Code ist abgelaufen oder wurde ersetzt. Bitte starte **/ets link** erneut.');
            }

            identity = readIdentity(driver, discordId);
            if (identity.error) return fail(interaction, identity.error);

            departed = store?.isDepartedDriver(id) === true;
            if (departed && !confirmedMember(driver)) {
                return fail(interaction, 'Aktive HKC-Mitgliedschaft nicht bestätigt. Es wurde kein Wiedereintritt gebucht.');
            }

            // Kein await zwischen letzter Prüfung, Link und SQLite-Buchung.
            // Die JSON-Datei und SQLite sind trotzdem keine gemeinsame Transaktion.
            api.setLink(driver.userName, discordId, id);
            linkSaved = true;

            if (departed) {
                reentry = store.recordReentry({
                    spedvUserId: id,
                    actor: discordId,
                    now: now(),
                });
            }
        } catch (error) {
            logger.error('ETS: Verifizierung nicht abgeschlossen', error);
            return fail(interaction, linkSaved
                ? 'Dein Konto ist verknüpft, aber der Wiedereintritt wurde nicht abgeschlossen. Bitte nutze **/ets link** erneut. Die Rollen wurden durch diesen Aufruf nicht verändert.'
                : 'Die Verknüpfung konnte nicht sicher gespeichert werden. Bitte melde dich beim Team.');
        }

        try {
            verification.clearPending(discordId);
        } catch (error) {
            // Zuordnung und gegebenenfalls Wiedereintritt sind bereits gespeichert.
            logger.error('ETS: verwendeter Profilcode konnte nicht aufgeräumt werden', error);
        }

        return finish(interaction, driver, identity.linked, reentry);
    };
}

let liveHandler;

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ets')
        .setDescription('ETS2/ATS- und SpedV-Funktionen')
        .addSubcommand(defineDeparture)
        .addSubcommand(sub => sub
            .setName('link')
            .setDescription('Verknüpfe deinen Discord-Account mit SpedV')
            .addStringOption(option => option
                .setName('spedv-name')
                .setDescription('Dein exakter SpedV-Name')
                .setRequired(true))),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand(false);
        if (sub === 'austritt') return executeDeparture(interaction);
        if (sub === 'link') {
            liveHandler ??= createLinkHandler(productionDependencies());
            return liveHandler(interaction);
        }
        return interaction.reply({
            embeds: [createErrorEmbed('Dieser ETS-Befehl ist nicht bekannt.')],
            flags: MessageFlags.Ephemeral,
        });
    },

    createLinkHandler,
};
