// Player leveling system. XP trickles in from ordinary play (mining,
// chopping, farming, fighting) and levels unlock quality-of-life perks:
//   - Tree Feller: sneak + chop a log with an axe, the whole tree comes down
//   - Miner's Reach: sneak + mine breaks a wider area of the same block,
//     scaling up to a 5x5 at max rank
//   - Combat Lifesteal: kills heal you, more so the stronger the mob and
//     the higher your rank
//   - Farmer's Touch: chance at bonus crops, then fully-grown crops
//     auto-replant themselves
//
// Self-contained on purpose: stores its own dynamic property per player and
// only *reads* from killRewards.js (the mob threat table) so it can't get
// out of sync with, or accidentally corrupt, the money/economy data.
//
// Known simplification: area-mined/felled blocks drop a plain copy of their
// item (no fortune/silk touch/tool-durability handling). That's an
// acceptable trade-off for a QoL perk layered on top of an economy addon -
// revisit if it ever needs to be "vanilla accurate".

import { world, system, ItemStack, BlockPermutation, EquipmentSlot } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { KILL_REWARDS } from "./killRewards";
import { resolveDisplayName } from "./money";
import { isPlayerInPvpMatch } from "./pvpArena";
import { isInsideAnyMine } from "./mine";

const XP_KEY = "zc_level_xp";
const MAX_LEVEL = 100;

// Level XP also lives on a scoreboard objective, mirrored alongside the
// dynamic property above. Dynamic properties only exist on a live Player
// object, so without this an offline player's level would be unreadable -
// no leveling leaderboard, no level on their profile card. The dynamic
// property stays the source of truth while a player is online; this is
// purely a read-friendly offline mirror (same pattern money.js uses for
// weekly earnings/kill streak/playtime).
const LEVEL_XP_OBJECTIVE = "zmclvlxp";

export function getMaxLevel() {
    return MAX_LEVEL;
}

export function getLevelXpObjective() {
    let obj = world.scoreboard.getObjective(LEVEL_XP_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(LEVEL_XP_OBJECTIVE, "Level XP");
    }
    return obj;
}

/* ================= XP / LEVEL CORE ================= */

// XP needed to go from `level` to `level + 1`. Climbs steadily 1-50 (same
// curve as before), then steepens past 50 - the 1-50 stretch stays fast and
// rewarding, 51-100 is the long "prestige" grind that backs up the higher
// perks and the Level 100 Auto-Sell unlock.
function xpToNext(level) {
    if (level < 50) return 25 + level * 6;
    return 25 + level * 6 + (level - 49) * 14;
}

function levelFromXp(totalXp) {
    let level = 0;
    let remaining = totalXp;
    while (level < MAX_LEVEL) {
        const need = xpToNext(level);
        if (remaining < need) break;
        remaining -= need;
        level++;
    }
    return level;
}

export function xpProgress(totalXp) {
    let level = 0;
    let remaining = totalXp;
    while (level < MAX_LEVEL) {
        const need = xpToNext(level);
        if (remaining < need) return { level, into: remaining, need };
        remaining -= need;
        level++;
    }
    return { level: MAX_LEVEL, into: 0, need: 0 };
}

function getTotalXp(player) {
    try {
        const raw = player.getDynamicProperty(XP_KEY);
        return typeof raw === "number" && raw >= 0 ? raw : 0;
    } catch (e) {
        return 0;
    }
}

function setTotalXp(player, value) {
    const safe = Math.max(0, Math.floor(value));
    try {
        player.setDynamicProperty(XP_KEY, safe);
    } catch (e) {
        console.warn("[Shop] failed to save level xp for " + player.name + ": " + e);
    }
    try {
        getLevelXpObjective().setScore(player, safe);
    } catch (e) {
        // non-fatal, this mirror only feeds the leaderboard/offline profile
    }
}

export function getLevel(player) {
    return levelFromXp(getTotalXp(player));
}

// Total XP needed to sit at exactly `level` with 0 progress into the next
// one - i.e. the sum of every xpToNext() cost below that level.
function totalXpForLevel(level) {
    let total = 0;
    for (let l = 0; l < level; l++) total += xpToNext(l);
    return total;
}

// Admin-only: force a player straight to a specific level, discarding
// whatever XP progress they had toward their next level. Used by the admin
// "Set Level" tool - not called anywhere else in normal play.
export function setLevel(player, level) {
    const clamped = Math.max(0, Math.min(MAX_LEVEL, Math.floor(level)));
    setTotalXp(player, totalXpForLevel(clamped));
}

export function getXp(player) {
    return getTotalXp(player);
}

export function getLevelProgress(player) {
    return xpProgress(getTotalXp(player));
}

// Returns [{ name, level, xp, into, need }] sorted highest level -> lowest,
// ties broken by whoever has more XP (i.e. closer to their next level).
// Reads from the scoreboard mirror so offline players still show up.
export function getLevelLeaderboard(limit = 10) {
    const obj = getLevelXpObjective();
    if (!obj) return [];
    const rows = [];
    for (const participant of obj.getParticipants()) {
        const name = resolveDisplayName(participant);
        if (!name) continue;
        const totalXp = obj.getScore(participant);
        if (typeof totalXp !== "number") continue;
        const { level, into, need } = xpProgress(totalXp);
        rows.push({ name, level, xp: totalXp, into, need });
    }
    rows.sort((a, b) => b.level - a.level || b.xp - a.xp);
    return rows.slice(0, limit);
}

/* ================= PERKS ================= */

