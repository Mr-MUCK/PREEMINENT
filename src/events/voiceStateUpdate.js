import { ChannelType, PermissionFlagsBits } from 'discord.js';
import {
    getJoinToCreateConfig, 
    registerTemporaryChannel, 
    unregisterTemporaryChannel,
    getTemporaryChannelInfo,
    formatChannelName
} from '../utils/database.js';
import { logger } from '../utils/logger.js';
import { handleMusicVoiceState } from '../services/music/musicVoiceState.js';
import {
    sanitizeVoiceChannelName,
    getRoomProfile,
    buildInitialOverwrites,
    postControlPanel,
    transferOwnership,
    markOwnerLeft,
    markOwnerReturned,
    updateRoomInfo,
    clearRenameHistory
} from '../services/voiceRoomService.js';

const channelCreationCooldown = new Map();
const VOICE_CREATE_COOLDOWN_MS = 2000;
const DEFAULT_VOICE_BITRATE = 64000;
const MAX_VOICE_BITRATE = 384000;
const MIN_VOICE_BITRATE = 8000;
const MAX_TRACKED_COOLDOWNS = 10000;

// When the owner leaves a room that still has people in it:
//   false -> the room becomes "ownerless" and anyone inside can press Claim on the panel (recommended)
//   true  -> ownership automatically goes to the first person still inside (old behaviour)
const AUTO_TRANSFER_ON_OWNER_LEAVE = false;

