// Shared currency helpers. Everything in the addon reads/writes money through
// this file so there is exactly one source of truth (fixes the old bug where
// invshop.js and edit.js could disagree on a player's balance).

import { world, system } from "@minecraft/server";
import { dayNumber, formatResetCountdown } from "./dailyReset";

export const CURRENCY_OBJECTIVE = "zmc";
export const WEEKLY_OBJECTIVE = "zmcw"; // gross earnings this week, used for weekly leaderboard rewards
export const KILLSTREAK_OBJECTIVE = "zmcks"; // best no-death kill streak recorded this week
export const PLAYTIME_OBJECTIVE = "zmcpt"; // total minutes played, all-time
export const DEATHS_OBJECTIVE = "zmcdeaths"; // total deaths, all-time
export const BANK_OBJECTIVE = "zmcbank"; // money stored in the bank, earns interest - separate from wallet (zmc)
export const KILLS_OBJECTIVE = "zmckills"; // total mob kills, all-time (profile/achievement stat)
export const BLOCKS_OBJECTIVE = "zmcblocks"; // total blocks mined, all-time (profile/achievement stat)
export const FISH_OBJECTIVE = "zmcfish"; // total fish caught, all-time (profile/achievement stat)
export const CROPS_OBJECTIVE = "zmccrops"; // total crops harvested, all-time (profile/achievement stat)

/* ================= NAME CACHE ================= */
// ScoreboardIdentity.displayName is only reliable while the game can resolve
// that identity live. Once a player has been offline for a while, some
// clients fall back to showing a raw identity id ("Player-183ab7f2" style)
// instead of their gamertag on leaderboards/menus. To avoid that we keep our
// own id -> name map, refreshed every time a player is actually online, and
// prefer it everywhere we'd otherwise print participant.displayName.
const NAME_CACHE_KEY = "zc_name_cache";
let nameCache = null;

function loadNameCache() {
    if (nameCache) return nameCache;
    try {
        const raw = world.getDynamicProperty(NAME_CACHE_KEY);
        nameCache = raw ? JSON.parse(raw) : {};
    } catch (e) {
        nameCache = {};
    }
    return nameCache;
}

function saveNameCache() {
    try {
        world.setDynamicProperty(NAME_CACHE_KEY, JSON.stringify(nameCache || {}));
    } catch (e) {
        console.warn("[Shop] failed to save name cache: " + e);
    }
}

// Call for any online player whose name we want remembered for later, offline
// lookups. Cheap no-op if nothing changed.
export function cachePlayerName(player) {
    try {
        const id = player.scoreboardIdentity && player.scoreboardIdentity.id;
        if (id === undefined || id === null) return;
        const cache = loadNameCache();
        if (cache[id] !== player.name) {
            cache[id] = player.name;
            saveNameCache();
        }
    } catch (e) {
        // non-fatal, worst case that player's name just isn't cached yet
    }
}

// Prefer our own cache (keyed by the identity's stable id) over
// participant.displayName, since the cache stays correct for offline
// players while displayName can degrade to a placeholder.
export function resolveDisplayName(participant) {
    if (!participant) return null;
    const cache = loadNameCache();
    const cached = cache[participant.id];
    if (cached) return cached;
    return participant.displayName || null;
}

// Refresh the cache for everyone currently online. Cheap to call often since
// cachePlayerName no-ops when nothing changed.
try {
    world.afterEvents.playerSpawn.subscribe(e => {
        cachePlayerName(e.player);
    });
} catch (err) {
    console.warn("[Shop] name cache spawn hook failed to register: " + err);
}

// Finds the ScoreboardIdentity for a player name, using the cache first (so
// it still works for players who've degraded to a placeholder displayName)
// and falling back to a live displayName match. Case-insensitive so a typo
// in capitalization (e.g. an admin typing "steve" instead of "Steve") doesn't
// silently fail to find someone who very much does exist.
export function findParticipantByName(obj, name) {
    if (!obj || !name) return null;
    const target = name.trim().toLowerCase();
    for (const participant of obj.getParticipants()) {
        const resolved = resolveDisplayName(participant);
        if (resolved && resolved.toLowerCase() === target) return participant;
    }
    return null;
}

export function getMoneyObjective() {
    let obj = world.scoreboard.getObjective(CURRENCY_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(CURRENCY_OBJECTIVE, "ZMC");
    }
    return obj;
}

export function getWeeklyObjective() {
    let obj = world.scoreboard.getObjective(WEEKLY_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(WEEKLY_OBJECTIVE, "ZMC (week)");
    }
    return obj;
}

export function getKillStreakObjective() {
    let obj = world.scoreboard.getObjective(KILLSTREAK_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(KILLSTREAK_OBJECTIVE, "Kill Streak");
    }
    return obj;
}