const PERKS = [
    { level: 5, name: "Combat Lifesteal I", desc: "Heal a bit of HP on every kill." },
    { level: 10, name: "Miner's Reach I", desc: "Sneak + mine breaks a 3x3 of the same block." },
    { level: 15, name: "Tree Feller", desc: "Sneak + chop a log with an axe to drop the whole tree." },
    { level: 20, name: "Combat Lifesteal II", desc: "Kills heal more HP." },
    { level: 20, name: "Merchant's Touch I", desc: "+5% ZMC when selling items at the shop." },
    { level: 25, name: "Farmer's Touch I", desc: "Chance at a bonus crop on harvest." },
    { level: 30, name: "Miner's Reach II", desc: "Sneak + mine now breaks a 5x5 (max range)." },
    { level: 35, name: "Farmer's Touch II", desc: "Fully-grown crops auto-replant themselves." },
    { level: 40, name: "Combat Lifesteal III", desc: "Kills heal even more HP." },
    { level: 45, name: "Second Wind", desc: "Small chance a kill fully heals you." },
    { level: 50, name: "Veteran Status", desc: "Halfway there - the real grind starts now." },
    { level: 50, name: "Merchant's Touch II", desc: "+10% ZMC when selling items at the shop." },
    { level: 55, name: "Fall Guard", desc: "Negates fall damage. Recharges every 5 minutes." },
    { level: 65, name: "Second Chance", desc: "Survive a killing blow at 1 HP. Recharges every 10 minutes." },
    { level: 75, name: "Ore Sense", desc: "Chance to duplicate an ore's drop when you mine it." },
    { level: 80, name: "Merchant's Touch III", desc: "+15% ZMC when selling items at the shop." },
    { level: 85, name: "Adrenaline Rush", desc: "Speed boost when your HP drops low. Recharges every 3 minutes." },
    { level: 90, name: "Well Fed", desc: "Instantly refill your hunger bar. Recharges every 5 minutes." },
    { level: 100, name: "Free Repair", desc: "Instantly restore your held item's durability. Recharges every 5 minutes." },
    { level: 100, name: "Apex", desc: "Max level reached - legend status. Auto-Sell unlocked." },
];

function getMiningRadius(level) {
    if (level >= 30) return 2; // 5x5
    if (level >= 10) return 1; // 3x3
    return 0;
}

function hasTreeFeller(level) {
    return level >= 15;
}

function lifestealTier(level) {
    if (level >= 40) return 3;
    if (level >= 20) return 2;
    if (level >= 5) return 1;
    return 0;
}

// Merchant's Touch: a free, level-gated bonus to ZMC earned from selling
// shop items. Stacks additively with the purchasable Merchant's License
// (see merchantLicense.js) - together they're the personal sell-multiplier
// system. market.js excludes rare/high-value items from both, same as it
// already does for the Double Cash Hour event.
const MERCHANT_TOUCH_TIERS = [
    { level: 80, bonus: 0.15 },
    { level: 50, bonus: 0.10 },
    { level: 20, bonus: 0.05 },
];

export function getLevelSellBonus(player) {
    const level = getLevel(player);
    for (const tier of MERCHANT_TOUCH_TIERS) {
        if (level >= tier.level) return tier.bonus;
    }
    return 0;
}

const FARMER_BONUS_LEVEL = 25;
const FARMER_BONUS_CHANCE = 0.2;
const FARMER_REPLANT_LEVEL = 35;
const SECOND_WIND_LEVEL = 45;
const SECOND_WIND_CHANCE = 0.05;

// Miner's Reach breaks up to a 5x5 (24 extra blocks) in one swing. Money/items
// from all of those blocks are untouched - this only caps how much bonus XP
// a single swing can hand out, so the perk stays a mining-speed convenience
// without also being an uncapped XP multiplier on top of the kill-reward
// system's daily caps.
const MINING_RADIUS_XP_CAP = 5;

// Lifesteal is per-kill by design, but with NO cooldown a mob farm turns it
// into functionally infinite healing (chain-kill zombies, never take real
// damage again). This caps it to one heal proc per short window - normal
// fights are spaced out enough to never notice it, farms are throttled hard.
const LIFESTEAL_COOLDOWN_MS = 2500;
const lastLifestealAt = new Map();

/* ================= PRESTIGE PERKS (55-90) ================= */
// All five are cooldown-gated so they stay "safety net" utility rather than
// something to be farmed or leaned on constantly. None of them apply while
// a player is in a PvP Wager Arena duel - that mode is explicitly decided
// by skill and equal gear, not by leveling perks (see pvpArena.js header).

const FALL_GUARD_LEVEL = 55;
const FALL_GUARD_COOLDOWN_MS = 5 * 60 * 1000;
const lastFallGuardAt = new Map();

const SECOND_CHANCE_LEVEL = 65;
const SECOND_CHANCE_COOLDOWN_MS = 10 * 60 * 1000;
const lastSecondChanceAt = new Map();

const ORE_SENSE_LEVEL = 75;
const ORE_SENSE_CHANCE = 0.15;

const ADRENALINE_LEVEL = 85;
const ADRENALINE_COOLDOWN_MS = 3 * 60 * 1000;
const ADRENALINE_HEALTH_THRESHOLD = 0.3; // triggers under 30% HP
const ADRENALINE_DURATION_TICKS = 100; // 5 seconds
const lastAdrenalineAt = new Map();

const WELL_FED_LEVEL = 90;
const WELL_FED_COOLDOWN_MS = 5 * 60 * 1000;
const lastWellFedAt = new Map();

