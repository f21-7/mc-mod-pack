// Rewards players with ZMC for killing monsters. Only entries in KILL_REWARDS
// pay out, so passive/neutral mobs are never a money source unless added here.
//
// v2.19+: added a no-death kill streak bonus (capped at x10 payout) and a daily
// per-mob-type kill cap so AFK/spawner farms stop paying out instead of being
// an infinite money glitch.
//
// v2.27: streak cap raised 5x -> 10x. PvP steal dropped 250 -> 100 ZMC and
// capped at 5 successful takes per victim per day (see PVP_DAILY_VICTIM_CAP)
// so repeatedly farming the same player - especially a new one - stops
// paying out. Victim now also gets a chat message showing what was taken.

import { world } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { addMoney, getMoney, removeMoney } from "./money";
import { recordKillStreakIfHigher, incrementDeaths, incrementKills } from "./money";
import { dayNumber, formatResetCountdown } from "./dailyReset";
import { checkAchievements } from "./achievements";
import { incrementQuestProgress } from "./dailyQuests";

// PvP kill economy. Kept separate from the flat PvE per-mob table above.
const PVP_STEAL_AMOUNT = 100; // taken straight from the victim's wallet
const PVP_DAILY_VICTIM_CAP = 5; // a player can only be robbed via PvP kill this many times per day - after that, killing them still works, it just pays no ZMC

export const KILL_REWARDS = {
    "minecraft:zombie": 4,
    "minecraft:husk": 4,
    "minecraft:drowned": 4,
    "minecraft:zombie_villager": 4,
    "minecraft:skeleton": 4,
    "minecraft:stray": 5,
    "minecraft:bogged": 6,
    "minecraft:spider": 4,
    "minecraft:cave_spider": 4,
    "minecraft:silverfish": 2,
    "minecraft:endermite": 2,
    "minecraft:slime": 3,
    "minecraft:magma_cube": 4,
    "minecraft:creeper": 6,
    "minecraft:phantom": 6,
    "minecraft:enderman": 11,
    "minecraft:witch": 14,
    "minecraft:pillager": 8,
    "minecraft:vindicator": 11,
    "minecraft:evoker": 19,
    "minecraft:vex": 9,
    "minecraft:ravager": 30,
    "minecraft:guardian": 11,
    "minecraft:elder_guardian": 75,
    "minecraft:shulker": 22,
    "minecraft:blaze": 11,
    "minecraft:ghast": 19,
    "minecraft:hoglin": 11,
    "minecraft:zoglin": 14,
    "minecraft:piglin": 8,
    "minecraft:piglin_brute": 15,
    "minecraft:zombified_piglin": 4,
    "minecraft:wither_skeleton": 16,
    "minecraft:breeze": 15,
    "minecraft:creaking": 15,
    "minecraft:wither": 225,
    "minecraft:warden": 188,
    "minecraft:ender_dragon": 375,
};

/* ================= DAILY PER-MOB KILL CAP ================= */
// Caps how many times a single mob type pays out per player per day.
// Cheaper/common mobs (easy to farm passively) get a lower cap than rare
// dangerous ones - a wither/dragon/warden is already a huge one-time payout
// and naturally hard to repeat 5x a day without real effort.
function dailyCapFor(value) {
    if (value <= 6) return 200;  // zombies, skeletons, creepers, etc.
    if (value <= 15) return 100; // enderman, witch, pillager, guardian, etc.
    if (value <= 30) return 40;  // shulker, ravager, wither_skeleton, etc.
    return 15;                  // elder_guardian, wither, warden, ender_dragon
}

