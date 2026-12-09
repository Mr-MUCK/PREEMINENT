// levelTierService.js
//
// Single source of truth for level -> role rewards.
//
// config.roleRewards is a map of { "<minLevel>": "<roleId>" }. Each entry is a TIER that starts
// at <minLevel> and lasts until the next entry. Example:
//   { "1": NUGGET_ID, "4": POUSSIN_ID, "6": BANTAM_ID }
//   level 1-3 -> Nugget, level 4-5 -> Poussin, level 6+ -> Bantam
//
// config.roleRewardMode:
//   'replace' (default) - member only keeps the role of the highest tier they qualify for
//   'stack'             - old behaviour: member keeps every reward role they qualify for

import { logger } from '../../utils/logger.js';

export function getSortedRewards(config) {
    return Object.entries(config?.roleRewards || {})
        .map(([level, roleId]) => ({ level: Number(level), roleId: String(roleId) }))
        .filter((entry) => Number.isFinite(entry.level) && entry.level > 0 && entry.roleId)
        .sort((a, b) => a.level - b.level);
}

export function resolveTierRoleId(config, level) {
    let target = null;
    for (const entry of getSortedRewards(config)) {
        if (entry.level <= level) target = entry.roleId;
    }
    return target;
}

async function resolveRole(guild, roleId) {
    return guild.roles.cache.get(roleId) || (await guild.roles.fetch(roleId).catch(() => null));
}

/**
 * Make a member's reward roles match their level. Never throws.
 * Returns { added, removed, skipped }.
 */
export async function syncTierRoles(guild, member, level, config, { reason = 'Level tier sync' } = {}) {
    const result = { added: 0, removed: 0, skipped: 0 };

    try {
        const rewards = getSortedRewards(config);
        if (!guild || !member || rewards.length === 0) return result;

        const mode = config.roleRewardMode === 'stack' ? 'stack' : 'replace';
        const qualifying = rewards.filter((entry) => entry.level <= level);
        const shouldHave = new Set(
            mode === 'stack'
                ? qualifying.map((entry) => entry.roleId)
                : qualifying.length ? [qualifying[qualifying.length - 1].roleId] : []
        );

        // Remove first so a member is never briefly in two tiers.
        if (mode === 'replace') {
            for (const entry of rewards) {
                if (shouldHave.has(entry.roleId) || !member.roles.cache.has(entry.roleId)) continue;
                const role = await resolveRole(guild, entry.roleId);
                if (!role) continue;
                if (!role.editable) {
                    result.skipped += 1;
                    logger.warn(`Cannot remove tier role ${role.name} (${role.id}) in ${guild.id}: it is above the bot's highest role.`);
                    continue;
                }
                await member.roles.remove(role, reason);
                result.removed += 1;
            }
        }

        for (const roleId of shouldHave) {
            if (member.roles.cache.has(roleId)) continue;
            const role = await resolveRole(guild, roleId);
            if (!role) {
                result.skipped += 1;
                continue;
            }
            if (!role.editable) {
                result.skipped += 1;
                logger.warn(`Cannot assign tier role ${role.name} (${role.id}) in ${guild.id}: it is above the bot's highest role or missing Manage Roles.`);
                continue;
            }
            await member.roles.add(role, reason);
            result.added += 1;
        }
    } catch (error) {
        result.skipped += 1;
        logger.warn(`Tier role sync failed for ${member?.id} in ${guild?.id}: ${error.message}`);
    }

    return result;
}

/** Same as syncTierRoles but looks the guild/member up by id. Never throws. */
export async function syncTierRolesForUser(client, guildId, userId, level, config, options) {
    try {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) return null;
        const member = guild.members.cache.get(userId) || (await guild.members.fetch(userId).catch(() => null));
        if (!member) return null;
        return await syncTierRoles(guild, member, level, config, options);
    } catch (error) {
        logger.warn(`Tier role sync (by id) failed for ${userId} in ${guildId}: ${error.message}`);
        return null;
    }
}
