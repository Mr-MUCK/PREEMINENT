// voiceRoomPanel.js
//
// Handlers for the two dropdowns on the "Voice Room Controls" panel.
// The panel lives in the voice channel's own text chat, so `interaction.channel` IS the room.
// That keeps the custom IDs static (no args) and lets the panel keep working after a restart.
//
// Routing notes (see events/interactionCreate.js):
//   - string selects are routed here by customId prefix ('jtc_settings' / 'jtc_perms')
//   - modals use `jtc_`-prefixed IDs, which the global router deliberately skips (we await them inline)
//   - the member picker is a UserSelect, which the global router never touches (we await it inline)

import {
    ActionRowBuilder,
    ComponentType,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder,
} from 'discord.js';
import { getTemporaryChannelInfo } from '../../../utils/database.js';
import { logger } from '../../../utils/logger.js';
import {
    JTC_SETTINGS_ID,
    JTC_PERMS_ID,
    OWNER_PERMS,
    buildPanelPayload,
    ensureAccess,
    getRoomState,
    noteRename,
    renameCooldownRemainingMs,
    resetRoomProfile,
    sanitizeVoiceChannelName,
    transferOwnership,
    updateRoomInfo,
    updateRoomProfile,
} from '../../../services/voiceRoomService.js';

const EPHEMERAL = MessageFlags.Ephemeral;

/* ───────────────────────── helpers ───────────────────────── */

/** Reply once, whatever state the interaction is in. */
async function say(interaction, content) {
    const payload = { content, components: [], flags: EPHEMERAL };
    try {
        if (interaction.deferred) return await interaction.editReply({ content, components: [] });
        if (interaction.replied) return await interaction.followUp(payload);
        return await interaction.reply(payload);
    } catch (error) {
        logger.debug(`Voice panel reply failed: ${error.message}`);
        return null;
    }
}

/** Re-render the panel so the dropdown selection resets and the embed shows current state. */
async function resetPanel(interaction, client, channel) {
    try {
        const info = await getTemporaryChannelInfo(client, interaction.guildId, channel.id);
        if (!info) return;
        await interaction.message.edit(buildPanelPayload(channel, info));
    } catch (error) {
        logger.debug(`Could not reset voice panel in ${channel?.id}: ${error.message}`);
    }
}

function getRoomChannel(interaction) {
    const channel = interaction.channel || interaction.guild?.channels.cache.get(interaction.channelId);
    return channel?.isVoiceBased?.() ? channel : null;
}

/** Returns { channel, info } or replies with a reason and returns null. */
async function resolveRoom(interaction, client, { ownerOnly }) {
    const channel = getRoomChannel(interaction);
    if (!interaction.guild || !channel) {
        await say(interaction, 'This panel only works inside a temporary voice room.');
        return null;
    }

    const info = await getTemporaryChannelInfo(client, interaction.guildId, channel.id);
    if (!info) {
        await say(interaction, 'This voice room is no longer managed by the bot.');
        return null;
    }

    if (ownerOnly && info.ownerId !== interaction.user.id) {
        await say(interaction, info.ownerLeft
            ? 'Only the room owner can do that. The owner left, so you can use **Claim** if you are inside the room.'
            : `Only the room owner (<@${info.ownerId}>) can do that.`);
        return null;
    }

    return { channel, info };
}

async function askModal(interaction, { key, title, label, placeholder, value, maxLength }) {
    const modalId = `jtc_panel_${key}_${interaction.id}`;
    const input = new TextInputBuilder()
        .setCustomId('value')
        .setLabel(label)
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(maxLength);
    if (placeholder) input.setPlaceholder(placeholder);
    if (value) input.setValue(String(value).slice(0, maxLength));

    await interaction.showModal(
        new ModalBuilder().setCustomId(modalId).setTitle(title).addComponents(new ActionRowBuilder().addComponents(input)),
    );

    try {
        return await interaction.awaitModalSubmit({
            time: 120_000,
            filter: (i) => i.customId === modalId && i.user.id === interaction.user.id,
        });
    } catch {
        return null; // user closed the form
    }
}

async function pickMember(interaction, action, prompt) {
    const row = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
            .setCustomId(`jtc_pick_${action}_${interaction.id}`)
            .setPlaceholder('Select a member')
            .setMinValues(1)
            .setMaxValues(1),
    );

    await interaction.reply({ content: prompt, components: [row], flags: EPHEMERAL });
    const message = await interaction.fetchReply();

    try {
        return await message.awaitMessageComponent({
            componentType: ComponentType.UserSelect,
            time: 60_000,
            filter: (i) => i.user.id === interaction.user.id,
        });
    } catch {
        await interaction.editReply({ content: 'Timed out - nothing was changed.', components: [] }).catch(() => {});
        return null;
    }
}

/* ───────────────────────── settings dropdown ───────────────────────── */

