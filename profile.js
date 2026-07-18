// Player profile card - shown when tapping a name on the leaderboard (or via
// the "Search Player" button). Pulls every stat tracked across the addon
// into one screen: money, playtime, kills, deaths, blocks mined, crops
// harvested, fish caught, kill streaks, and unlocked achievements.
//
// Note: the bank system (money.js depositToBank/withdrawFromBank) has no
// player-facing menu anywhere in the addon, so it's always 0 for every
// player - it was dropped from this card since a permanently-zero "Banked"
// line is just confusing. Wallet is the only balance that ever actually
// moves, so it's the only one shown.

import { world } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import {
    getMoney, getKills, getDeathsObjective, getStat,
    getBlocksMined, getCropsHarvested, getPlaytimeObjective,
    getMoneyObjective, findParticipantByName, getWeeklyObjective, getKillStreakObjective,
    getKillsObjective, getBlocksObjective, getCropsObjective,
} from "./money";
import { getUnlockedAchievements, ACHIEVEMENTS, getAchievementCountObjective } from "./achievements";
import { getLevel, getLevelXpObjective, xpProgress, getMaxLevel } from "./leveling";
import { getStreak } from "./killRewards";
import { isAdmin } from "./admin";
import { getPlayerTransactions } from "./transactionLog";
import { getPvpStatsForPlayer } from "./pvpArena";
import { getEndlessBest, getEndlessObjective } from "./endlessDungeon";

// Cosmetic rank title based on level - purely a display flourish, doesn't
// unlock anything on its own (the real unlocks are the PERKS in leveling.js).
const RANK_TITLES = [
    { level: 100, title: "Apex Legend" },
    { level: 90, title: "Immortal" },
    { level: 85, title: "Ascendant" },
    { level: 75, title: "Mythic" },
    { level: 65, title: "Vanguard" },
    { level: 55, title: "Sentinel" },
    { level: 50, title: "Veteran" },
    { level: 45, title: "Grandmaster" },
    { level: 40, title: "Master" },
    { level: 35, title: "Champion" },
    { level: 30, title: "Elite" },
    { level: 25, title: "Expert" },
    { level: 20, title: "Adept" },
    { level: 15, title: "Skilled" },
    { level: 10, title: "Apprentice" },
    { level: 5, title: "Novice" },
    { level: 0, title: "Newcomer" },
];

function rankTitle(level) {
    for (const tier of RANK_TITLES) {
        if (level >= tier.level) return tier.title;
    }
    return "Newcomer";
}

// Small reusable text progress bar - same visual language as the Level menu.
function bar(fraction, width = 15) {
    const filled = Math.max(0, Math.min(width, Math.round(fraction * width)));
    return "§a" + "▮".repeat(filled) + "§8" + "▯".repeat(width - filled);
}

function formatPlaytime(minutes) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    if (hours <= 0) return `${mins}m`;
    return `${hours}h ${mins}m`;
}

// Works for both online players (full Player object) and offline names
// (falls back to scoreboard-only data via a synthetic identity lookup).
function resolvePlayerOrIdentity(name) {
    const online = world.getAllPlayers().find(p => p.name === name);
    if (online) return online;
    // Offline: dynamic properties (achievements, current kill streak) aren't
    // reachable without a live Player object, but scoreboard stats still are
    // via scoreboard identities directly.
    return null;
}

