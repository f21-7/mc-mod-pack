// Dedicated event history + stats, separate from the general transaction log
// (transactionLog.js already records a one-line entry for every event start/
// claim, but it's mixed in with every buy/sell in the server, which makes it
// hard for an admin to answer "what has the event system actually done?" at
// a glance). This module keeps a short rolling history plus running counters,
// purely for the admin Event Control panel - nothing here affects gameplay.

import { world } from "@minecraft/server";

const HISTORY_KEY = "zc_event_history";
const STATS_KEY = "zc_event_stats";
const HISTORY_LIMIT = 40;

function loadHistory() {
    try {
        const raw = world.getDynamicProperty(HISTORY_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveHistory(list) {
    try {
        world.setDynamicProperty(HISTORY_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save event history: " + e);
    }
}

function loadStats() {
    try {
        const raw = world.getDynamicProperty(STATS_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function saveStats(stats) {
    try {
        world.setDynamicProperty(STATS_KEY, JSON.stringify(stats));
    } catch (e) {
        console.warn("[Shop] failed to save event stats: " + e);
    }
}

// action: "started" | "ended" | "force-ended" | "claimed"
// source: "auto" or "admin:<name>"
export function recordEvent(typeKey, action, source, detail) {
    const history = loadHistory();
    history.unshift({ typeKey, action, source, detail: detail || "", at: Date.now() });
    if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
    saveHistory(history);

    if (action === "started") {
        const stats = loadStats();
        if (!stats[typeKey]) stats[typeKey] = { auto: 0, admin: 0, claimed: 0 };
        if (source === "auto") stats[typeKey].auto += 1;
        else stats[typeKey].admin += 1;
        saveStats(stats);
    } else if (action === "claimed") {
        const stats = loadStats();
        if (!stats[typeKey]) stats[typeKey] = { auto: 0, admin: 0, claimed: 0 };
        stats[typeKey].claimed += 1;
        saveStats(stats);
    }
}

export function getEventHistory(limit) {
    const history = loadHistory();
    return typeof limit === "number" ? history.slice(0, limit) : history;
}

export function getEventStats() {
    return loadStats();
}