async function handleSettings(interaction, client) {
    const room = await resolveRoom(interaction, client, { ownerOnly: true });
    if (!room) return resetPanel(interaction, client, getRoomChannel(interaction));

    const { channel, info } = room;
    const action = interaction.values[0];

    try {
        if (action === 'name') {
            const submitted = await askModal(interaction, {
                key: 'name', title: 'Rename room', label: 'Room name', value: channel.name, maxLength: 100,
            });
            await resetPanel(interaction, client, channel);
            if (!submitted) return;

            await submitted.deferReply({ flags: EPHEMERAL });
            const name = sanitizeVoiceChannelName(submitted.fields.getTextInputValue('value'));

            const wait = renameCooldownRemainingMs(channel.id);
            if (wait > 0) {
                return void (await submitted.editReply(`Discord only allows 2 renames per 10 minutes. Try again in ${Math.ceil(wait / 60000)} minute(s).`));
            }

            noteRename(channel.id);
            await channel.setName(name, `Renamed by ${interaction.user.tag}`);
            await updateRoomInfo(client, interaction.guildId, channel.id, { customName: true });
            await updateRoomProfile(client, interaction.guildId, info.ownerId, (p) => { p.name = name; });
            return void (await submitted.editReply(`Room renamed to **${name}**.`));
        }

        if (action === 'limit') {
            const submitted = await askModal(interaction, {
                key: 'limit', title: 'User limit', label: 'Limit (0 = unlimited, max 99)', value: channel.userLimit, maxLength: 2,
            });
            await resetPanel(interaction, client, channel);
            if (!submitted) return;

            await submitted.deferReply({ flags: EPHEMERAL });
            const raw = submitted.fields.getTextInputValue('value').trim();
            if (!/^\d{1,2}$/.test(raw)) {
                return void (await submitted.editReply('Enter a whole number between 0 and 99.'));
            }
            const limit = Number(raw);
            await channel.setUserLimit(limit, `Changed by ${interaction.user.tag}`);
            await updateRoomProfile(client, interaction.guildId, info.ownerId, (p) => { p.limit = limit; });
            return void (await submitted.editReply(limit === 0 ? 'User limit removed.' : `User limit set to **${limit}**.`));
        }

        if (action === 'bitrate') {
            const maxKbps = Math.floor((interaction.guild.maximumBitrate || 96000) / 1000);
            const submitted = await askModal(interaction, {
                key: 'bitrate', title: 'Bitrate', label: `Bitrate in kbps (8 - ${maxKbps})`, value: Math.round(channel.bitrate / 1000), maxLength: 3,
            });
            await resetPanel(interaction, client, channel);
            if (!submitted) return;

            await submitted.deferReply({ flags: EPHEMERAL });
            const raw = submitted.fields.getTextInputValue('value').trim();
            const kbps = Number(raw);
            if (!/^\d{1,3}$/.test(raw) || kbps < 8 || kbps > maxKbps) {
                return void (await submitted.editReply(`Enter a number between 8 and ${maxKbps} (your server's boost level caps it).`));
            }
            await channel.setBitrate(kbps * 1000, `Changed by ${interaction.user.tag}`);
            await updateRoomProfile(client, interaction.guildId, info.ownerId, (p) => { p.bitrate = kbps * 1000; });
            return void (await submitted.editReply(`Bitrate set to **${kbps} kbps**.`));
        }
    } catch (error) {
        logger.error(`Voice panel settings action "${action}" failed in ${channel.id}:`, error);
        await say(interaction, 'Something went wrong changing that setting. Please try again.');
    }
}

/* ───────────────────────── permissions dropdown ───────────────────────── */

const MEMBER_ACTIONS = {
    permit: 'Select the member to **permit** (allow + trust):',
    untrust: 'Select the member to **untrust**:',
    block: 'Select the member to **block** (kick + stop them rejoining):',
    unblock: 'Select the member to **unblock**:',
    kick: 'Select the member to **kick** from this room:',
    transfer: 'Select the member inside the room to give **ownership** to:',
};

/** Runs one member action. Returns the message to show. */
async function applyMemberAction(action, { client, interaction, channel, info, user }) {
    const guildId = interaction.guildId;
    const targetId = user.id;
    const reason = `${action} by ${interaction.user.tag}`;
    const inRoom = channel.members.get(targetId);
    const overwrite = channel.permissionOverwrites.cache.get(targetId);

    if (user.bot) return 'Bots can\'t be targeted.';
    if (targetId === info.ownerId) return 'You can\'t do that to the room owner.';

    switch (action) {
        case 'permit':
            await channel.permissionOverwrites.edit(targetId, { ViewChannel: true, Connect: true }, { reason });
            await updateRoomProfile(client, guildId, info.ownerId, (p) => {
                p.trusted.push(targetId);
                p.blocked = p.blocked.filter((id) => id !== targetId);
            });
            return `<@${targetId}> is now trusted and can always join.`;

        case 'untrust':
            if (!overwrite?.allow.has('Connect')) return `<@${targetId}> isn't trusted in this room.`;
            await channel.permissionOverwrites.delete(targetId, reason);
            await updateRoomProfile(client, guildId, info.ownerId, (p) => {
                p.trusted = p.trusted.filter((id) => id !== targetId);
            });
            return `<@${targetId}> is no longer trusted.`;

        case 'block':
            await channel.permissionOverwrites.edit(targetId, { ViewChannel: false, Connect: false }, { reason });
            if (inRoom) await inRoom.voice.setChannel(null, reason).catch(() => {});
            await updateRoomProfile(client, guildId, info.ownerId, (p) => {
                p.blocked.push(targetId);
                p.trusted = p.trusted.filter((id) => id !== targetId);
            });
            return `<@${targetId}> was blocked from this room.`;

        case 'unblock':
            if (!overwrite?.deny.has('Connect')) return `<@${targetId}> isn't blocked in this room.`;
            await channel.permissionOverwrites.delete(targetId, reason);
            await updateRoomProfile(client, guildId, info.ownerId, (p) => {
                p.blocked = p.blocked.filter((id) => id !== targetId);
            });
            return `<@${targetId}> can join again.`;

        case 'kick':
            if (!inRoom) return `<@${targetId}> isn't in this room.`;
            await inRoom.voice.setChannel(null, reason);
            return `<@${targetId}> was removed from the room.`;

        case 'transfer':
            if (!inRoom) return 'They need to be inside the room to receive ownership.';
            await transferOwnership(client, channel, targetId, { reason });
            return `Ownership transferred to <@${targetId}>.`;

        default:
            return 'Unknown action.';
    }
}