export function getPlaytimeObjective() {
    let obj = world.scoreboard.getObjective(PLAYTIME_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(PLAYTIME_OBJECTIVE, "Minutes Played");
    }
    return obj;
}

export function getDeathsObjective() {
    let obj = world.scoreboard.getObjective(DEATHS_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(DEATHS_OBJECTIVE, "Deaths");
    }
    return obj;
}

export function getBankObjective() {
    let obj = world.scoreboard.getObjective(BANK_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(BANK_OBJECTIVE, "Bank");
    }
    return obj;
}

export function getKillsObjective() {
    let obj = world.scoreboard.getObjective(KILLS_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(KILLS_OBJECTIVE, "Kills");
    }
    return obj;
}

export function getBlocksObjective() {
    let obj = world.scoreboard.getObjective(BLOCKS_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(BLOCKS_OBJECTIVE, "Blocks Mined");
    }
    return obj;
}

export function getFishObjective() {
    let obj = world.scoreboard.getObjective(FISH_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(FISH_OBJECTIVE, "Fish Caught");
    }
    return obj;
}

export function getCropsObjective() {
    let obj = world.scoreboard.getObjective(CROPS_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(CROPS_OBJECTIVE, "Crops Harvested");
    }
    return obj;
}

export function getMoney(player) {
    try {
        const obj = getMoneyObjective();
        const score = obj.getScore(player);
        return typeof score === "number" ? score : 0;
    } catch (e) {
        return 0;
    }
}

export function getWeeklyScore(player) {
    try {
        const obj = getWeeklyObjective();
        const score = obj.getScore(player);
        return typeof score === "number" ? score : 0;
    } catch (e) {
        return 0;
    }
}

export function setMoney(player, amount) {
    const obj = getMoneyObjective();
    const safe = Math.max(0, Math.floor(amount));
    try {
        obj.setScore(player, safe);
    } catch (e) {
        console.warn(`[Shop] setMoney failed for ${player && player.name}: ` + e);
    }
    return safe;
}

// Tracks gross ZMC earned this week (sales, kill rewards, quest/daily bonuses).
// Spending money via removeMoney does NOT reduce this - it's meant to reward
// top earners, not punish spenders, when the weekly leaderboard resets.
function bumpWeekly(player, amount) {
    try {
        const obj = getWeeklyObjective();
        const current = getWeeklyScore(player);
        obj.setScore(player, Math.max(0, Math.floor(current + amount)));
    } catch (e) {
        // non-fatal, weekly tracking is a bonus feature
    }
}

/* ================= GLOBAL DAILY EARN CAP ================= */
// A hard ceiling on TOTAL ZMC gained per player per day, across every
// income source at once - dungeon, mining/selling, kill rewards, quests,
// gifts received, everything that flows through addMoney(). This sits on
// top of (not instead of) the per-system caps already in place (dungeon's
// 30k/day, the block-sell cap's 30k/5k, the rare-item sell cap, etc.) -
// those stop any single system from being the exploit, this stops someone
// from just stacking several systems back-to-back past a reasonable daily
// total.
const DAILY_EARN_CAP = 50_000;

function loadDailyEarnState(player) {
    try {
        const raw = player.getDynamicProperty("zc_dailyearn");
        const state = raw ? JSON.parse(raw) : null;
        if (state && state.day === dayNumber()) return state;
    } catch (e) {
        // fall through to a fresh state
    }
    return { day: dayNumber(), total: 0, notified: false };
}

function saveDailyEarnState(player, state) {
    try {
        player.setDynamicProperty("zc_dailyearn", JSON.stringify(state));
    } catch (e) {
        // non-fatal, worst case the cap just doesn't stick this one time
    }
}

export function getDailyEarnedTotal(player) {
    return loadDailyEarnState(player).total;
}

export function dailyEarnCap() {
    return DAILY_EARN_CAP;
}

// Adds money without counting it toward weekly gross earnings OR the daily
// earn cap - for returning a player's OWN previously-held ZMC (a declined/
// expired gift, a PvP wager refunded on a draw, a Dungeon stake refunded
// because no instance was free, etc.). None of that is new income, so it
// shouldn't be throttled by, or eat into, the same daily cap that limits
// actual earning - a refund silently vanishing because the player already
// hit their cap grinding earlier that day would just feel like a bug.
export function refundMoney(player, amount) {
    if (amount <= 0) return getMoney(player);
    return setMoney(player, getMoney(player) + Math.floor(amount));
}

