// Every 7 real-world days, the top 3 weekly earners (tracked via the zmcw
// objective in money.js) get a bonus payout and the weekly board resets.
// Works even for offline players since we write straight to the scoreboard
// objective using their ScoreboardIdentity instead of requiring a live Player.

import { world, system } from "@minecraft/server";
import { getMoneyObjective, getWeeklyLeaderboard, resetWeekly, getKillStreakLeaderboard, resetKillStreakBoard, findParticipantByName } from "./money";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_TICKS = 6000; // ~5 minutes
const REWARDS = [1000, 500, 250]; // 1st, 2nd, 3rd
const STREAK_REWARD = 300; // bonus for the best no-death kill streak of the week

function currentWeekNumber() {
    return Math.floor(Date.now() / WEEK_MS);
}

function getStoredWeek() {
    const raw = world.getDynamicProperty("zc_week_num");
    return typeof raw === "number" ? raw : null;
}

function payoutAndReset() {
    const top = getWeeklyLeaderboard(3);
    if (top.length > 0) {
        const obj = getMoneyObjective();
        const lines = [];
        top.forEach((row, idx) => {
            const reward = REWARDS[idx] ?? 0;
            if (reward <= 0) return;
            // Find the matching ScoreboardIdentity so this works for offline players too.
            const identity = findParticipantByName(obj, row.name);
            if (!identity) return;
            const current = obj.getScore(identity) ?? 0;
            obj.setScore(identity, current + reward);
            lines.push(`§7  ${idx + 1}. §f${row.name} §7- §6+${reward} ZMC`);
        });

        if (lines.length > 0) {
            world.sendMessage(`§l§6Weekly Top Earners!§r\n${lines.join("\n")}\n§7(based on ZMC earned this week)`);
        }
    }

    // Best no-death kill streak of the week gets a one-time bonus, then the
    // board resets so it's a fresh race every week instead of one player
    // holding #1 forever.
    const bestStreak = getKillStreakLeaderboard(1);
    if (bestStreak.length > 0 && bestStreak[0].score > 0) {
        const obj = getMoneyObjective();
        const identity = findParticipantByName(obj, bestStreak[0].name);
        if (identity) {
            const current = obj.getScore(identity) ?? 0;
            obj.setScore(identity, current + STREAK_REWARD);
            world.sendMessage(`§l§bWeekly Kill Streak Champion!§r\n§7  §f${bestStreak[0].name} §7- ${bestStreak[0].score} kill streak §7- §6+${STREAK_REWARD} ZMC`);
        }
    }
    resetKillStreakBoard();

    resetWeekly();
    world.setDynamicProperty("zc_week_num", currentWeekNumber());
}

export function startWeeklyTicker() {
    system.runInterval(() => {
        try {
            const stored = getStoredWeek();
            const nowWeek = currentWeekNumber();
            if (stored === null) {
                // First run ever - just record the current week, nothing to pay out yet.
                world.setDynamicProperty("zc_week_num", nowWeek);
                return;
            }
            if (nowWeek !== stored) {
                payoutAndReset();
            }
        } catch (e) {
            console.warn("[Shop] weekly payout error: " + e);
        }
    }, CHECK_INTERVAL_TICKS);
}