async function handlePerms(interaction, client) {
    const action = interaction.values[0];
    const publicActions = action === 'claim' || action === 'reset';

    const room = await resolveRoom(interaction, client, { ownerOnly: !publicActions });
    if (!room) return resetPanel(interaction, client, getRoomChannel(interaction));

    const { channel, info } = room;
    const guild = interaction.guild;

    try {
        /* lock / hide */
        if (action === 'lock' || action === 'hide') {
            await interaction.deferReply({ flags: EPHEMERAL });
            const state = getRoomState(channel);
            const reason = `${action} toggled by ${interaction.user.tag}`;

            // Make sure the people who must keep access still have it once @everyone is restricted.
            await ensureAccess(channel, info.ownerId, OWNER_PERMS, reason).catch(() => {});
            await ensureAccess(channel, guild.members.me.id, { ViewChannel: true, Connect: true }, reason).catch(() => {});

            if (action === 'lock') {
                const lock = !state.locked;
                await channel.permissionOverwrites.edit(guild.roles.everyone, { Connect: lock ? false : true }, { reason });
                await updateRoomProfile(client, guild.id, info.ownerId, (p) => { p.locked = lock; });
                await interaction.editReply(lock ? '🔒 Room locked. New members can\'t join (trusted members still can).' : '🔓 Room unlocked.');
            } else {
                const hide = !state.hidden;
                await channel.permissionOverwrites.edit(guild.roles.everyone, { ViewChannel: hide ? false : null }, { reason });
                await updateRoomProfile(client, guild.id, info.ownerId, (p) => { p.hidden = hide; });
                await interaction.editReply(hide ? '🙈 Room hidden from the channel list.' : '👀 Room is visible again.');
            }
            return;
        }

        /* claim */
        if (action === 'claim') {
            if (info.ownerId === interaction.user.id) return void (await say(interaction, 'You already own this room.'));
            if (!channel.members.has(interaction.user.id)) return void (await say(interaction, 'Join the room first, then claim it.'));
            if (channel.members.has(info.ownerId)) return void (await say(interaction, `The owner (<@${info.ownerId}>) is still in the room.`));

            await interaction.deferReply({ flags: EPHEMERAL });
            await transferOwnership(client, channel, interaction.user.id, { reason: `Claimed by ${interaction.user.tag}` });
            await interaction.editReply('👑 You now own this room.');
            return;
        }

        /* reset profile (the clicker's own saved settings) */
        if (action === 'reset') {
            await interaction.deferReply({ flags: EPHEMERAL });
            const ok = await resetRoomProfile(client, guild.id, interaction.user.id);
            await interaction.editReply(ok
                ? 'Your saved room settings were cleared. This room keeps its current settings until it closes.'
                : 'Could not clear your saved settings right now. Please try again.');
            return;
        }

        /* everything else needs a member picked first */
        if (!MEMBER_ACTIONS[action]) return void (await say(interaction, 'Unknown action.'));

        const picked = await pickMember(interaction, action, MEMBER_ACTIONS[action]);
        if (!picked) return;

        await picked.deferUpdate();
        const user = picked.users.first();
        const message = user
            ? await applyMemberAction(action, { client, interaction, channel, info, user })
            : 'I couldn\'t find that user.';
        await interaction.editReply({ content: message, components: [] });
    } catch (error) {
        logger.error(`Voice panel action "${action}" failed in ${channel.id}:`, error);
        const hint = error?.code === 50013 ? ' I\'m missing permissions in this room (needs Manage Channels + Manage Permissions).' : '';
        await say(interaction, `Something went wrong.${hint}`);
    } finally {
        await resetPanel(interaction, client, channel);
    }
}

/* ───────────────────────── exports (loader accepts an array) ───────────────────────── */

export default [
    { name: JTC_SETTINGS_ID, execute: handleSettings },
    { name: JTC_PERMS_ID, execute: handlePerms },
];