export function addMoney(player, amount) {
    if (amount <= 0) return getMoney(player);
    const whole = Math.floor(amount);

    const state = loadDailyEarnState(player);
    const remaining = Math.max(0, DAILY_EARN_CAP - state.total);
    const allowed = Math.min(whole, remaining);

    if (allowed > 0) {
        state.total += allowed;
        bumpWeekly(player, allowed);
    }

    // Only fires the first time a player crosses the cap each day, so it
    // doesn't spam a message on every single blocked mining tick afterward.
    if (allowed < whole && !state.notified) {
        state.notified = true;
        try {
            player.sendMessage(`§eDaily earning cap reached (§6${DAILY_EARN_CAP} ZMC§e) - resets in ${formatResetCountdown()}.`);
        } catch (e) {}
    }

    saveDailyEarnState(player, state);
    return setMoney(player, getMoney(player) + allowed);
}

export function removeMoney(player, amount) {
    if (amount <= 0) return getMoney(player);
    return setMoney(player, getMoney(player) - Math.floor(amount));
}

export function hasMoney(player, amount) {
    return getMoney(player) >= amount;
}

// Returns [{ name, score }] sorted highest -> lowest, real players only.
export function getLeaderboard(limit = 10) {
    const obj = getMoneyObjective();
    if (!obj) return [];
    const rows = [];
    for (const participant of obj.getParticipants()) {
        const name = resolveDisplayName(participant);
        if (!name) continue;
        const score = obj.getScore(participant);
        if (typeof score !== "number") continue;
        rows.push({ name, score });
    }
    rows.sort((a, b) => b.score - a.score);
    return rows.slice(0, limit);
}

// Same shape as getLeaderboard but sourced from the weekly-earnings objective.
export function getWeeklyLeaderboard(limit = 10) {
    const obj = getWeeklyObjective();
    if (!obj) return [];
    const rows = [];
    for (const participant of obj.getParticipants()) {
        const name = resolveDisplayName(participant);
        if (!name) continue;
        const score = obj.getScore(participant);
        if (typeof score !== "number") continue;
        rows.push({ name, score });
    }
    rows.sort((a, b) => b.score - a.score);
    return rows.slice(0, limit);
}

// Generic reader shared by the streak/playtime/deaths boards below - they're
// all just "objective -> sorted [{name, score}]" like the two boards above.
function readLeaderboard(obj, limit) {
    if (!obj) return [];
    const rows = [];
    for (const participant of obj.getParticipants()) {
        const name = resolveDisplayName(participant);
        if (!name) continue;
        const score = obj.getScore(participant);
        if (typeof score !== "number") continue;
        rows.push({ name, score });
    }
    rows.sort((a, b) => b.score - a.score);
    return rows.slice(0, limit);
}

export function getKillStreakLeaderboard(limit = 10) {
    return readLeaderboard(getKillStreakObjective(), limit);
}

export function getPlaytimeLeaderboard(limit = 10) {
    return readLeaderboard(getPlaytimeObjective(), limit);
}

export function getDeathsLeaderboard(limit = 10) {
    return readLeaderboard(getDeathsObjective(), limit);
}

export function getKillsLeaderboard(limit = 10) {
    return readLeaderboard(getKillsObjective(), limit);
}

export function getBlocksLeaderboard(limit = 10) {
    return readLeaderboard(getBlocksObjective(), limit);
}

export function getFishLeaderboard(limit = 10) {
    return readLeaderboard(getFishObjective(), limit);
}

export function getBankLeaderboard(limit = 10) {
    return readLeaderboard(getBankObjective(), limit);
}

// "Net worth" = wallet + bank. This is what the richest-players leaderboard
// should actually rank by, since money sitting in the bank still belongs to
// the player - ranking by wallet alone would unfairly hide bank savers.
export function getNetWorthLeaderboard(limit = 10) {
    const moneyObj = getMoneyObjective();
    const bankObj = getBankObjective();
    const rows = new Map();
    for (const participant of moneyObj.getParticipants()) {
        const name = resolveDisplayName(participant);
        if (!name) continue;
        const score = moneyObj.getScore(participant);
        if (typeof score !== "number") continue;
        rows.set(name, score);
    }
    for (const participant of bankObj.getParticipants()) {
        const name = resolveDisplayName(participant);
        if (!name) continue;
        const score = bankObj.getScore(participant);
        if (typeof score !== "number") continue;
        rows.set(name, (rows.get(name) || 0) + score);
    }
    const out = Array.from(rows.entries()).map(([name, score]) => ({ name, score }));
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
}

// Only overwrites the record if the new streak actually beats the player's
// current one - killRewards.js calls this on every kill, not just PBs.
export function recordKillStreakIfHigher(player, streak) {
    try {
        const obj = getKillStreakObjective();
        const current = obj.getScore(player) ?? 0;
        if (streak > current) {
            obj.setScore(player, streak);
        }
    } catch (e) {
        // non-fatal, leaderboard tracking is a bonus feature
    }
}

