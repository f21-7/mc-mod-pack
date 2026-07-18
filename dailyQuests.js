// Daily Quests + Login Streak. Two lightweight retention systems that ride
// on the same Central-Time day boundary every other daily-cap system in the
// addon already uses (see dailyReset.js), so everything resets together at
// one predictable time instead of on a rolling 24h timer per player.
//
// Login Streak: reward for opening the world today, bigger the more
// consecutive days in a row. Breaks (a day skipped) drop it back to day 1.
// Daily Quests: 3 quests, same for every player each day (deterministically
// picked from QUEST_POOL by the day number), progress tracked per-player.
// Other files call incrementQuestProgress() from their existing event
// handlers - this file doesn't listen for anything itself except spawn.

import { world, system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { addMoney } from "./money";
import { dayNumber, formatResetCountdown } from "./dailyReset";
import { grantFreeCrateOpen } from "./crateVouchers";

const STREAK_KEY = "zc_login_streak";
const QUEST_KEY = "zc_daily_quests";

/* ================= LOGIN STREAK ================= */

// Day 7 also grants a free crate voucher on top of the ZMC - the cycle then
// loops back to day 1 rather than growing forever, so it stays a steady
// "log in today" habit instead of a race to some huge one-time payout.
const STREAK_REWARDS = [30, 40, 55, 75, 100, 140, 250];

function loadStreakState(player) {
    try {
        const raw = player.getDynamicProperty(STREAK_KEY);
        if (!raw) return { lastDay: -1, streak: 0 };
        const parsed = JSON.parse(raw);
        return {
            lastDay: typeof parsed.lastDay === "number" ? parsed.lastDay : -1,
            streak: typeof parsed.streak === "number" ? parsed.streak : 0
        };
    } catch (e) {
        return { lastDay: -1, streak: 0 };
    }
}

function saveStreakState(player, state) {
    try {
        player.setDynamicProperty(STREAK_KEY, JSON.stringify(state));
    } catch (e) {
        console.warn("[Shop] failed to save login streak: " + e);
    }
}

// Called once per real login (not respawns). Returns null if this day was
// already claimed (e.g. re-joining the same session), otherwise the reward
// info to show the player.
function recordLogin(player) {
    const today = dayNumber();
    const state = loadStreakState(player);

    if (state.lastDay === today) return null; // already logged in today

    const streak = (state.lastDay === today - 1) ? state.streak + 1 : 1;
    const cycleIndex = (streak - 1) % STREAK_REWARDS.length;
    const reward = STREAK_REWARDS[cycleIndex];
    const bonusCrate = cycleIndex === STREAK_REWARDS.length - 1;

    saveStreakState(player, { lastDay: today, streak });
    addMoney(player, reward);
    if (bonusCrate) grantFreeCrateOpen(player, 1);

    return { streak, reward, bonusCrate };
}

try {
    world.afterEvents.playerSpawn.subscribe(event => {
        if (!event.initialSpawn) return;
        const { player } = event;
        // Small delay so this doesn't fight with the join-screen/other
        // spawn-time messages for the player's attention.
        system.runTimeout(() => {
            try {
                const result = recordLogin(player);
                if (!result) return;
                const crateTag = result.bonusCrate ? " §7+ §dFree Crate Voucher!" : "";
                player.sendMessage(`§a§lDaily Login §r§a- Day ${result.streak}: §6+${result.reward} ZMC${crateTag}`);
                player.playSound("random.levelup");
            } catch (e) {
                console.warn("[Shop] login streak error: " + e);
            }
        }, 60); // ~3 seconds after spawn
    });
} catch (e) {
    console.warn("[Shop] login streak spawn hook failed to register: " + e);
}

export function getLoginStreak(player) {
    return loadStreakState(player).streak;
}

/* ================= DAILY QUESTS ================= */

// type must match what callers pass to incrementQuestProgress() elsewhere
// in the addon (invshop.js for "sell", passiveIncome.js for "mine"/"farm",
// killRewards.js for "kill", both sell sites for "earn").
const QUEST_POOL = [
    { id: "sell_small", type: "sell", desc: "Sell 15 items", target: 15, reward: 40 },
    { id: "sell_big", type: "sell", desc: "Sell 40 items", target: 40, reward: 100 },
    { id: "mine_small", type: "mine", desc: "Mine 30 blocks", target: 30, reward: 35 },
    { id: "mine_big", type: "mine", desc: "Mine 80 blocks", target: 80, reward: 90 },
    { id: "kill_small", type: "kill", desc: "Defeat 10 mobs", target: 10, reward: 50 },
    { id: "kill_big", type: "kill", desc: "Defeat 25 mobs", target: 25, reward: 120 },
    { id: "farm_small", type: "farm", desc: "Harvest 20 crops", target: 20, reward: 30 },
    { id: "earn_small", type: "earn", desc: "Earn 200 ZMC", target: 200, reward: 60 },
    { id: "earn_big", type: "earn", desc: "Earn 500 ZMC", target: 500, reward: 130 }
];

// Deterministic PRNG (mulberry32) seeded off the day number, so every
// player gets the exact same 3 quests on the exact same day without any
// server-wide storage needed to keep them in sync.
function mulberry32(seed) {
    return function () {
        seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function getTodaysQuestDefs() {
    const today = dayNumber();
    const rng = mulberry32(today);
    const pool = [...QUEST_POOL];
    // Fisher-Yates using the seeded RNG so the shuffle (and therefore the
    // 3 quests picked) is identical for every player calling this today.
    for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, 3);
}

function loadQuestState(player) {
    const today = dayNumber();
    try {
        const raw = player.getDynamicProperty(QUEST_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && parsed.day === today) {
            return { day: today, progress: parsed.progress || {}, claimed: parsed.claimed || [] };
        }
    } catch (e) {
        // fall through to a fresh state below
    }
    return { day: today, progress: {}, claimed: [] };
}

function saveQuestState(player, state) {
    try {
        player.setDynamicProperty(QUEST_KEY, JSON.stringify(state));
    } catch (e) {
        console.warn("[Shop] failed to save daily quest progress: " + e);
    }
}

// Call from anywhere gameplay happens that should count toward a quest -
// e.g. incrementQuestProgress(player, "sell", 3) after selling 3 items.
// Silently no-ops if none of today's 3 quests care about this type.
export function incrementQuestProgress(player, type, amount = 1) {
    if (amount <= 0) return;
    try {
        const todays = getTodaysQuestDefs();
        const matching = todays.filter(q => q.type === type);
        if (matching.length === 0) return;

        const state = loadQuestState(player);
        let anyCompleted = false;

        for (const def of matching) {
            if (state.claimed.includes(def.id)) continue;
            const current = state.progress[def.id] || 0;
            if (current >= def.target) continue;
            const updated = Math.min(def.target, current + amount);
            state.progress[def.id] = updated;
            if (updated >= def.target && current < def.target) anyCompleted = true;
        }

        saveQuestState(player, state);

        if (anyCompleted) {
            player.sendMessage("§b§lDaily Quest complete! §r§bCheck the Daily Quests menu to claim your reward.");
            player.playSound("random.orb");
        }
    } catch (e) {
        console.warn("[Shop] quest progress error: " + e);
    }
}

// Returns [{ def, progress, complete, claimed }] for today's 3 quests.
export function getQuestStatus(player) {
    const todays = getTodaysQuestDefs();
    const state = loadQuestState(player);
    return todays.map(def => {
        const progress = state.progress[def.id] || 0;
        return {
            def,
            progress,
            complete: progress >= def.target,
            claimed: state.claimed.includes(def.id)
        };
    });
}

// Returns how many of today's quests are complete but not yet claimed - fed
// into the main menu button as a badge, same pattern as the mailbox badge.
export function getUnclaimedQuestCount(player) {
    return getQuestStatus(player).filter(q => q.complete && !q.claimed).length;
}

function claimQuest(player, questId) {
    const state = loadQuestState(player);
    if (state.claimed.includes(questId)) return 0;
    const def = QUEST_POOL.find(q => q.id === questId);
    if (!def) return 0;
    const progress = state.progress[questId] || 0;
    if (progress < def.target) return 0;

    state.claimed.push(questId);
    saveQuestState(player, state);
    addMoney(player, def.reward);
    return def.reward;
}

export function showDailyQuestsMenu(player, onBack) {
    const status = getQuestStatus(player);
    const streak = getLoginStreak(player);

    const form = new ActionFormData()
        .title("§l§bDaily Quests")
        .body(`§7Login streak: §f${streak} day${streak === 1 ? "" : "s"}§r\n§7Resets in §f${formatResetCountdown()}§r\n§7§m                                  §r`);

    for (const q of status) {
        const bar = `${q.progress}/${q.def.target}`;
        let label;
        if (q.claimed) {
            label = `§8✔ ${q.def.desc} §7(claimed)`;
        } else if (q.complete) {
            label = `§a§l★ ${q.def.desc} §r§a- Claim §6${q.def.reward} ZMC§r §7(${bar})`;
        } else {
            label = `§f${q.def.desc} §7(${bar}) §7- §6${q.def.reward} ZMC`;
        }
        form.button(label, q.complete && !q.claimed ? "textures/items/totem.png" : "textures/ui/icon_book_writable");
    }
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return onBack ? onBack(player) : undefined;
        if (r.selection === status.length) return onBack ? onBack(player) : undefined;

        const chosen = status[r.selection];
        if (chosen.complete && !chosen.claimed) {
            const reward = claimQuest(player, chosen.def.id);
            if (reward > 0) {
                player.sendMessage(`§aClaimed §f${chosen.def.desc} §a- §6+${reward} ZMC`);
                player.playSound("random.levelup");
            }
        }
        showDailyQuestsMenu(player, onBack);
    }).catch(e => console.warn("[Shop] daily quests menu error: " + e));
}
