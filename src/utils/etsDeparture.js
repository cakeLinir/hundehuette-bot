'use strict';

class Stop extends Error {}
const stop = text => { throw new Stop(text); };
const norm = s => String(s ?? '').trim().toLowerCase();

function checkRoster(users, link, company) {
    if (!company || !Array.isArray(users) || !users.length ||
        users.some(u => !/^\d+$/.test(String(u?.id)) || !norm(u?.userName)) ||
        !users.some(u => String(u.spedition?.id) === company && u.inSped !== false)) {
        stop('SpedV liefert keine verwertbare aktuelle HKC-Fahrerliste.');
    }
    for (const u of users) {
        if (String(u.id) !== link.spedvUserId && norm(u.userName) !== norm(link.spedvName)) continue;
        if (u.inSped !== false && (!u.spedition?.id || String(u.spedition.id) === company)) {
            stop('Der Fahrer ist noch aktiv oder die Mitgliedschaft ist unklar.');
        }
    }
}

function defineDeparture(sub) {
    return sub.setName('austritt').setDescription('Austritt prüfen und bestätigen (nur GF und Stellvertretung)')
        .addStringOption(o => o.setName('fahrer').setDescription('Exakter verknüpfter SpedV-Name').setRequired(true));
}

function dependencies() {
    const { MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
    const api = require('./spedvApi');
    const { EXCEPTION_KEYS, roleIds } = require('../billing/permissions');
    const { getBillingContext } = require('../billing/context');
    const { isModuleEnabled } = require('./moduleManager');
    const { allRankRoleIds } = require('./rankRoles');
    const logger = require('./logger');
    return { MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, api, EXCEPTION_KEYS, roleIds, getBillingContext, isModuleEnabled, allRankRoleIds, logger };
}

async function executeDeparture(i, deps = dependencies()) {
    const { MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, api, EXCEPTION_KEYS, roleIds, getBillingContext, isModuleEnabled, allRankRoleIds, logger } = deps;
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const reply = (content, components = []) => i.editReply({ content, components, allowedMentions: { parse: [] } });
    const name = i.options.getString('fahrer', true).trim();
    let progress = '';
    async function authorize() {
        if (!i.guild || i.guild.id !== process.env.GUILD_ID || !isModuleEnabled(i.guild.id, 'ets')) stop('Auf diesem Server nicht verfügbar.');
        const actor = await i.guild.members.fetch({ user: i.user.id, force: true });
        if (!roleIds(i.guild.id, EXCEPTION_KEYS).some(id => actor.roles.cache.has(id))) stop('Nur GF und Stellvertretung dürfen einen Austritt bestätigen.');
    }
    function identity() {
        const l = api.getLinkRecord(name);
        if (!l?.verified || !l.spedvUserId || api.getLinkRecordBySpedvUserId(l.spedvUserId)?.discordId !== l.discordId) stop('Keine eindeutige, verifizierte SpedV-ID. Keine Zuordnung allein anhand des Namens.');
        if (api.getSpedvLinksByDiscordId(l.discordId).length !== 1) stop('Mehrere SpedV-Konten an dieser Discord-ID: Rollenentzug muss separat geklärt werden.');
        return l;
    }
    async function inspect() {
        await authorize();
        const ctx = getBillingContext();
        if (!ctx.enabled || !ctx.store?.previewDeparture || !ctx.store?.recordDeparture || !process.env.ETS_ROLE_ID) stop('Abrechnung, Austrittsspeicher oder ETS-Rolle nicht eingerichtet.');
        const link = identity();
        checkRoster(await api.fetchUsers({ fresh: true }), link, ctx.speditionId);
        const member = await i.guild.members.fetch({ user: link.discordId, force: true }).catch(e => {
            if (Number(e.code) === 10007) return null;
            throw e;
        });
        const roles = [...new Set([process.env.ETS_ROLE_ID, ...allRankRoleIds(i.guild.id)])].filter(id => member?.roles.cache.has(id)).sort();
        const p = ctx.store.previewDeparture(link.spedvUserId);
        return { ctx, member, link, roles, p, key: JSON.stringify([link, !!member, roles, p]) };
    }
    try {
        const first = await inspect();
        const { p, link } = first;
        const yes = `ets-exit-y-${i.id}`, no = `ets-exit-n-${i.id}`;
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(yes).setStyle(ButtonStyle.Danger).setLabel('Austritt bestätigen'), new ButtonBuilder().setCustomId(no).setStyle(ButtonStyle.Secondary).setLabel('Abbrechen'));
        const numbers = p.openInvoices.map(v => `${v.number} (${v.status}, ${v.totalEur} €)`).join('\n');
        const msg = await reply([`**Austritt: ${link.spedvName}** · SpedV ${link.spedvUserId} · Discord ${link.discordId}`, `Storno: ${p.openInvoices.length} offene Rechnungen.`, numbers.slice(0, 850) + (numbers.length > 850 ? '…' : ''), `Erlass: Strafen aus diesen Rechnungen und ${p.uninvoicedFines.length} weitere offene Strafen.`, `Prüffälle schließen: ${p.openReviews.length}. Bezahlte Rechnungen unverändert: ${p.paid.count}.`, `Zu entziehende ETS-/Rangrollen: ${first.roles.length}. Verknüpfung anschließend aufheben. Keine DM.`, 'Bitte den tatsächlichen Austritt bestätigen.'].filter(Boolean).join('\n'), [row]);
        let btn;
        try { btn = await msg.awaitMessageComponent({ time: 60000, filter: b => b.user.id === i.user.id && [yes,no].includes(b.customId) }); }
        catch { return reply('Bestätigung abgelaufen. Nichts geändert.'); }
        await btn.deferUpdate();
        if (btn.customId !== yes) return reply('Abgebrochen. Nichts geändert.');
        const fresh = await inspect();
        if (fresh.key !== first.key) stop('Stand geändert. Bitte eine neue Vorschau öffnen.');
        const channel = await i.guild.channels.fetch(fresh.ctx.config.reportChannelId);
        if (!channel?.isTextBased() || typeof channel.send !== 'function') stop('Buchhaltungs-Channel nicht erreichbar.');
        await authorize();
        const same = () => JSON.stringify(identity()) === JSON.stringify(link);
        if (!same() || JSON.stringify(fresh.ctx.store.previewDeparture(link.spedvUserId)) !== JSON.stringify(p)) stop('Zuordnung oder Abrechnung geändert. Bitte erneut prüfen.');
        const result = fresh.ctx.store.recordDeparture({ spedvUserId: link.spedvUserId, actor: i.user.id });
        progress = 'Abrechnung protokolliert. Link noch nicht entfernt; Rollenstand prüfen.';
        // Einzelne Rollen entziehen; keine komplette, möglicherweise veraltete Rollenliste zurückschreiben.
        for (const id of fresh.roles) await fresh.member.roles.remove(id, 'HKC: bestätigter Austritt');
        if (!same()) stop('Verknüpfung hat sich geändert. Keine neue Zuordnung entfernt.');
        if (!api.removeLink({ spedvUserId: link.spedvUserId })) stop('Link konnte nicht entfernt werden.');
        progress = 'Austritt durchgeführt; Buchhaltungsmeldung prüfen.';
        const text = `Austritt ${link.spedvName} (SpedV ${link.spedvUserId}, Discord ${link.discordId}), bestätigt von <@${i.user.id}>. Storniert: ${result.voided.length}, erlassen: ${result.waived.length}, Prüffälle geschlossen: ${result.dismissed.length}. Link entfernt. Bezahlte Rechnungen unverändert.`;
        await channel.send({ content: text, allowedMentions: { parse: [] } });
        return reply(text);
    } catch (e) {
        logger.warn(`ETS-Austritt: ${progress} ${e.message}`);
        return reply([progress, e instanceof Stop ? e.message : 'Prüfung oder Verarbeitung fehlgeschlagen. Bitte Bot-Protokoll prüfen.'].filter(Boolean).join('\n'));
    }
}
module.exports = { checkRoster, defineDeparture, executeDeparture };