const FREE_REPAIR_LEVEL = 100;
const FREE_REPAIR_COOLDOWN_MS = 5 * 60 * 1000;
const lastFreeRepairAt = new Map();

function getSecondsRemaining(map, name, cooldownMs) {
    const last = map.get(name) || 0;
    const remaining = cooldownMs - (Date.now() - last);
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

/* ================= LEVEL UP HANDLING ================= */

function celebrateLevelUp(player, fromLevel, toLevel) {
    const perksUnlocked = PERKS.filter(p => p.level > fromLevel && p.level <= toLevel);
    const isMilestone = perksUnlocked.length > 0; // a level that actually unlocks a perk

    try {
        player.onScreenDisplay.setTitle(isMilestone ? "§b§l⭐ LEVEL UP! ⭐" : "§b§lLevel Up!", {
            subtitle: isMilestone
                ? `§fLevel ${toLevel} §7- §e${perksUnlocked[0].name} unlocked!`
                : `§fLevel ${toLevel}`,
            fadeInDuration: isMilestone ? 6 : 4,
            stayDuration: isMilestone ? 50 : 25,
            fadeOutDuration: 10,
        });
    } catch (e) {
        // titles are a nicety, never worth breaking on
    }

    try {
        player.playSound(isMilestone ? "random.totem" : "random.levelup", { pitch: isMilestone ? 1 : 1.4 });
    } catch (e) {
        // sound is a nicety too
    }

    // Bigger levels (the ones that actually unlock something) get the full
    // show: a burst of totem-style particles plus a light camera shake so it
    // reads as a real "event" instead of a number ticking up.
    if (isMilestone) {
        try {
            const loc = player.location;
            player.dimension.spawnParticle("minecraft:totem_particle", { x: loc.x, y: loc.y + 1, z: loc.z });
        } catch (e) {
            // particles are a nicety, skip silently if unsupported
        }
        try {
            player.runCommand("camerashake add @s 0.4 0.5 positional");
        } catch (e) {
            // camera shake is a nicety, skip silently if unsupported
        }
    }

    for (const perk of perksUnlocked) {
        player.sendMessage(`§b§l[Level Up] §fLevel ${perk.level} - §e${perk.name} §7unlocked: ${perk.desc}`);
    }
}

export function addXp(player, amount, reason, opts = {}) {
    if (!amount || amount <= 0) return;
    try {
        const before = getTotalXp(player);
        const beforeLevel = levelFromXp(before);
        if (beforeLevel >= MAX_LEVEL) return; // fully maxed, nothing more to gain

        const after = before + amount;
        setTotalXp(player, after);

        // Lightweight "+N XP" readout for every gain, unless the caller is
        // about to show its own combined message (tree feller / miner's
        // reach) and doesn't want it immediately overwritten.
        if (!opts.silent) {
            try {
                player.onScreenDisplay.setActionBar(`§a+${amount} XP`);
            } catch (e) {}
        }

        const afterLevel = levelFromXp(after);
        if (afterLevel > beforeLevel) {
            celebrateLevelUp(player, beforeLevel, afterLevel);
        }
    } catch (e) {
        console.warn("[Shop] addXp error: " + e);
    }
}

/* ================= HEALTH HELPER ================= */

function healPlayer(player, amount) {
    if (amount <= 0) return;
    try {
        const health = player.getComponent("minecraft:health");
        if (!health) return;
        const next = Math.min(health.currentValue + amount, health.effectiveMax);
        health.setCurrentValue(next);
    } catch (e) {
        // non-fatal, healing is a bonus perk
    }
}

/* ================= COMBAT LIFESTEAL ================= */

function healForKill(mobTypeId, tier) {
    const reward = KILL_REWARDS[mobTypeId];
    if (!reward || tier <= 0) return 0;

    let base; // in half-hearts (HP)
    if (reward <= 6) base = 1;       // common mobs
    else if (reward <= 15) base = 2; // mid threats
    else if (reward <= 30) base = 3; // tough mobs
    else base = 4;                   // bosses

    return base + (tier - 1) * Math.ceil(base / 2);
}

world.afterEvents.entityDie.subscribe(event => {
    try {
        const { deadEntity, damageSource } = event;
        if (deadEntity.typeId === "minecraft:player") return;

        const killer = damageSource && damageSource.damagingEntity;
        if (!killer || killer.typeId !== "minecraft:player") return;

        const reward = KILL_REWARDS[deadEntity.typeId];
        if (!reward) return; // only mobs already in the threat table grant XP/lifesteal

        const level = getLevel(killer);
        const xpGain = Math.max(2, Math.round(reward / 2));
        addXp(killer, xpGain, "kill", { silent: true });

        const tier = lifestealTier(level);
        if (tier <= 0) {
            try {
                killer.onScreenDisplay.setActionBar(`§a+${xpGain} XP`);
            } catch (e) {}
            return;
        }

        const now = Date.now();
        const last = lastLifestealAt.get(killer.name) || 0;
        const offCooldown = now - last >= LIFESTEAL_COOLDOWN_MS;
        if (offCooldown) lastLifestealAt.set(killer.name, now);

        if (offCooldown && level >= SECOND_WIND_LEVEL && Math.random() < SECOND_WIND_CHANCE) {
            healPlayer(killer, 40); // clamped to max health anyway
            try {
                killer.onScreenDisplay.setActionBar(`§c❤ Second Wind! §7Full heal. §a(+${xpGain} XP)`);
            } catch (e) {}
            return;
        }

        const heal = offCooldown ? healForKill(deadEntity.typeId, tier) : 0;
        healPlayer(killer, heal);
        try {
            killer.onScreenDisplay.setActionBar(
                heal > 0 ? `§a+${xpGain} XP §7| §c+${heal} HP` : `§a+${xpGain} XP`
            );
        } catch (e) {}
    } catch (e) {
        console.warn("[Shop] leveling kill hook error: " + e);
    }
});

/* ================= FALL GUARD / SECOND CHANCE ================= */
// Both cancel the incoming damage outright (before-event) rather than
// healing it back after the fact - cleaner, and avoids any race with the
// death event on a lethal hit. Cooldowns are separate per-player Maps
// mirroring lastLifestealAt above.
//
// world.beforeEvents.entityHurt is a newer addition to the Script API - on
// an older game/API version it may not exist yet, so this whole hookup is
// wrapped in try/catch. Without this guard, an unavailable event here would
// throw uncaught at load time and silently break every OTHER feature in the
// addon too (including opening the shop), since nothing after this point
// in the file would ever get to register.
try {
    world.beforeEvents.entityHurt.subscribe(event => {
        try {
            const { hurtEntity, damageSource, damage } = event;
            if (hurtEntity.typeId !== "minecraft:player") return;
            const player = hurtEntity;
            if (isPlayerInPvpMatch(player)) return; // arena duels: skill + gear only

            const level = getLevel(player);
            const cause = damageSource && damageSource.cause;

            if (level >= FALL_GUARD_LEVEL && (cause === "fall" || cause === "fallingBlock")) {
                const name = player.name;
                const now = Date.now();
                const last = lastFallGuardAt.get(name) || 0;
                if (now - last >= FALL_GUARD_COOLDOWN_MS) {
                    lastFallGuardAt.set(name, now);
                    event.cancel = true;
                    system.run(() => {
                        try { player.onScreenDisplay.setActionBar("§b🛡 Fall Guard! §7Fall damage negated."); } catch (e) {}
                        try { player.playSound("random.totem", { pitch: 1.3 }); } catch (e) {}
                    });
                    return;
                }
            }

            if (level >= SECOND_CHANCE_LEVEL) {
                const health = player.getComponent("minecraft:health");
                if (health && typeof damage === "number" && damage >= health.currentValue) {
                    const name = player.name;
                    const now = Date.now();
                    const last = lastSecondChanceAt.get(name) || 0;
                    if (now - last >= SECOND_CHANCE_COOLDOWN_MS) {
                        lastSecondChanceAt.set(name, now);
                        event.cancel = true;
                        system.run(() => {
                            try {
                                const h = player.getComponent("minecraft:health");
                                if (h) h.setCurrentValue(1);
                            } catch (e) {}
                            try { player.onScreenDisplay.setActionBar("§c❤ Second Chance! §7Saved from a killing blow."); } catch (e) {}
                            try { player.playSound("random.totem", { pitch: 0.7 }); } catch (e) {}
                        });
                        return;
                    }
                }
            }
        } catch (e) {
            console.warn("[Shop] leveling fall-guard/second-chance hook error: " + e);
        }
    });
} catch (e) {
    console.warn("[Shop] Fall Guard/Second Chance unavailable on this game version (beforeEvents.entityHurt missing): " + e);
}

/* ================= ADRENALINE RUSH ================= */
// Simple after-the-fact check: whenever a player takes non-lethal damage
// (the before-event above already handles the lethal case via Second
// Chance) and their HP is low, give them a short Speed burst to help them
// disengage. Gated the same way as Fall Guard/Second Chance.

world.afterEvents.entityHurt.subscribe(event => {
    try {
        const { hurtEntity } = event;
        if (hurtEntity.typeId !== "minecraft:player") return;
        const player = hurtEntity;
        if (isPlayerInPvpMatch(player)) return;

        const level = getLevel(player);
        if (level < ADRENALINE_LEVEL) return;

        const health = player.getComponent("minecraft:health");
        if (!health || health.currentValue <= 0) return;

        const fraction = health.currentValue / health.effectiveMax;
        if (fraction > ADRENALINE_HEALTH_THRESHOLD) return;

        const name = player.name;
        const now = Date.now();
        const last = lastAdrenalineAt.get(name) || 0;
        if (now - last < ADRENALINE_COOLDOWN_MS) return;
        lastAdrenalineAt.set(name, now);

        try {
            player.addEffect("speed", ADRENALINE_DURATION_TICKS, { amplifier: 1, showParticles: false });
        } catch (e) {}
        try {
            player.onScreenDisplay.setActionBar("§e⚡ Adrenaline Rush! §7Speed kicks in.");
        } catch (e) {}
    } catch (e) {
        console.warn("[Shop] leveling adrenaline hook error: " + e);
    }
});

function isLogType(typeId) {
    return typeId.startsWith("minecraft:") && /_log$|_wood$|_stem$|_hyphae$/.test(typeId);
}

function isAxe(itemId) {
    return !!itemId && itemId.endsWith("_axe");
}

function isPickaxeOrShovel(itemId) {
    return !!itemId && (itemId.endsWith("_pickaxe") || itemId.endsWith("_shovel"));
}

function heldItemId(player) {
    try {
        const equip = player.getComponent("minecraft:equippable");
        const item = equip && equip.getEquipment(EquipmentSlot.Mainhand);
        return item ? item.typeId : undefined;
    } catch (e) {
        return undefined;
    }
}

const NEIGHBOR_OFFSETS = [];
for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
            if (dx || dy || dz) NEIGHBOR_OFFSETS.push([dx, dy, dz]);

// Flood-fills connected same-type log blocks from the just-chopped block and
// drops the whole tree at once. Capped both by block count (a giant jungle
// tree can't cause real lag) and by distance from the swing (so chopping one
// log in a big wooden build doesn't cascade through the whole structure).
const MAX_FELLED_LOGS = 128;
const MAX_FELL_HORIZONTAL = 6; // covers wide canopies (acacia, oak, etc.)
const MAX_FELL_VERTICAL = 32; // covers even tall jungle trees

function fellTree(player, dimension, origin, typeId) {
    const visited = new Set();
    const key = loc => `${loc.x},${loc.y},${loc.z}`;
    const stack = [origin];
    visited.add(key(origin));
    let count = 0;

    while (stack.length && count < MAX_FELLED_LOGS) {
        const loc = stack.pop();
        const isOrigin = loc.x === origin.x && loc.y === origin.y && loc.z === origin.z;

        // The origin block was already broken by the game by the time this
        // afterEvent fires, so re-reading its type here would always see
        // air and kill the flood-fill before it ever reached a neighbor.
        // Trust the caller's typeId for origin; only verify real reads.
        if (!isOrigin) {
            let block;
            try {
                block = dimension.getBlock(loc);
            } catch (e) {
                continue;
            }
            if (!block || block.typeId !== typeId) continue;

            try {
                block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                dimension.spawnItem(new ItemStack(typeId, 1), { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 });
                count++;
            } catch (e) {
                continue;
            }
        }

        for (const [dx, dy, dz] of NEIGHBOR_OFFSETS) {
            const next = { x: loc.x + dx, y: loc.y + dy, z: loc.z + dz };
            if (Math.abs(next.x - origin.x) > MAX_FELL_HORIZONTAL) continue;
            if (Math.abs(next.z - origin.z) > MAX_FELL_HORIZONTAL) continue;
            if (Math.abs(next.y - origin.y) > MAX_FELL_VERTICAL) continue;
            const k = key(next);
            if (visited.has(k)) continue;
            visited.add(k);
            stack.push(next);
        }
    }

    if (count > 0) {
        addXp(player, count, "tree_feller", { silent: true });
        try {
            player.onScreenDisplay.setActionBar(`§a🌳 Tree Feller! §7+${count} logs §a(+${count} XP)`);
        } catch (e) {}
    }
}

// Ores get their own full vein clear: unlike stone/dirt (solid almost
// everywhere, so it has to stay on one flat plane - see mineRadius below),
// ore is naturally sparse and clustered, so following the real vein in 3D
// is safe and is what "mine one diamond, get the whole vein" actually means.
// Capped generously so it still can't run away through an entire mountain.
const MAX_ORE_VEIN = 64;
const MAX_ORE_VEIN_DISTANCE = 12;

function mineOreVein(dimension, origin, typeId) {
    const visited = new Set();
    const key = loc => `${loc.x},${loc.y},${loc.z}`;
    const stack = [origin];
    visited.add(key(origin));
    let broken = 0;

    while (stack.length && broken < MAX_ORE_VEIN) {
        const loc = stack.pop();
        const isOrigin = loc.x === origin.x && loc.y === origin.y && loc.z === origin.z;

        if (!isOrigin) {
            let block;
            try {
                block = dimension.getBlock(loc);
            } catch (e) {
                continue;
            }
            if (!block || block.typeId !== typeId) continue;

            try {
                block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                const dropId = getDropItem(typeId);
                dimension.spawnItem(new ItemStack(dropId, 1), { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 });
                broken++;
            } catch (e) {
                continue;
            }
        }

        for (const [dx, dy, dz] of NEIGHBOR_OFFSETS) {
            const next = { x: loc.x + dx, y: loc.y + dy, z: loc.z + dz };
            if (Math.abs(next.x - origin.x) > MAX_ORE_VEIN_DISTANCE) continue;
            if (Math.abs(next.y - origin.y) > MAX_ORE_VEIN_DISTANCE) continue;
            if (Math.abs(next.z - origin.z) > MAX_ORE_VEIN_DISTANCE) continue;
            const k = key(next);
            if (visited.has(k)) continue;
            visited.add(k);
            stack.push(next);
        }
    }
    return broken;
}

// Flood-fills the connected patch of matching blocks from `origin`, but only
// within the flat plane the player is actually mining into (like the game's
// own "wall you're facing" quarry mods do) - a horizontal layer when looking
// down, a wall face when looking sideways. This is for regular terrain
// (stone, dirt, deepslate, ...): it's solid and contiguous almost
// everywhere, so a 3D fill would tunnel through walls in every direction -
// above you, below you, behind you - breaking blocks in rooms/caves you
// can't even see. Staying on one plane keeps it feeling like "a wider
// version of the block you're looking at" instead of an explosion.
// (Ore uses mineOreVein above instead - see the dispatch at the bottom of
// this file.)
function mineRadius(player, dimension, origin, typeId, radius) {
    const view = player.getViewDirection();
    const ax = Math.abs(view.x), ay = Math.abs(view.y), az = Math.abs(view.z);

    let axisA, axisB;
    if (ay >= ax && ay >= az) {
        axisA = "x"; axisB = "z"; // looking up/down -> horizontal layer
    } else if (ax >= az) {
        axisA = "y"; axisB = "z"; // looking along x -> vary y/z
    } else {
        axisA = "x"; axisB = "y"; // looking along z -> vary x/y
    }

    // radius 1 -> up to 8 extra blocks (3x3 minus origin), radius 2 -> up to 24
    // (5x5 minus origin), matching the old area sizes as a fill budget.
    const maxBroken = (2 * radius + 1) * (2 * radius + 1) - 1;

    const planeOffsets = [];
    for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++)
            if (a || b) planeOffsets.push([a, b]);

    const visited = new Set();
    const key = loc => `${loc.x},${loc.y},${loc.z}`;
    const stack = [origin];
    visited.add(key(origin));
    let broken = 0;

    while (stack.length && broken < maxBroken) {
        const loc = stack.pop();
        const isOrigin = loc.x === origin.x && loc.y === origin.y && loc.z === origin.z;

        // Origin is already air by the time this afterEvent fires (the
        // player's swing already broke it) - re-reading its type would
        // always fail and stop the flood-fill dead before it could reach
        // a single neighbor. Trust the caller's typeId for origin only.
        if (!isOrigin) {
            let block;
            try {
                block = dimension.getBlock(loc);
            } catch (e) {
                continue;
            }
            if (!block || block.typeId !== typeId) continue;

            try {
                block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                const dropId = getDropItem(typeId);
                dimension.spawnItem(new ItemStack(dropId, 1), { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 });
                broken++;
            } catch (e) {
                continue;
            }
        }

        for (const [da, db] of planeOffsets) {
            const next = { x: loc.x, y: loc.y, z: loc.z };
            next[axisA] += da;
            next[axisB] += db;
            if (Math.abs(next[axisA] - origin[axisA]) > radius) continue;
            if (Math.abs(next[axisB] - origin[axisB]) > radius) continue;
            const k = key(next);
            if (visited.has(k)) continue;
            visited.add(k);
            stack.push(next);
        }
    }
    return broken;
}