function loadKillCapState(player) {
    try {
        const raw = player.getDynamicProperty("zc_kill_caps");
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

// Returns the count so far today for this mob AND increments it. Resets
// automatically when a new day starts.
function bumpDailyKillCount(player, mobId) {
    const today = dayNumber();
    let state = loadKillCapState(player);
    if (!state || state.day !== today) {
        state = { day: today, counts: {} };
    }
    const next = (state.counts[mobId] || 0) + 1;
    state.counts[mobId] = next;
    player.setDynamicProperty("zc_kill_caps", JSON.stringify(state));
    return next;
}

// Read-only lookup of today's count for a mob - does NOT increment, unlike
// bumpDailyKillCount. Used by the Combat Rewards screen so just opening the
// menu to look doesn't cost you a "kill".
function getKillsToday(player, mobId) {
    const state = loadKillCapState(player);
    if (!state || state.day !== dayNumber()) return 0;
    return (state.counts && state.counts[mobId]) || 0;
}
// Every kill without dying nudges the payout multiplier up, capped at x10 so
// nobody snowballs into unlimited money from a single long streak.
const STREAK_BONUS_PER_KILL = 0.05; // +5% per kill in the streak
const STREAK_BONUS_CAP = 10;        // hard cap: 10x payout, no higher

export function getStreak(player) {
    const raw = player.getDynamicProperty("zc_streak");
    return typeof raw === "number" ? raw : 0;
}

function setStreak(player, value) {
    player.setDynamicProperty("zc_streak", value);
}

function streakMultiplier(streak) {
    return Math.min(1 + streak * STREAK_BONUS_PER_KILL, STREAK_BONUS_CAP);
}

function formatMobName(typeId) {
    return typeId
        .replace("minecraft:", "")
        .split("_")
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
}

/* ================= PVP DAILY VICTIM CAP ================= */
// Tracks how many times a given player has had money taken from them via a
// PvP kill today, independent of who's doing the killing. Stops a geared
// player (or a group) from repeatedly farming the same victim - especially a
// new player - for ZMC all day. Once the cap is hit, PvP kills on that
// player still happen normally, they just stop paying out.
function loadVictimStealState(player) {
    try {
        const raw = player.getDynamicProperty("zc_pvp_stolen");
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

// Returns the count so far today for this victim AND increments it. Resets
// automatically when a new day starts.
function bumpVictimStealCount(player) {
    const today = dayNumber();
    let state = loadVictimStealState(player);
    if (!state || state.day !== today) {
        state = { day: today, count: 0 };
    }
    state.count += 1;
    player.setDynamicProperty("zc_pvp_stolen", JSON.stringify(state));
    return state.count;
}

// Handles the PvP money exchange: a flat steal from the victim's wallet,
// capped at PVP_DAILY_VICTIM_CAP takes per victim per day.
function handlePvpKill(killer, victim) {
    try {
        const stolenCountToday = bumpVictimStealCount(victim);
        if (stolenCountToday > PVP_DAILY_VICTIM_CAP) {
            killer.sendMessage(`§7${victim.name} has already been robbed the max ${PVP_DAILY_VICTIM_CAP} times today - resets in ${formatResetCountdown()}.`);
            return;
        }

        const steal = Math.min(PVP_STEAL_AMOUNT, getMoney(victim));
        if (steal > 0) {
            removeMoney(victim, steal);
            addMoney(killer, steal);
            killer.sendMessage(`§c[PvP] +${steal} ZMC §7(defeated ${victim.name})`);
            victim.sendMessage(`§c[PvP] -${steal} ZMC §7(defeated by ${killer.name})`);
        } else {
            killer.sendMessage(`§7${victim.name} had no ZMC to take.`);
        }
    } catch (e) {
        console.warn("[Shop] PvP kill handling error: " + e);
    }
}

world.afterEvents.entityDie.subscribe(event => {
    try {
        const { deadEntity, damageSource } = event;

        // A player died - reset their streak and log it for the deaths board,
        // regardless of what killed them. Their threat score is untouched
        // here on purpose: it only resets when another player claims it in
        // handlePvpKill, not from mob/environment deaths.
        if (deadEntity.typeId === "minecraft:player") {
            setStreak(deadEntity, 0);
            incrementDeaths(deadEntity);

            const killerOfPlayer = damageSource && damageSource.damagingEntity;
            if (killerOfPlayer && killerOfPlayer.typeId === "minecraft:player" && killerOfPlayer.name !== deadEntity.name) {
                handlePvpKill(killerOfPlayer, deadEntity);
            }
            return;
        }

        const killer = damageSource && damageSource.damagingEntity;
        if (!killer || killer.typeId !== "minecraft:player") return;

        const baseReward = KILL_REWARDS[deadEntity.typeId];
        if (!baseReward) return;

        // Daily cap check - once hit, this mob type stops paying out for the
        // rest of the day (still fine to kill, just no more ZMC from it).
        const cap = dailyCapFor(baseReward);
        const countToday = bumpDailyKillCount(killer, deadEntity.typeId);
        if (countToday > cap) {
            if (countToday === cap + 1) {
                killer.sendMessage(`§7Daily reward cap reached for ${formatMobName(deadEntity.typeId)} - resets in ${formatResetCountdown()}.`);
            }
            return;
        }

        // Streak bonus - grows the payout up to x10, then resets are only on death.
        const streak = getStreak(killer) + 1;
        setStreak(killer, streak);
        recordKillStreakIfHigher(killer, streak);
        incrementKills(killer);
        incrementQuestProgress(killer, "kill", 1);
        checkAchievements(killer);

        const multiplier = streakMultiplier(streak);
        const reward = Math.max(1, Math.round(baseReward * multiplier));

        addMoney(killer, reward);
        incrementQuestProgress(killer, "earn", reward);

        const streakTag = multiplier > 1 ? ` §b(x${multiplier.toFixed(2)} streak!)` : "";
        killer.sendMessage(`§a+${reward} ZMC §7(${formatMobName(deadEntity.typeId)} defeated)${streakTag}`);
    } catch (e) {
        console.warn("[Shop] kill reward error: " + e);
    }
});

/* ================= COMBAT REWARDS SCREEN ================= */
// The whole kill-reward system (PvE table, streak bonus, daily caps, PvP
// steal) used to run completely silently - the only way to learn any of it
// existed was to stumble into a chat message mid-fight. This screen puts the
// entire thing in one place so a player can check it before grinding.

const TIER_LABELS = [
    { max: 6, name: "Common", color: "§f", cap: dailyCapFor(6) },
    { max: 15, name: "Uncommon", color: "§a", cap: dailyCapFor(15) },
    { max: 30, name: "Rare", color: "§b", cap: dailyCapFor(30) },
    { max: Infinity, name: "Boss", color: "§c", cap: dailyCapFor(999) },
];

function tierFor(value) {
    return TIER_LABELS.find(t => value <= t.max);
}

export function showCombatRewards(player, onBack) {
    const streak = getStreak(player);
    const multiplier = streakMultiplier(streak);
    const nextMultiplier = streakMultiplier(streak + 1);
    const atCap = multiplier >= STREAK_BONUS_CAP;

    let body = "";
    body += `§7Current no-death streak: §f${streak} kills §7-> §e${multiplier.toFixed(2)}x§7 payout multiplier\n`;
    body += atCap
        ? `§7You're at the max §e${STREAK_BONUS_CAP}x§7 multiplier. Dying resets your streak to 0.\n`
        : `§7Next kill: §e${nextMultiplier.toFixed(2)}x§7. Dying resets your streak to 0.\n`;
    body += `\n§c§lPvP:§r §7Kill a player to take up to §c${PVP_STEAL_AMOUNT} ZMC§7 from their wallet (can't take more than they have). Each player can only be robbed §c${PVP_DAILY_VICTIM_CAP}§7 times per day - after that, killing them again pays nothing.\n`;
    body += `\n§7All daily caps below reset in §f${formatResetCountdown()}\n`;

    // Group every entry in the reward table by tier, sorted highest payout
    // first within each tier so the "best" targets are easy to spot.
    const entries = Object.entries(KILL_REWARDS)
        .map(([id, value]) => ({ id, value, tier: tierFor(value) }));

    for (const tierDef of TIER_LABELS) {
        const inTier = entries.filter(e => e.tier === tierDef).sort((a, b) => b.value - a.value);
        if (inTier.length === 0) continue;
        body += `\n${tierDef.color}§l${tierDef.name} §7(cap ${tierDef.cap}/day each)§r\n`;
        for (const e of inTier) {
            const today = getKillsToday(player, e.id);
            const capped = today >= tierDef.cap;
            const countTag = capped ? "§c(maxed)" : `§7(${today}/${tierDef.cap})`;
            body += `${tierDef.color}${formatMobName(e.id)}§r §6${e.value} ZMC§r ${countTag}\n`;
        }
    }

    new ActionFormData()
        .title("§l§4Combat Rewards")
        .body(body)
        .button("§lBack")
        .show(player).then(() => onBack && onBack(player))
        .catch(e => console.warn("[Shop] combat rewards menu error: " + e));
}