// Admin-only sub-screen: this player's own slice of the transaction log, so
// a report can be checked directly instead of scrolling the full server-wide
// log looking for one name. See getPlayerTransactions for what does/doesn't
// show up here.
function formatHistoryBody(targetName) {
    const entries = getPlayerTransactions(targetName, 20);
    if (entries.length === 0) {
        return "§7No notable activity logged for this player yet.\n§7(Only admin actions, anti-cheat flags, and trades above the log threshold show up here.)";
    }
    let body = "";
    entries.forEach(e => {
        const date = new Date(e.t);
        const stamp = `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
        body += `§8[${stamp}] §e${e.type}§r ${e.detail} §6(${e.amount} ZMC)§r\n`;
    });
    return body;
}

function showPlayerHistory(viewer, targetName, returnToProfile) {
    new ActionFormData()
        .title(`§lHistory §7- ${targetName}`)
        .body(formatHistoryBody(targetName))
        .button("§lBack")
        .show(viewer).then(() => returnToProfile())
        .catch(e => console.warn("[Shop] profile history error: " + e));
}

export function showProfile(viewer, targetName, onBack) {
    const target = resolvePlayerOrIdentity(targetName);

    if (!target) {
        // Offline - every stat below lives on a scoreboard objective (not a
        // dynamic property), so it's readable via a ScoreboardIdentity alone,
        // no live Player object needed. The one thing that's genuinely
        // offline-unreadable is *which* achievements are unlocked (that list
        // is a dynamic property) - but the count is mirrored to its own
        // objective specifically so this screen can still show it.
        const read = (obj) => {
            const identity = findParticipantByName(obj, targetName);
            return identity ? (obj.getScore(identity) ?? 0) : 0;
        };
        const levelObj = getLevelXpObjective();
        const levelIdentity = findParticipantByName(levelObj, targetName);
        const totalXp = levelIdentity ? (levelObj.getScore(levelIdentity) ?? 0) : 0;
        const { level, into, need } = xpProgress(totalXp);
        const maxLevel = getMaxLevel();
        const maxed = level >= maxLevel;

        const playtime = read(getPlaytimeObjective());
        const deaths = read(getDeathsObjective());
        const weeklyEarned = read(getWeeklyObjective());
        const bestStreak = read(getKillStreakObjective());
        const kills = read(getKillsObjective());
        const achCount = read(getAchievementCountObjective());
        const pvp = getPvpStatsForPlayer(targetName);

        let body = `§7§m                                  §r\n§l§b${targetName}§r  §7[§9${rankTitle(level)}§7] §8(offline)\n§7§m                                  §r\n\n`;
        body += maxed
            ? `§9Level ${level} §6★ MAX LEVEL\n\n`
            : `§9Level ${level}  ${bar(need > 0 ? into / need : 0)}  §7${into}/${need}\n\n`;
        body += `§eWallet: §f${read(getMoneyObjective())} ZMC §7(§a+${weeklyEarned} this week§7)\n\n`;
        body += `§dPlaytime: §f${formatPlaytime(playtime)}\n`;
        body += `§cKills: §f${kills}  §7|  §4Deaths: §f${deaths}\n`;
        body += `§6Best Kill Streak: §f${bestStreak}\n`;
        body += `§2Blocks Mined: §f${read(getBlocksObjective())}\n`;
        body += `§aCrops Harvested: §f${read(getCropsObjective())}\n`;
        body += `§4PvP Arena: §f${pvp.wins}W/${pvp.losses}L §7(best streak: ${pvp.bestStreak})\n`;
        body += `§4Endless Best Wave: §f${read(getEndlessObjective())}\n\n`;
        body += `§6Achievements: §f${achCount}/${ACHIEVEMENTS.length}\n`;
        body += `§7(Full list shows once this player is online.)`;

        const showHistoryBtn = isAdmin(viewer);
        const offlineForm = new ActionFormData()
            .title("§l§bPlayer Profile")
            .body(body);
        if (showHistoryBtn) offlineForm.button("§lHistory §7(admin)", "textures/items/spyglass.png");
        offlineForm.button("§lBack");

        offlineForm.show(viewer).then(r => {
            if (!r.canceled && showHistoryBtn && r.selection === 0) {
                return showPlayerHistory(viewer, targetName, () => showProfile(viewer, targetName, onBack));
            }
            onBack && onBack(viewer);
        }).catch(e => console.warn("[Shop] profile (offline) error: " + e));
        return;
    }

    const unlocked = getUnlockedAchievements(target);
    const playtime = getStat(getPlaytimeObjective(), target);
    const deaths = getStat(getDeathsObjective(), target);
    const weeklyEarned = getStat(getWeeklyObjective(), target);
    const bestStreak = getStat(getKillStreakObjective(), target);
    const currentStreak = getStreak(target);
    const level = getLevel(target);
    const { into, need } = xpProgress(getStat(getLevelXpObjective(), target));
    const maxed = level >= getMaxLevel();
    const pvp = getPvpStatsForPlayer(target.name);

    let body = `§7§m                                  §r\n§l§b${target.name}§r  §7[§9${rankTitle(level)}§7]\n§7§m                                  §r\n\n`;
    body += maxed
        ? `§9Level ${level} §6★ MAX LEVEL\n\n`
        : `§9Level ${level}  ${bar(need > 0 ? into / need : 0)}  §7${into}/${need}\n\n`;

    body += `§eWallet: §f${getMoney(target)} ZMC §7(§a+${weeklyEarned} this week§7)\n\n`;

    body += `§dPlaytime: §f${formatPlaytime(playtime)}\n`;
    body += `§cKills: §f${getKills(target)}  §7|  §4Deaths: §f${deaths}\n`;
    body += `§6Kill Streak: §f${currentStreak} §7(best: ${bestStreak})\n`;
    body += `§2Blocks Mined: §f${getBlocksMined(target)}\n`;
    body += `§aCrops Harvested: §f${getCropsHarvested(target)}\n`;
    body += `§4PvP Arena: §f${pvp.wins}W/${pvp.losses}L §7(best streak: ${pvp.bestStreak})\n`;
    body += `§4Endless Best Wave: §f${getEndlessBest(target)}\n`;

    body += `\n`;

    const pct = ACHIEVEMENTS.length > 0 ? unlocked.length / ACHIEVEMENTS.length : 0;
    body += `§6Achievements: §f${unlocked.length}/${ACHIEVEMENTS.length}  ${bar(pct, 10)}\n`;
    body += unlocked.length
        ? unlocked.map(a => `§7 • §e${a.name} §8- ${a.desc}`).join("\n")
        : "§7 None yet.";

    const showHistoryBtn = isAdmin(viewer);
    const form = new ActionFormData()
        .title("§l§bPlayer Profile")
        .body(body);
    if (showHistoryBtn) form.button("§lHistory §7(admin)", "textures/items/spyglass.png");
    form.button("§lBack");

    form.show(viewer).then(r => {
        if (!r.canceled && showHistoryBtn && r.selection === 0) {
            return showPlayerHistory(viewer, target.name, () => showProfile(viewer, target.name, onBack));
        }
        onBack && onBack(viewer);
    }).catch(e => console.warn("[Shop] profile error: " + e));
}
