// Ban / kick / freeze moderation tools. UI for these lives in admin.js
// (same split as parkour.js/pvpArena.js exporting admin-callable helpers
// that admin.js wires into menu buttons) - this file only owns the actual
// ban list, the kick command, and the freeze lock/hooks.

import { world, system } from "@minecraft/server";

export const FROZEN_TAG = "zc_frozen";
const BAN_LIST_KEY = "zc_banned_players";
const FREEZE_LOC_PROP = "zc_freeze_loc";

/* ================= BAN LIST ================= */
// There's no built-in persistent ban in the Bedrock scripting API (that's
// normally a dedicated-server/Realm-level feature, not something an addon
// can reach) - so this keeps its own list as a world dynamic property and
// enforces it by kicking anyone on it the moment they spawn in. Same
// "own JSON blob in a dynamic property" approach as parkour's best-times
// board and the transaction log elsewhere in this pack.

function loadBanList() {
    try {
        const raw = world.getDynamicProperty(BAN_LIST_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveBanList(list) {
    try {
        world.setDynamicProperty(BAN_LIST_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save ban list: " + e);
    }
}

export function getBanList() {
    return loadBanList();
}

export function findBanEntry(name) {
    const target = name.trim().toLowerCase();
    return loadBanList().find(b => b.name.toLowerCase() === target) || null;
}

export function isBanned(name) {
    return !!findBanEntry(name);
}

function findOnlinePlayer(name) {
    const target = name.trim().toLowerCase();
    for (const p of world.getAllPlayers()) {
        if (p.name.toLowerCase() === target) return p;
    }
    return null;
}

// Bans by name rather than requiring the player to be online, so an admin
// can ban someone who already logged off. If they happen to be online
// right now, this also kicks them immediately instead of leaving them in
// the world until their next join attempt.
export function banPlayer(targetName, reason, bannedBy) {
    const name = targetName.trim();
    if (!name) return;
    const cleanReason = reason && reason.trim() ? reason.trim() : "No reason given";
    const list = loadBanList().filter(b => b.name.toLowerCase() !== name.toLowerCase());
    list.push({ name, reason: cleanReason, bannedBy, bannedAt: Date.now() });
    saveBanList(list);

    const online = findOnlinePlayer(name);
    if (online) kickPlayer(online, `Banned: ${cleanReason}`);
}

export function unbanPlayer(targetName) {
    const list = loadBanList().filter(b => b.name.toLowerCase() !== targetName.trim().toLowerCase());
    saveBanList(list);
}

/* ================= KICK ================= */

// /kick runs fine through runCommand regardless of whether the world has
// cheats/command-blocks turned on - same as every other runCommand call
// already used elsewhere in this pack (parkour's tickingarea setup, etc.),
// since script-issued commands aren't gated behind the world's cheats
// toggle the way a player typing it in chat would be.
export function kickPlayer(player, reason) {
    try {
        const safeReason = (reason && reason.trim() ? reason.trim() : "Kicked by an admin").replace(/"/g, "'");
        player.dimension.runCommand(`kick "${player.name}" ${safeReason}`);
        return true;
    } catch (e) {
        console.warn("[Shop] kick failed: " + e);
        return false;
    }
}

/* ================= FREEZE ================= */
// There's no direct "disable player input" API, so freezing works the way
// most freeze plugins do it: remember exactly where the player was, then
// teleport them right back there every tick so movement never actually
// goes anywhere. Combined with the block-break/place/attack/item-use
// cancels registered in startModerationSystem() below, a frozen player is
// effectively locked in place while an admin sorts things out.

export function isFrozen(player) {
    try {
        return player.hasTag(FROZEN_TAG);
    } catch (e) {
        return false;
    }
}

export function freezePlayer(player) {
    if (isFrozen(player)) return false;
    try {
        const loc = player.location;
        player.setDynamicProperty(FREEZE_LOC_PROP, JSON.stringify({
            x: loc.x, y: loc.y, z: loc.z, dimensionId: player.dimension.id,
        }));
        player.addTag(FROZEN_TAG);
        player.sendMessage("§c§lYou have been frozen by an admin.§r§c You can't move, break/place blocks, use items, or attack until you're unfrozen.");
        return true;
    } catch (e) {
        console.warn("[Shop] freeze failed: " + e);
        return false;
    }
}

export function unfreezePlayer(player) {
    if (!isFrozen(player)) return false;
    try {
        player.removeTag(FROZEN_TAG);
        player.setDynamicProperty(FREEZE_LOC_PROP, undefined);
        player.sendMessage("§aYou've been unfrozen and can move again.");
        return true;
    } catch (e) {
        console.warn("[Shop] unfreeze failed: " + e);
        return false;
    }
}

export function getFrozenOnlinePlayers() {
    return world.getAllPlayers().filter(p => isFrozen(p));
}

function getFreezeLoc(player) {
    try {
        const raw = player.getDynamicProperty(FREEZE_LOC_PROP);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function tickFrozenPlayers() {
    for (const player of world.getAllPlayers()) {
        if (!isFrozen(player)) continue;
        const loc = getFreezeLoc(player);
        if (!loc) continue; // no saved spot (shouldn't happen) - don't teleport into the void
        try {
            player.teleport({ x: loc.x, y: loc.y, z: loc.z }, { dimension: world.getDimension(loc.dimensionId) });
        } catch (e) {
            // non-fatal - chunk edge / dimension mismatch
        }
    }
}

/* ================= STARTUP ================= */

export function startModerationSystem() {
    // Ban check on spawn - catches both a fresh join and any respawn
    // attempt, so a ban placed while someone's mid-respawn-screen still
    // lands the moment they're actually back in the world.
    world.afterEvents.playerSpawn.subscribe(({ player }) => {
        try {
            const ban = findBanEntry(player.name);
            if (ban) kickPlayer(player, `Banned: ${ban.reason}`);
        } catch (e) {
            console.warn("[Shop] ban check on spawn failed: " + e);
        }
    });

    system.runInterval(tickFrozenPlayers, 1);

    try {
        world.beforeEvents.playerBreakBlock.subscribe(e => {
            if (isFrozen(e.player)) {
                e.cancel = true;
                e.player.sendMessage("§cYou're frozen and can't break blocks.");
            }
        });
    } catch (e) {
        console.warn("[Shop] moderation playerBreakBlock hook failed to register: " + e);
    }

    try {
        world.beforeEvents.playerPlaceBlock.subscribe(e => {
            if (isFrozen(e.player)) {
                e.cancel = true;
                e.player.sendMessage("§cYou're frozen and can't place blocks.");
            }
        });
    } catch (e) {
        console.warn("[Shop] moderation playerPlaceBlock hook failed to register: " + e);
    }

    try {
        world.beforeEvents.playerInteractWithBlock.subscribe(e => {
            if (isFrozen(e.player)) {
                e.cancel = true;
                e.player.sendMessage("§cYou're frozen and can't interact with anything right now.");
            }
        });
    } catch (e) {
        console.warn("[Shop] moderation playerInteractWithBlock hook failed to register: " + e);
    }

    try {
        world.beforeEvents.itemUse.subscribe(e => {
            if (isFrozen(e.source)) {
                e.cancel = true;
            }
        });
    } catch (e) {
        console.warn("[Shop] moderation itemUse hook failed to register: " + e);
    }

    // There's no cancelable "before" version of entityHurt in the
    // scripting API (parkour.js's damage-healing hook runs into the same
    // limit), so a frozen player's hits can't be stopped before they land.
    // Healing the victim back by the exact damage dealt - same trick
    // parkour.js uses to neutralize hazard damage on a course - gets the
    // same end result: a frozen player can swing all they want, nobody
    // actually takes damage from it.
    try {
        world.afterEvents.entityHurt.subscribe(event => {
            const damager = event.damageSource && event.damageSource.damagingEntity;
            if (!damager || damager.typeId !== "minecraft:player" || !isFrozen(damager)) return;
            try {
                const victim = event.hurtEntity;
                const health = victim.getComponent("minecraft:health");
                if (health) health.setCurrentValue(Math.min(health.currentValue + event.damage, health.effectiveMax));
            } catch (e) {
                // non-fatal
            }
        });
    } catch (e) {
        console.warn("[Shop] moderation entityHurt hook failed to register: " + e);
    }
}