// Ore Sense (level 75) duplicates the item an ore block actually drops, not
// the block itself - same "small local lookup" pattern as CROP_ITEM below,
// kept here rather than importing shopData so this file stays self-contained.
// Also reused by getDropItem() below so Miner's Reach drops the right item
// (coal instead of a coal_ore block, diamond instead of diamond_ore, etc.)
const ORE_DROP_ITEM = {
    "minecraft:coal_ore": "minecraft:coal",
    "minecraft:deepslate_coal_ore": "minecraft:coal",
    "minecraft:iron_ore": "minecraft:raw_iron",
    "minecraft:deepslate_iron_ore": "minecraft:raw_iron",
    "minecraft:gold_ore": "minecraft:raw_gold",
    "minecraft:deepslate_gold_ore": "minecraft:raw_gold",
    "minecraft:diamond_ore": "minecraft:diamond",
    "minecraft:deepslate_diamond_ore": "minecraft:diamond",
    "minecraft:emerald_ore": "minecraft:emerald",
    "minecraft:deepslate_emerald_ore": "minecraft:emerald",
    "minecraft:lapis_ore": "minecraft:lapis_lazuli",
    "minecraft:deepslate_lapis_ore": "minecraft:lapis_lazuli",
    "minecraft:redstone_ore": "minecraft:redstone",
    "minecraft:deepslate_redstone_ore": "minecraft:redstone",
    "minecraft:copper_ore": "minecraft:raw_copper",
    "minecraft:deepslate_copper_ore": "minecraft:raw_copper",
    "minecraft:nether_gold_ore": "minecraft:gold_nugget",
    "minecraft:nether_quartz_ore": "minecraft:quartz",
};

