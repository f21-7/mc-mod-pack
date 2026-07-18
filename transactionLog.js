// Records high-value trades so admins can spot exploited/duped ZMC instead of
// finding out only when someone's balance looks suspicious weeks later. Kept
// as a single bounded world dynamic property - oldest entries drop off once
// the log is full so this can never grow without limit.

import { world } from "@minecraft/server";

const LOG_KEY = "zc_txlog";
const MAX_ENTRIES = 500; // raised from 150 now that every trade is logged, not just >=500 ZMC ones

const BIG_LOG_KEY = "zc_bigtxlog";
const BIG_LOG_MAX_ENTRIES = 200;
// Separate, smaller log that only ever holds notably large trades, so a big
// purchase/sale from days ago doesn't get pushed out of view by a flood of
// routine small ones in the general log above.
export const BIG_TRADE_THRESHOLD = 5000;

function loadLog() {
    try {
        const raw = world.getDynamicProperty(LOG_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveLog(entries) {
    try {
        world.setDynamicProperty(LOG_KEY, JSON.stringify(entries));
    } catch (e) {
        console.warn("[Shop] failed to save transaction log: " + e);
    }
}

function loadBigLog() {
    try {
        const raw = world.getDynamicProperty(BIG_LOG_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveBigLog(entries) {
    try {
        world.setDynamicProperty(BIG_LOG_KEY, JSON.stringify(entries));
    } catch (e) {
        console.warn("[Shop] failed to save big-trade log: " + e);
    }
}

// type: "buy" | "sell" | "market" | "auction" | "admin" | "flag" | "event"
// Every buy/sell (and every admin action, anti-cheat flag, and system
// event) is logged here now - no minimum amount filter. Anything at or
// above BIG_TRADE_THRESHOLD for a buy/sell/market/auction trade also gets
// mirrored into the separate big-trade log below.
export function logTransaction(type, playerName, detail, amount) {
    try {
        const entries = loadLog();
        entries.push({ t: Date.now(), type, player: playerName, detail, amount });
        while (entries.length > MAX_ENTRIES) entries.shift();
        saveLog(entries);
    } catch (e) {
        // logging is a bonus feature, never worth breaking a trade over
    }

    const isTrade = type === "buy" || type === "sell" || type === "market" || type === "auction";
    if (!isTrade || amount < BIG_TRADE_THRESHOLD) return;
    try {
        const bigEntries = loadBigLog();
        bigEntries.push({ t: Date.now(), type, player: playerName, detail, amount });
        while (bigEntries.length > BIG_LOG_MAX_ENTRIES) bigEntries.shift();
        saveBigLog(bigEntries);
    } catch (e) {
        // non-fatal
    }
}

// Returns the most recent `limit` entries, newest first.
export function getRecentTransactions(limit = 20) {
    const entries = loadLog();
    return entries.slice(-limit).reverse();
}

// Returns the most recent `limit` big-trade-only entries (buy/sell/market/
// auction at or above BIG_TRADE_THRESHOLD ZMC), newest first.
export function getRecentBigTransactions(limit = 20) {
    const entries = loadBigLog();
    return entries.slice(-limit).reverse();
}

// Returns the most recent `limit` logged entries for one specific player,
// newest first. Used by the admin-facing "History" tab on a player's profile
// so a report ("so-and-so seems to have too much money") can be checked
// against that player's own logged activity instead of scrolling the entire
// server-wide log looking for their name.
export function getPlayerTransactions(playerName, limit = 20) {
    if (!playerName) return [];
    const target = playerName.trim().toLowerCase();
    const entries = loadLog().filter(e => e.player && e.player.toLowerCase() === target);
    return entries.slice(-limit).reverse();
}