// Generic "read a score off any of the stat objectives above" helper - used
// by achievements.js/profile.js so they don't need their own copy per stat.
export function getStat(objective, player) {
    try {
        const score = objective.getScore(player);
        return typeof score === "number" ? score : 0;
    } catch (e) {
        return 0;
    }
}

function bumpStat(objective, player, amount) {
    try {
        const current = getStat(objective, player);
        objective.setScore(player, current + amount);
        return current + amount;
    } catch (e) {
        return 0;
    }
}

export function incrementKills(player, amount = 1) {
    return bumpStat(getKillsObjective(), player, amount);
}

export function incrementBlocksMined(player, amount = 1) {
    return bumpStat(getBlocksObjective(), player, amount);
}

export function incrementFishCaught(player, amount = 1) {
    return bumpStat(getFishObjective(), player, amount);
}

export function incrementCropsHarvested(player, amount = 1) {
    return bumpStat(getCropsObjective(), player, amount);
}

export function getKills(player) { return getStat(getKillsObjective(), player); }
export function getBlocksMined(player) { return getStat(getBlocksObjective(), player); }
export function getFishCaught(player) { return getStat(getFishObjective(), player); }
export function getCropsHarvested(player) { return getStat(getCropsObjective(), player); }

/* ================= BANK (separate stash, earns interest) ================= */
// Kept as its own scoreboard objective, deliberately separate from the wallet
// (zmc) - money sitting in the bank is what interest.js/bank ticker grows,
// and it can't be spent at the shop directly until withdrawn back to zmc.

export function getBankBalance(player) {
    return getStat(getBankObjective(), player);
}

export function setBankBalance(player, amount) {
    const obj = getBankObjective();
    const safe = Math.max(0, Math.floor(amount));
    try {
        obj.setScore(player, safe);
    } catch (e) {
        console.warn(`[Shop] setBankBalance failed for ${player && player.name}: ` + e);
    }
    return safe;
}

// Moves ZMC from wallet -> bank. Returns true on success, false if the
// player doesn't have that much in their wallet.
export function depositToBank(player, amount) {
    const whole = Math.floor(amount);
    if (whole <= 0) return false;
    if (getMoney(player) < whole) return false;
    removeMoney(player, whole);
    setBankBalance(player, getBankBalance(player) + whole);
    return true;
}

// Moves ZMC from bank -> wallet. Returns true on success, false if the
// player doesn't have that much banked.
export function withdrawFromBank(player, amount) {
    const whole = Math.floor(amount);
    if (whole <= 0) return false;
    if (getBankBalance(player) < whole) return false;
    setBankBalance(player, getBankBalance(player) - whole);
    addMoneyNoWeekly(player, whole);
    return true;
}

// Adds money without counting it toward weekly gross earnings - withdrawing
// your own banked money isn't "earning" for the weekly leaderboard's sake,
// it was already counted (or exempted) when it first entered the bank.
function addMoneyNoWeekly(player, amount) {
    if (amount <= 0) return getMoney(player);
    return setMoney(player, getMoney(player) + Math.floor(amount));
}

export function incrementDeaths(player) {
    try {
        const obj = getDeathsObjective();
        const current = obj.getScore(player) ?? 0;
        obj.setScore(player, current + 1);
    } catch (e) {
        // non-fatal
    }
}

export function addPlaytimeMinutes(player, minutes) {
    try {
        const obj = getPlaytimeObjective();
        const current = obj.getScore(player) ?? 0;
        obj.setScore(player, current + minutes);
    } catch (e) {
        // non-fatal
    }
}

// Zeroes out the weekly kill-streak board so the bonus is a fresh competition
// every week instead of the same player holding #1 forever once they hit it.
export function resetKillStreakBoard() {
    const obj = getKillStreakObjective();
    if (!obj) return;
    for (const participant of obj.getParticipants()) {
        try {
            world.scoreboard.removeParticipant(participant);
        } catch (e) {
            // ignore
        }
    }
}

// Ticks up every online player's all-time playtime once a minute. Runs off
// the same stable @minecraft/server tick system everything else here uses.
const PLAYTIME_TICK_INTERVAL = 1200; // ~1 minute
export function startPlaytimeTracker() {
    system.runInterval(() => {
        try {
            for (const player of world.getAllPlayers()) {
                addPlaytimeMinutes(player, 1);
            }
        } catch (e) {
            console.warn("[Shop] playtime tracker error: " + e);
        }
    }, PLAYTIME_TICK_INTERVAL);
}

// Zeroes out everyone's weekly score. Called by weekly.js after payouts.
export function resetWeekly() {
    const obj = getWeeklyObjective();
    if (!obj) return;
    for (const participant of obj.getParticipants()) {
        try {
            world.scoreboard.removeParticipant(participant);
        } catch (e) {
            // ignore
        }
    }
}