const BLOCK_DROP_ITEM = {
    ...ORE_DROP_ITEM,
    "minecraft:stone": "minecraft:cobblestone",
    "minecraft:deepslate": "minecraft:cobbled_deepslate",
    "minecraft:cobbled_deepslate": "minecraft:cobbled_deepslate",
    "minecraft:netherrack": "minecraft:netherrack",
    "minecraft:grass_block": "minecraft:dirt",
};

function getDropItem(typeId) {
    return BLOCK_DROP_ITEM[typeId] || typeId;
}

// Small duplicate of passiveIncome.js's mature-crop table - kept local so
// this file never has to reach into another feature module's internals.
const CROP_MAX_AGE = {
    "minecraft:wheat": 7,
    "minecraft:carrots": 7,
    "minecraft:potatoes": 7,
    "minecraft:beetroot": 3,
    "minecraft:nether_wart": 3,
};
const CROP_ITEM = {
    "minecraft:wheat": "minecraft:wheat",
    "minecraft:carrots": "minecraft:carrot",
    "minecraft:potatoes": "minecraft:potato",
    "minecraft:beetroot": "minecraft:beetroot",
    "minecraft:nether_wart": "minecraft:nether_wart",
};

world.afterEvents.playerBreakBlock.subscribe(event => {
    try {
        const { player, brokenBlockPermutation, block } = event;
        const typeId = brokenBlockPermutation.type.id;
        const level = getLevel(player);

        // Small universal trickle so every bit of play nudges the level bar,
        // even blocks with no other perk tied to them.
        addXp(player, 1, "gather");

        const toolId = heldItemId(player);

        if (hasTreeFeller(level) && isLogType(typeId) && isAxe(toolId) && player.isSneaking) {
            fellTree(player, player.dimension, block.location, typeId);
        }

        const radius = getMiningRadius(level);
        // Miner's Reach normally requires sneaking so it doesn't surprise
        // players doing ordinary single-block mining elsewhere. Inside one
        // of the mine.js tiers that concern doesn't apply - the whole point
        // of being there is clearing wide, so it just always fires.
        const inMine = isInsideAnyMine(player.dimension.id, block.location);
        if (radius > 0 && (player.isSneaking || inMine) && isPickaxeOrShovel(toolId) && !isLogType(typeId)) {
            const isOre = !!ORE_DROP_ITEM[typeId];
            const broken = isOre
                ? mineOreVein(player.dimension, block.location, typeId)
                : mineRadius(player, player.dimension, block.location, typeId, radius);
            if (broken > 0) {
                const xpGain = Math.min(broken, MINING_RADIUS_XP_CAP);
                addXp(player, xpGain, "mining_radius", { silent: true });
                const label = isOre ? "Vein!" : "Miner's Reach!";
                try {
                    player.onScreenDisplay.setActionBar(`§b⛏ ${label} §7+${broken} blocks §a(+${xpGain} XP)`);
                } catch (e) {}
            }
        }

        // Ore Sense (75): only on the block the player actually swung at,
        // not on radius-mined blocks - keeps it a clean per-swing chance
        // instead of compounding with Miner's Reach.
        const oreDrop = ORE_DROP_ITEM[typeId];
        if (oreDrop && level >= ORE_SENSE_LEVEL && isPickaxeOrShovel(toolId) && Math.random() < ORE_SENSE_CHANCE) {
            try {
                player.dimension.spawnItem(new ItemStack(oreDrop, 1), {
                    x: block.location.x + 0.5,
                    y: block.location.y + 0.5,
                    z: block.location.z + 0.5,
                });
                player.onScreenDisplay.setActionBar("§d✦ Ore Sense! §7Duplicate drop.");
            } catch (e) {}
        }

        const maxAge = CROP_MAX_AGE[typeId];
        if (maxAge !== undefined) {
            const age = brokenBlockPermutation.getState("growth");
            if (age === maxAge) {
                let bonused = false;

                if (level >= FARMER_BONUS_LEVEL && Math.random() < FARMER_BONUS_CHANCE) {
                    try {
                        const dropId = CROP_ITEM[typeId] || typeId;
                        player.dimension.spawnItem(new ItemStack(dropId, 1), {
                            x: block.location.x + 0.5,
                            y: block.location.y + 0.5,
                            z: block.location.z + 0.5,
                        });
                        bonused = true;
                    } catch (e) {}
                }

                if (level >= FARMER_REPLANT_LEVEL) {
                    try {
                        block.setPermutation(BlockPermutation.resolve(typeId, { growth: 0 }));
                    } catch (e) {}
                }

                addXp(player, 2, "harvest", { silent: bonused });
                if (bonused) {
                    try {
                        player.onScreenDisplay.setActionBar("§a🌾 Farmer's Touch! §7Bonus crop §a(+2 XP)");
                    } catch (e) {}
                }
            }
        }
    } catch (e) {
        console.warn("[Shop] leveling block hook error: " + e);
    }
});

