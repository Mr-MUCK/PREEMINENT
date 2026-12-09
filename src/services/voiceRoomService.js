// voiceRoomService.js
//
// Everything the Join-to-Create rooms need beyond "create / delete":
//   - the "Voice Room Controls" panel (embed + two dropdowns)
//   - saved per-owner room profiles (name, limit, lock, hide, trusted, blocked)
//   - ownership transfer / claim (one code path, so overwrites + panel always stay in sync)
//   - startup reconcile for rooms left over from a restart
//
// Shared state lives in the existing Join-to-Create config (config.temporaryChannels[channelId]):
//   { ownerId, triggerChannelId, createdAt, panelMessageId?, ownerLeft?, customName? }
// Owner profiles live under the (previously unused) `guild:<id>:jointocreate:channels` key.
//
// IMPORTANT: every read-modify-write of the J2C config goes through Mutex key configLockKey(guildId).
// The Mutex is NOT re-entrant, so never call one locked helper from inside another.

import {
    ActionRowBuilder,
    EmbedBuilder,
    PermissionFlagsBits as Perm,
    StringSelectMenuBuilder,
} from 'discord.js';
import {
    getJoinToCreateConfig,
    saveJoinToCreateConfig,
    getTemporaryChannelInfo,
    unregisterTemporaryChannel,
    getJoinToCreateChannelsKey,
    formatChannelName,
    unwrapReplitData,
} from '../utils/database.js';
import { sanitizeInput } from '../utils/validation.js';
import { Mutex } from '../utils/mutex.js';
import { getColor } from '../config/bot.js';
import { logger } from '../utils/logger.js';

export const JTC_SETTINGS_ID = 'jtc_settings';
export const JTC_PERMS_ID = 'jtc_perms';

export const configLockKey = (guildId) => `jtc-config:${guildId}`;
const profileLockKey = (guildId) => `jtc-profiles:${guildId}`;

const MAX_LIST_SIZE = 40; // trusted + blocked each; Discord allows 100 overwrites per channel
const MAX_CHANNEL_NAME_LENGTH = 100;
const FALLBACK_CHANNEL_NAME = 'Voice Room';
const RENAME_LIMIT = 2; // Discord: 2 channel renames per 10 minutes
const RENAME_WINDOW_MS = 10 * 60 * 1000;
const renameHistory = new Map(); // channelId -> [timestamps]

export const OWNER_PERMS = Object.freeze({
    ViewChannel: true,
    Connect: true,
    Speak: true,
    PrioritySpeaker: true,
    MoveMembers: true,
});

export const DEFAULT_PROFILE = Object.freeze({
    name: null,
    limit: null,
    bitrate: null,
    locked: false,
    hidden: false,
    trusted: [],
    blocked: [],
});

/* ───────────────────────── small helpers ───────────────────────── */