export default {
    name: 'voiceStateUpdate',
    async execute(oldState, newState, client) {
        if (newState.member.user.bot) return;

        // Runs before any Join-to-Create early return, so music cleanup still works when J2C is not configured.
        if (client.config?.features?.music) {
            handleMusicVoiceState(client, oldState, newState).catch((error) => {
                logger.error('Music voice state handler error:', error);
            });
        }

        const guildId = newState.guild.id;
        const userId = newState.member.id;
        const cooldownKey = `${guildId}-${userId}`;
        cleanupCooldownEntries();

        try {
            const config = await getJoinToCreateConfig(client, guildId);

            if (!config.enabled || config.triggerChannels.length === 0) {
                return;
            }

            if (!oldState.channel && newState.channel) {
                await handleVoiceJoin(client, newState, config);
            }

            if (oldState.channel && !newState.channel) {
                await handleVoiceLeave(client, oldState, config);
            }

            if (oldState.channel && newState.channel && oldState.channel.id !== newState.channel.id) {
                await handleVoiceMove(client, oldState, newState, config);
            }

        } catch (error) {
            logger.error(`Error in voiceStateUpdate for guild ${guildId}:`, error);
        }

        async function handleVoiceJoin(client, state, config) {
            const { channel, member } = state;

            // Owner came back to their own room: clear the "away" state shown on the panel.
            if (!config.triggerChannels.includes(channel.id)) {
                const roomInfo = config.temporaryChannels?.[channel.id];
                if (roomInfo?.ownerLeft && roomInfo.ownerId === member.id) {
                    await markOwnerReturned(client, channel);
                }
                return;
            }

            const now = Date.now();
            if (channelCreationCooldown.has(cooldownKey)) {
                const lastCreation = channelCreationCooldown.get(cooldownKey);
                if (now - lastCreation < VOICE_CREATE_COOLDOWN_MS) {
                    logger.warn(`User ${member.id} is on cooldown for channel creation`);
                    return;
                }
            }

            const existingTempChannel = Object.keys(config.temporaryChannels || {}).find(
                tempChannelId => {
                    const tempInfo = config.temporaryChannels[tempChannelId];
                    return tempInfo && tempInfo.ownerId === member.id;
                }
            );

            if (existingTempChannel) {
                const tempChannel = state.guild.channels.cache.get(existingTempChannel);
                if (tempChannel) {
                    try {
                        await member.voice.setChannel(tempChannel);
                        return;
                    } catch (error) {
                        logger.warn(`Failed to move user ${member.id} to existing channel ${existingTempChannel}:`, error);
                    }
                }
            }

            if (member.voice.channel?.id !== channel.id) {
                return;
            }

            channelCreationCooldown.set(cooldownKey, now);
            trimCooldownMapIfNeeded();

            await createTemporaryChannel(client, state, config);
        }

        // Shared by "left voice" and "moved to another channel".
        async function handleLeftRoom(client, channel, member) {
            const tempChannelInfo = await getTemporaryChannelInfo(client, channel.guild.id, channel.id);

            if (!tempChannelInfo) {
                return;
            }

            if (channel.members.size === 0) {
                await deleteTemporaryChannel(client, channel, channel.guild.id);
                return;
            }

            if (tempChannelInfo.ownerId !== member.id) {
                return;
            }

            const nextMember = channel.members.find(m => !m.user.bot);
            if (AUTO_TRANSFER_ON_OWNER_LEAVE && nextMember) {
                await transferOwnership(client, channel, nextMember.id, { reason: 'Owner left the room' });
            } else {
                await markOwnerLeft(client, channel);
            }
        }

        async function handleVoiceLeave(client, state, config) {
            await handleLeftRoom(client, state.channel, state.member);
        }

        async function handleVoiceMove(client, oldState, newState, config) {
            if (oldState.channel) {
                await handleLeftRoom(client, oldState.channel, oldState.member);
            }

            // Moving INTO a room: same owner-returned / trigger-channel checks as a fresh join.
            const enteredTrigger = config.triggerChannels.includes(newState.channel.id);
            const cameFromTrigger = config.triggerChannels.includes(oldState.channel?.id);
            if (!enteredTrigger || !cameFromTrigger) {
                await handleVoiceJoin(client, newState, config);
            }
        }

        async function createTemporaryChannel(client, state, config) {
            const { channel: triggerChannel, member, guild } = state;
            let tempChannel = null;

            try {
                const me = guild.members.me;
                if (!me) {
                    logger.warn(`Bot member cache unavailable while creating temporary channel in guild ${guild.id}`);
                    channelCreationCooldown.delete(cooldownKey);
                    return;
                }

                // ManageRoles = "Manage Permissions": needed for the lock / hide / permit / block buttons.
                const triggerPermissions = triggerChannel.permissionsFor(me);
                if (!triggerPermissions?.has([PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageRoles])) {
                    logger.warn(`Missing required permissions (Manage Channels, Move Members, Connect, Manage Roles) for temporary channel creation in guild ${guild.id} (trigger channel ${triggerChannel.id})`);
                    channelCreationCooldown.delete(cooldownKey);
                    return;
                }

                const profile = await getRoomProfile(client, guild.id, member.id);

                const channelOptions = config.channelOptions?.[triggerChannel.id] || {};
                const nameTemplate = channelOptions.nameTemplate || config.channelNameTemplate || "{username}'s Room";
                
                let userLimit = channelOptions.userLimit ?? config.userLimit ?? 0;
                let bitrate = clampVoiceBitrate(channelOptions.bitrate ?? config.bitrate ?? DEFAULT_VOICE_BITRATE);

                // The owner's saved profile wins over the server defaults.
                if (Number.isInteger(profile.limit)) userLimit = profile.limit;
                if (Number.isInteger(profile.bitrate)) bitrate = clampVoiceBitrate(profile.bitrate);
                bitrate = Math.min(bitrate, guild.maximumBitrate || MAX_VOICE_BITRATE);

                userLimit = Math.max(0, Math.min(99, userLimit || 0));

                logger.info(`Creating temporary channel for user ${member.id} with user limit: ${userLimit}`);

                const existingChannels = guild.channels.cache.filter(c =>
                    c.parentId === triggerChannel.parentId &&
                    c.name.startsWith(triggerChannel.name)
                ).size;

                let finalName;

                if (
                    nameTemplate.includes('{username}') ||
                    nameTemplate.includes('{displayName}')
                ) {
                    finalName = formatChannelName(nameTemplate, {
                        username: member.user.username,
                        userTag: member.user.tag,
                        displayName: member.displayName,
                        guildName: guild.name,
                        channelName: triggerChannel.name
                    });
                } else {
                    finalName = `${triggerChannel.name} ${existingChannels + 1}`;
                }

                const hasCustomName = Boolean(profile.name);
                const channelName = sanitizeVoiceChannelName(hasCustomName ? profile.name : finalName);

                if (!member.voice?.channel || member.voice.channel.id !== triggerChannel.id) {
                    logger.debug(`Member ${member.id} no longer in trigger channel ${triggerChannel.id}, aborting temporary channel creation`);
                    channelCreationCooldown.delete(cooldownKey);
                    return;
                }

                tempChannel = await guild.channels.create({
                    name: channelName,
                    type: ChannelType.GuildVoice,
                    parent: triggerChannel.parentId,
                    userLimit: userLimit === 0 ? undefined : userLimit,
                    bitrate: bitrate,
                    permissionOverwrites: await buildInitialOverwrites(guild, member.id, profile)
                });

                await registerTemporaryChannel(client, guild.id, tempChannel.id, member.id, triggerChannel.id);
                if (hasCustomName) {
                    await updateRoomInfo(client, guild.id, tempChannel.id, { customName: true });
                }

                if (member.voice?.channel?.id === triggerChannel.id) {
                    await member.voice.setChannel(tempChannel);
                } else {
                    // They left while we were building the room; nobody is coming, so don't leave an empty room behind.
                    logger.debug(`Skipped moving ${member.id} to temporary channel ${tempChannel.id} because voice state changed`);
                    await deleteTemporaryChannel(client, tempChannel, guild.id);
                    return;
                }

                // Panel failures are logged inside postControlPanel and never undo the room.
                await postControlPanel(client, tempChannel);

                logger.info(`Created temporary voice channel ${tempChannel.name} (${tempChannel.id}) for user ${member.user.tag} in guild ${guild.name} with user limit ${userLimit}`);

            } catch (error) {
                logger.error(`Failed to create temporary channel for user ${member.user.tag} in guild ${guild.name}:`, error);
                
                channelCreationCooldown.delete(cooldownKey);

                // Don't leave a half-built room behind (e.g. the user disconnected during setChannel).
                if (tempChannel) {
                    await deleteTemporaryChannel(client, tempChannel, guild.id);
                }
                
                try {
                    await member.send({
                        content: `❌ Failed to create your temporary voice channel. Please contact a server administrator.`
                    });
                } catch (dmError) {
                    logger.debug(`Unable to send temporary channel failure DM to user ${member.id}:`, dmError);
                }
            }
        }

        async function deleteTemporaryChannel(client, channel, guildId) {
            try {
                await unregisterTemporaryChannel(client, guildId, channel.id);
                clearRenameHistory(channel.id);

                await channel.delete('Temporary voice channel - empty');

                logger.info(`Deleted temporary voice channel ${channel.name} (${channel.id}) in guild ${channel.guild.name}`);

            } catch (error) {
                // 10003 = Unknown Channel: someone (or channelDelete) already removed it, nothing to do.
                if (error?.code === 10003) {
                    logger.debug(`Temporary channel ${channel.id} was already deleted`);
                    return;
                }
                logger.error(`Failed to delete temporary channel ${channel.id}:`, error);
            }
        }
    }
};

function clampVoiceBitrate(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_VOICE_BITRATE;
    }

    return Math.max(MIN_VOICE_BITRATE, Math.min(MAX_VOICE_BITRATE, Math.floor(parsed)));
}

function cleanupCooldownEntries() {
    const now = Date.now();
    for (const [key, timestamp] of channelCreationCooldown.entries()) {
        if (now - timestamp >= VOICE_CREATE_COOLDOWN_MS) {
            channelCreationCooldown.delete(key);
        }
    }
}

function trimCooldownMapIfNeeded() {
    if (channelCreationCooldown.size <= MAX_TRACKED_COOLDOWNS) {
        return;
    }

    const entries = [...channelCreationCooldown.entries()].sort((a, b) => a[1] - b[1]);
    const removeCount = channelCreationCooldown.size - MAX_TRACKED_COOLDOWNS;
    for (let index = 0; index < removeCount; index += 1) {
        channelCreationCooldown.delete(entries[index][0]);
    }
}