/* ================= MENU ================= */

function useWellFed(player, refresh) {
    const level = getLevel(player);
    if (level < WELL_FED_LEVEL) return refresh();
    if (isPlayerInPvpMatch(player)) {
        player.sendMessage("§cCan't use Well Fed mid-duel.");
        return refresh();
    }

    const name = player.name;
    const remaining = getSecondsRemaining(lastWellFedAt, name, WELL_FED_COOLDOWN_MS);
    if (remaining > 0) {
        player.sendMessage(`§cWell Fed is still recharging - ${remaining}s left.`);
        return refresh();
    }

    lastWellFedAt.set(name, Date.now());
    try {
        // A short, high Saturation effect instantly tops off hunger/saturation.
        player.addEffect("saturation", 20, { amplifier: 9, showParticles: false });
    } catch (e) {}
    try {
        player.onScreenDisplay.setActionBar("§6🍗 Well Fed! §7Hunger refilled.");
    } catch (e) {}
    refresh();
}

// Repairs one damaged item at a time, not the whole inventory/armor set -
// keeps it a "get out of a bad spot" tool rather than a way to skip buying
// new gear entirely.
//
// The Level & Perks menu (like the Enchant Shop) is opened by using the
// "zc:invshop" book, which stays in the main hand the whole time the menu
// is open - so checking only EquipmentSlot.Mainhand could never see the
// item the player actually wanted repaired. Instead we scan worn armor,
// both hands, and the inventory for anything damaged, and let the player
// pick if there's more than one candidate.
const EQUIPMENT_SLOTS_FOR_REPAIR = [
    { slot: EquipmentSlot.Mainhand, label: "Main Hand" },
    { slot: EquipmentSlot.Offhand, label: "Off Hand" },
    { slot: EquipmentSlot.Head, label: "Worn - Helmet" },
    { slot: EquipmentSlot.Chest, label: "Worn - Chestplate" },
    { slot: EquipmentSlot.Legs, label: "Worn - Leggings" },
    { slot: EquipmentSlot.Feet, label: "Worn - Boots" },
];