export function sanitizeVoiceChannelName(inputName) {
    const safeName = sanitizeInput(String(inputName || ''), MAX_CHANNEL_NAME_LENGTH)
        .replace(/[\r\n\t]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return safeName || FALLBACK_CHANNEL_NAME;
}

/** Discord only allows 2 renames / 10 min per channel; hitting it makes discord.js queue for minutes. */
export function renameCooldownRemainingMs(channelId) {
    const now = Date.now();
    const recent = (renameHistory.get(channelId) || []).filter((t) => now - t < RENAME_WINDOW_MS);
    renameHistory.set(channelId, recent);
    if (recent.length < RENAME_LIMIT) return 0;
    return RENAME_WINDOW_MS - (now - recent[0]);
}

export function noteRename(channelId) {
    const list = renameHistory.get(channelId) || [];
    list.push(Date.now());
    renameHistory.set(channelId, list);
}

export function clearRenameHistory(channelId) {
    renameHistory.delete(channelId);
}

export function getRoomState(channel) {
    const overwrite = channel.permissionOverwrites.cache.get(channel.guild.roles.everyone.id);
    return {
        locked: Boolean(overwrite?.deny.has(Perm.Connect)),
        hidden: Boolean(overwrite?.deny.has(Perm.ViewChannel)),
    };
}

/** Edit an overwrite only if it is missing something, so we don't burn API calls. */
export async function ensureAccess(channel, memberId, perms, reason) {
    const existing = channel.permissionOverwrites.cache.get(memberId);
    const needed = Object.keys(perms).filter((name) => perms[name] === true && !existing?.allow.has(Perm[name]));
    if (needed.length === 0) return;
    await channel.permissionOverwrites.edit(memberId, perms, { reason });
}

/* ───────────────────────── saved profiles ───────────────────────── */

async function readProfileStore(client, guildId) {
    const raw = unwrapReplitData(await client.db.get(getJoinToCreateChannelsKey(guildId), {})) || {};
    if (!raw.profiles || typeof raw.profiles !== 'object') raw.profiles = {};
    return raw;
}

function normalizeProfile(profile) {
    const next = { ...DEFAULT_PROFILE, ...(profile || {}) };
    next.trusted = [...new Set(next.trusted || [])].slice(-MAX_LIST_SIZE);
    next.blocked = [...new Set(next.blocked || [])].slice(-MAX_LIST_SIZE);
    // an id can't be both trusted and blocked
    next.trusted = next.trusted.filter((id) => !next.blocked.includes(id));
    return next;
}

export async function getRoomProfile(client, guildId, ownerId) {
    try {
        const store = await readProfileStore(client, guildId);
        return normalizeProfile(store.profiles[ownerId]);
    } catch (error) {
        logger.warn(`Could not read room profile for ${ownerId} in ${guildId}: ${error.message}`);
        return normalizeProfile(null);
    }
}

/** mutator receives a profile copy and mutates it in place. Never throws (profiles are non-critical). */
export async function updateRoomProfile(client, guildId, ownerId, mutator) {
    try {
        return await Mutex.runExclusive(profileLockKey(guildId), async () => {
            const store = await readProfileStore(client, guildId);
            const profile = normalizeProfile(store.profiles[ownerId]);
            mutator(profile);
            store.profiles[ownerId] = normalizeProfile(profile);
            await client.db.set(getJoinToCreateChannelsKey(guildId), store);
            return store.profiles[ownerId];
        });
    } catch (error) {
        logger.warn(`Could not save room profile for ${ownerId} in ${guildId}: ${error.message}`);
        return null;
    }
}

export async function resetRoomProfile(client, guildId, ownerId) {
    try {
        await Mutex.runExclusive(profileLockKey(guildId), async () => {
            const store = await readProfileStore(client, guildId);
            delete store.profiles[ownerId];
            await client.db.set(getJoinToCreateChannelsKey(guildId), store);
        });
        return true;
    } catch (error) {
        logger.warn(`Could not reset room profile for ${ownerId} in ${guildId}: ${error.message}`);
        return false;
    }
}

/* ───────────────────────── room info (in J2C config) ───────────────────────── */

export async function updateRoomInfo(client, guildId, channelId, patch) {
    return Mutex.runExclusive(configLockKey(guildId), async () => {
        const config = await getJoinToCreateConfig(client, guildId);
        const info = config.temporaryChannels?.[channelId];
        if (!info) return null;
        config.temporaryChannels[channelId] = { ...info, ...patch };
        await saveJoinToCreateConfig(client, guildId, config);
        return config.temporaryChannels[channelId];
    });
}

/* ───────────────────────── panel ───────────────────────── */

export function buildPanelPayload(channel, info) {
    const { locked, hidden } = getRoomState(channel);
    const ownerPresent = channel.members.has(info.ownerId);

    const status = [
        `Owner: <@${info.ownerId}>${ownerPresent ? '' : ' *(away)*'}`,
        locked ? 'Closed' : 'Open',
        locked ? 'Locked' : 'Unlocked',
        hidden ? 'Hidden' : 'Visible',
    ].join(' | ');

    const embed = new EmbedBuilder()
        .setTitle('Voice Room Controls')
        .setDescription(ownerPresent ? status : `${status}\nThe owner left - anyone inside can use **Claim** to take over.`)
        .setColor(getColor('primary'));

    const settings = new StringSelectMenuBuilder()
        .setCustomId(JTC_SETTINGS_ID)
        .setPlaceholder('Change room settings')
        .addOptions(
            { label: 'Name', value: 'name', description: 'Rename your room', emoji: '✏️' },
            { label: 'Limit', value: 'limit', description: 'Set the user limit (0 = unlimited)', emoji: '👥' },
            { label: 'Bitrate', value: 'bitrate', description: 'Set the audio quality in kbps', emoji: '🎚️' },
        );

    const perms = new StringSelectMenuBuilder()
        .setCustomId(JTC_PERMS_ID)
        .setPlaceholder('Change room permissions')
        .addOptions(
            { label: 'Lock', value: 'lock', description: 'Stop new members from joining', emoji: '🔒' },
            { label: 'Hide', value: 'hide', description: 'Hide room from channel list', emoji: '🙈' },
            { label: 'Permit', value: 'permit', description: 'Allow and trust a member', emoji: '✅' },
            { label: 'Untrust', value: 'untrust', description: 'Remove a trusted member', emoji: '➖' },
            { label: 'Block', value: 'block', description: 'Kick and block a member', emoji: '🚫' },
            { label: 'Unblock', value: 'unblock', description: 'Allow a blocked member again', emoji: '🛡️' },
            { label: 'Kick', value: 'kick', description: 'Remove a member from this room', emoji: '🦵' },
            { label: 'Transfer', value: 'transfer', description: 'Give room ownership to someone inside', emoji: '🔁' },
            { label: 'Claim', value: 'claim', description: 'Take ownership if the owner left', emoji: '👑' },
            { label: 'Reset Profile', value: 'reset', description: 'Clear your saved room settings', emoji: '🔄' },
        );

    return {
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(settings), new ActionRowBuilder().addComponents(perms)],
    };
}