function getRepairItemAt(player, location) {
    try {
        if (location.type === "equipment") {
            const equip = player.getComponent("minecraft:equippable");
            return equip ? (equip.getEquipment(location.slot) || null) : null;
        }
        const inv = player.getComponent("minecraft:inventory").container;
        return inv.getItem(location.index) || null;
    } catch (e) {
        return null;
    }
}

function setRepairItemAt(player, location, item) {
    try {
        if (location.type === "equipment") {
            const equip = player.getComponent("minecraft:equippable");
            if (equip) equip.setEquipment(location.slot, item);
            return;
        }
        const inv = player.getComponent("minecraft:inventory").container;
        inv.setItem(location.index, item);
    } catch (e) {}
}

function getDamagedCandidates(player) {
    const out = [];
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (equip) {
            for (const { slot, label } of EQUIPMENT_SLOTS_FOR_REPAIR) {
                const item = equip.getEquipment(slot);
                if (!item) continue;
                const durability = item.getComponent("minecraft:durability");
                if (!durability || durability.damage <= 0) continue;
                out.push({ location: { type: "equipment", slot }, label, item });
            }
        }
    } catch (e) {}
    try {
        const inv = player.getComponent("minecraft:inventory").container;
        for (let i = 0; i < inv.size; i++) {
            const item = inv.getItem(i);
            if (!item) continue;
            const durability = item.getComponent("minecraft:durability");
            if (!durability || durability.damage <= 0) continue;
            out.push({ location: { type: "inventory", index: i }, label: "In Inventory", item });
        }
    } catch (e) {}
    return out;
}

function applyFreeRepair(player, location, name) {
    try {
        const item = getRepairItemAt(player, location);
        if (!item) { player.sendMessage("§cThat item isn't there anymore."); return; }
        const durability = item.getComponent("minecraft:durability");
        if (!durability || durability.damage <= 0) { player.sendMessage("§7That item is already at full durability."); return; }

        durability.damage = 0;
        setRepairItemAt(player, location, item);
        lastFreeRepairAt.set(name, Date.now());
        try {
            player.onScreenDisplay.setActionBar("§b🔧 Free Repair! §7Item fully restored.");
        } catch (e) {}
    } catch (e) {
        console.warn("[Shop] free repair error: " + e);
    }
}

function useFreeRepair(player, refresh) {
    const level = getLevel(player);
    if (level < FREE_REPAIR_LEVEL) return refresh();
    if (isPlayerInPvpMatch(player)) {
        player.sendMessage("§cCan't use Free Repair mid-duel.");
        return refresh();
    }

    const name = player.name;
    const remaining = getSecondsRemaining(lastFreeRepairAt, name, FREE_REPAIR_COOLDOWN_MS);
    if (remaining > 0) {
        player.sendMessage(`§cFree Repair is still recharging - ${remaining}s left.`);
        return refresh();
    }

    const candidates = getDamagedCandidates(player);
    if (candidates.length === 0) {
        player.sendMessage("§7Nothing needs repairing - everything's already at full durability.");
        return refresh();
    }

    // Only one damaged item anywhere - just repair it, no need to make the
    // player tap through an extra picker menu.
    if (candidates.length === 1) {
        applyFreeRepair(player, candidates[0].location, name);
        return refresh();
    }

    const form = new ActionFormData()
        .title("§l§bFree Repair")
        .body("§7Pick the item to fully restore.");
    for (const c of candidates) {
        const itemName = c.item.nameTag ? c.item.nameTag : c.item.typeId.replace("minecraft:", "").replace(/_/g, " ");
        form.button(`§l${itemName}§r\n§7${c.label}`);
    }
    form.button("§lCancel");

    form.show(player).then(r => {
        if (!r.canceled && r.selection < candidates.length) {
            applyFreeRepair(player, candidates[r.selection].location, name);
        }
        refresh();
    }).catch(e => {
        console.warn("[Shop] free repair picker error: " + e);
        refresh();
    });
}

export function showLevelMenu(player, onBack) {
    const total = getTotalXp(player);
    const { level, into, need } = xpProgress(total);
    const maxed = level >= MAX_LEVEL;

    let body = `§7§m                                  §r\n§l§bLevel ${level}${maxed ? " §6(MAX)" : ""}§r\n§7§m                                  §r\n\n`;

    if (!maxed) {
        const filled = Math.max(0, Math.min(20, Math.floor((into / need) * 20)));
        const bar = "§a" + "▮".repeat(filled) + "§8" + "▯".repeat(20 - filled);
        body += `${bar}\n§7${into}/${need} XP to Level ${level + 1}\n\n`;
    } else {
        body += `§6All perks unlocked - full legend status.\n\n`;
    }

    body += `§ePerks:\n`;
    for (const perk of PERKS) {
        const unlocked = level >= perk.level;
        const tag = unlocked ? "§a✔" : `§7Lv.${perk.level}`;
        const nameColor = unlocked ? "§e" : "§8";
        body += `${nameColor}${perk.name} §7- ${perk.desc}  ${tag}\n`;
    }

    // Any on-demand perk (Well Fed, Free Repair, and whatever gets added
    // next) is a { label, run } entry here - keeps the button-index wiring
    // below correct no matter how many of these exist.
    const actions = [];
    if (level >= WELL_FED_LEVEL) {
        const remaining = getSecondsRemaining(lastWellFedAt, player.name, WELL_FED_COOLDOWN_MS);
        actions.push({
            label: remaining > 0 ? `§6Use Well Fed §7(${remaining}s)` : "§6§lUse Well Fed",
            run: useWellFed,
        });
    }
    if (level >= FREE_REPAIR_LEVEL) {
        const remaining = getSecondsRemaining(lastFreeRepairAt, player.name, FREE_REPAIR_COOLDOWN_MS);
        actions.push({
            label: remaining > 0 ? `§bUse Free Repair §7(${remaining}s)` : "§b§lUse Free Repair",
            run: useFreeRepair,
        });
    }

    const form = new ActionFormData()
        .title("§l§bLevel & Perks")
        .body(body);

    for (const action of actions) form.button(action.label);
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection < actions.length) {
            actions[r.selection].run(player, () => showLevelMenu(player, onBack));
            return;
        }
        return onBack && onBack(player);
    }).catch(e => console.warn("[Shop] level menu error: " + e));
}