export async function refreshPanel(client, channel, knownInfo = null) {
    try {
        const info = knownInfo || (await getTemporaryChannelInfo(client, channel.guild.id, channel.id));
        if (!info?.panelMessageId) return false;
        const message = await channel.messages.fetch(info.panelMessageId).catch(() => null);
        if (!message) return false;
        await message.edit(buildPanelPayload(channel, info));
        return true;
    } catch (error) {
        logger.debug(`Could not refresh panel in ${channel.id}: ${error.message}`);
        return false;
    }
}

/** Posts the panel once. If one already exists and is still there, it is reused. */
export async function postControlPanel(client, channel) {
    try {
        const info = await getTemporaryChannelInfo(client, channel.guild.id, channel.id);
        if (!info) return null;

        if (info.panelMessageId) {
            const existing = await channel.messages.fetch(info.panelMessageId).catch(() => null);
            if (existing) return existing;
        }

        const message = await channel.send(buildPanelPayload(channel, info));
        await updateRoomInfo(client, channel.guild.id, channel.id, { panelMessageId: message.id });
        return message;
    } catch (error) {
        // A missing panel must never break room creation.
        logger.warn(`Could not post voice room panel in ${channel.id} (needs Send Messages + Embed Links): ${error.message}`);
        return null;
    }
}

/* ───────────────────────── creation helpers ───────────────────────── */

async function existingMemberIds(guild, ids) {
    const found = [];
    for (const id of ids) {
        if (guild.members.cache.has(id) || (await guild.members.fetch(id).catch(() => null))) found.push(id);
    }
    return found;
}

/** Overwrites for a brand-new room, with the owner's saved profile applied. */
export async function buildInitialOverwrites(guild, ownerId, profile) {
    const me = guild.members.me;
    const botAllow = [
        Perm.ViewChannel, Perm.Connect, Perm.SendMessages, Perm.EmbedLinks,
        Perm.ManageChannels, Perm.ManageRoles, Perm.MoveMembers,
    ].filter((flag) => me?.permissions.has(flag));

    const overwrites = [
        {
            id: guild.id,
            allow: profile.locked ? [Perm.Speak] : [Perm.Connect, Perm.Speak],
            deny: [...(profile.locked ? [Perm.Connect] : []), ...(profile.hidden ? [Perm.ViewChannel] : [])],
        },
        {
            id: ownerId,
            allow: [Perm.ViewChannel, Perm.Connect, Perm.Speak, Perm.PrioritySpeaker, Perm.MoveMembers],
        },
    ];

    // Without this a hidden room would be invisible to the bot too, and the panel could not be edited.
    if (me && botAllow.length) overwrites.push({ id: me.id, allow: botAllow });

    const skip = new Set([ownerId, me?.id]);
    const trusted = await existingMemberIds(guild, profile.trusted.filter((id) => !skip.has(id)));
    const blocked = await existingMemberIds(guild, profile.blocked.filter((id) => !skip.has(id)));
    for (const id of trusted) overwrites.push({ id, allow: [Perm.ViewChannel, Perm.Connect] });
    for (const id of blocked) overwrites.push({ id, deny: [Perm.ViewChannel, Perm.Connect] });

    return overwrites;
}

/* ───────────────────────── ownership ───────────────────────── */

async function renameForNewOwner(client, channel, info, newOwnerId) {
    try {
        if (info.customName) return; // never overwrite a name the owner picked
        const config = await getJoinToCreateConfig(client, channel.guild.id);
        const options = config.channelOptions?.[info.triggerChannelId] || {};
        const template = options.nameTemplate || config.channelNameTemplate;
        if (!template || !/\{(username|user_tag|display_name|displayName)\}/.test(template)) return;

        const newOwner = await channel.guild.members.fetch(newOwnerId).catch(() => null);
        if (!newOwner) return;

        const name = sanitizeVoiceChannelName(formatChannelName(template, {
            username: newOwner.user.username,
            userTag: newOwner.user.tag,
            displayName: newOwner.displayName,
            guildName: channel.guild.name,
            channelName: channel.guild.channels.cache.get(info.triggerChannelId)?.name || 'Voice Channel',
        }));

        if (name === channel.name) return;
        if (renameCooldownRemainingMs(channel.id) > 0) return; // skip silently instead of hanging on Discord's rate limit
        noteRename(channel.id);
        await channel.setName(name, 'Room ownership changed');
    } catch (error) {
        logger.debug(`Rename after ownership change failed in ${channel.id}: ${error.message}`);
    }
}

/**
 * The only place ownership changes. Updates stored info, moves the owner permissions,
 * renames the room if it still has its default name, and refreshes the panel.
 */
export async function transferOwnership(client, channel, newOwnerId, { reason = 'Room ownership changed' } = {}) {
    const guildId = channel.guild.id;
    const info = await getTemporaryChannelInfo(client, guildId, channel.id);
    if (!info) return null;
    if (info.ownerId === newOwnerId) return info;

    const oldOwnerId = info.ownerId;
    const updated = await updateRoomInfo(client, guildId, channel.id, {
        ownerId: newOwnerId,
        ownerLeft: false,
        previousOwnerId: oldOwnerId,
    });
    if (!updated) return null;

    try {
        await channel.permissionOverwrites.edit(newOwnerId, OWNER_PERMS, { reason });
    } catch (error) {
        logger.warn(`Could not grant owner permissions to ${newOwnerId} in ${channel.id}: ${error.message}`);
    }

    // The previous owner becomes a normal trusted member instead of keeping move/priority rights.
    try {
        await channel.permissionOverwrites.edit(
            oldOwnerId,
            { PrioritySpeaker: null, MoveMembers: null, Speak: null, ViewChannel: true, Connect: true },
            { reason },
        );
    } catch (error) {
        logger.debug(`Could not downgrade previous owner ${oldOwnerId} in ${channel.id}: ${error.message}`);
    }

    await renameForNewOwner(client, channel, updated, newOwnerId);
    await refreshPanel(client, channel, updated);

    logger.info(`Voice room ${channel.id} ownership: ${oldOwnerId} -> ${newOwnerId}`);
    return updated;
}

export async function markOwnerLeft(client, channel) {
    const updated = await updateRoomInfo(client, channel.guild.id, channel.id, { ownerLeft: true });
    if (updated) await refreshPanel(client, channel, updated);
}

export async function markOwnerReturned(client, channel) {
    const updated = await updateRoomInfo(client, channel.guild.id, channel.id, { ownerLeft: false });
    if (updated) await refreshPanel(client, channel, updated);
}

/* ───────────────────────── startup reconcile ───────────────────────── */

/**
 * After a restart: forget rooms whose channel is gone, delete empty ones, and
 * make sure every live room has its control panel. Mirrors the other reconcile* helpers.
 */
export async function reconcileTemporaryChannels(client) {
    const summary = { scannedGuilds: 0, scannedRooms: 0, removedMissing: 0, deletedEmpty: 0, panelsRestored: 0, errors: 0 };

    for (const guild of client.guilds.cache.values()) {
        summary.scannedGuilds += 1;
        try {
            const config = await getJoinToCreateConfig(client, guild.id);
            const rooms = Object.entries(config.temporaryChannels || {});
            if (rooms.length === 0) continue;

            for (const [channelId, info] of rooms) {
                summary.scannedRooms += 1;
                try {
                    const channel = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));

                    if (!channel) {
                        await unregisterTemporaryChannel(client, guild.id, channelId);
                        summary.removedMissing += 1;
                        continue;
                    }

                    if (channel.members.size === 0) {
                        await unregisterTemporaryChannel(client, guild.id, channelId);
                        await channel.delete('Temporary voice channel - empty after restart').catch(() => {});
                        summary.deletedEmpty += 1;
                        continue;
                    }

                    const hadPanel = info.panelMessageId
                        ? await channel.messages.fetch(info.panelMessageId).catch(() => null)
                        : null;
                    if (!hadPanel && (await postControlPanel(client, channel))) summary.panelsRestored += 1;

                    const ownerHere = channel.members.has(info.ownerId);
                    if (Boolean(info.ownerLeft) === ownerHere) {
                        // flag disagrees with reality (owner left/returned while the bot was offline)
                        if (ownerHere) await markOwnerReturned(client, channel);
                        else await markOwnerLeft(client, channel);
                    }
                } catch (roomError) {
                    summary.errors += 1;
                    logger.warn(`Voice room reconcile failed for ${channelId} in ${guild.id}: ${roomError.message}`);
                }
            }
        } catch (error) {
            summary.errors += 1;
            logger.warn(`Voice room reconcile failed for guild ${guild.id}: ${error.message}`);
        }
    }

    return summary;
}
