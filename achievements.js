// Achievements. Each achievement has a stat() function that reads a value
// for a player and a threshold to beat. Unlocking one pays a small one-time
// ZMC bonus and shows a title. Unlocked IDs are stored per-player as a
// dynamic property so re-checking a stat that's already been passed doesn't
// re-pay the bonus.

import { world, system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import {
    getMoney, getBankBalance, getKills, getBlocksMined,
    getCropsHarvested, getPlaytimeObjective, getStat, addMoney, getKillStreakObjective,
} from "./money";
import { getLevel, getMaxLevel } from "./leveling";
import { getPvpStatsForPlayer } from "./pvpArena";

const UNLOCKED_KEY = "zc_achievements";

// Dynamic properties (the real source of truth for *which* achievements are
// unlocked) only exist on a live Player object, so an offline player's list
// is unreadable without one - same limitation leveling.js has for XP, and
// the same fix: mirror just the *count* onto a scoreboard objective so an
// offline profile can still show "X/Y unlocked" even though it can't list
// them by name until that player is next online.
const UNLOCKED_COUNT_OBJECTIVE = "zmcachcount";

export function getAchievementCountObjective() {
    let obj = world.scoreboard.getObjective(UNLOCKED_COUNT_OBJECTIVE);
    if (!obj) {
        obj = world.scoreboard.addObjective(UNLOCKED_COUNT_OBJECTIVE, "Achievements");
    }
    return obj;
}

export const ACHIEVEMENTS = [
    // --- Money ---
    { id: "money_100", name: "Pocket Change", desc: "Earn 100 ZMC", icon: "textures/items/totem.png", reward: 10, stat: p => getMoney(p) + getBankBalance(p), goal: 100 },
    { id: "money_500", name: "Small Stash", desc: "Earn 500 ZMC", icon: "textures/items/totem.png", reward: 25, stat: p => getMoney(p) + getBankBalance(p), goal: 500 },
    { id: "money_1000", name: "Getting By", desc: "Earn 1,000 ZMC", icon: "textures/items/totem.png", reward: 50, stat: p => getMoney(p) + getBankBalance(p), goal: 1000 },
    { id: "money_5000", name: "Nest Egg", desc: "Earn 5,000 ZMC", icon: "textures/items/totem.png", reward: 120, stat: p => getMoney(p) + getBankBalance(p), goal: 5000 },
    { id: "money_10000", name: "Comfortable", desc: "Earn 10,000 ZMC", icon: "textures/items/totem.png", reward: 200, stat: p => getMoney(p) + getBankBalance(p), goal: 10000 },
    { id: "money_50000", name: "Fortune Builder", desc: "Earn 50,000 ZMC", icon: "textures/items/totem.png", reward: 600, stat: p => getMoney(p) + getBankBalance(p), goal: 50000 },
    { id: "money_100000", name: "Tycoon", desc: "Earn 100,000 ZMC", icon: "textures/items/totem.png", reward: 1000, stat: p => getMoney(p) + getBankBalance(p), goal: 100000 },

    // --- Mining ---
    { id: "mine_100", name: "Pickaxe Novice", desc: "Mine 100 blocks", icon: "textures/items/totem.png", reward: 15, stat: getBlocksMined, goal: 100 },
    { id: "mine_500", name: "Quarry Worker", desc: "Mine 500 blocks", icon: "textures/items/totem.png", reward: 40, stat: getBlocksMined, goal: 500 },
    { id: "mine_1000", name: "Pickaxe Veteran", desc: "Mine 1,000 blocks", icon: "textures/items/totem.png", reward: 75, stat: getBlocksMined, goal: 1000 },
    { id: "mine_5000", name: "Excavation Expert", desc: "Mine 5,000 blocks", icon: "textures/items/totem.png", reward: 200, stat: getBlocksMined, goal: 5000 },
    { id: "mine_10000", name: "Miner of Legend", desc: "Mine 10,000 blocks", icon: "textures/items/totem.png", reward: 400, stat: getBlocksMined, goal: 10000 },
    { id: "mine_50000", name: "Terraformer", desc: "Mine 50,000 blocks", icon: "textures/items/totem.png", reward: 900, stat: getBlocksMined, goal: 50000 },

    // --- Farming ---
    { id: "farm_10", name: "First Harvest", desc: "Harvest 10 crops", icon: "textures/items/totem.png", reward: 5, stat: getCropsHarvested, goal: 10 },
    { id: "farm_50", name: "Green Thumb", desc: "Harvest 50 crops", icon: "textures/items/totem.png", reward: 15, stat: getCropsHarvested, goal: 50 },
    { id: "farm_150", name: "Orchard Keeper", desc: "Harvest 150 crops", icon: "textures/items/totem.png", reward: 40, stat: getCropsHarvested, goal: 150 },
    { id: "farm_500", name: "Master Farmer", desc: "Harvest 500 crops", icon: "textures/items/totem.png", reward: 100, stat: getCropsHarvested, goal: 500 },
    { id: "farm_1500", name: "Agricultural Titan", desc: "Harvest 1,500 crops", icon: "textures/items/totem.png", reward: 250, stat: getCropsHarvested, goal: 1500 },

    // --- Combat ---
    { id: "kills_10", name: "First Blood", desc: "Defeat 10 mobs", icon: "textures/items/totem.png", reward: 10, stat: getKills, goal: 10 },
    { id: "kills_50", name: "Monster Hunter", desc: "Defeat 50 mobs", icon: "textures/items/totem.png", reward: 25, stat: getKills, goal: 50 },
    { id: "kills_150", name: "Bounty Hunter", desc: "Defeat 150 mobs", icon: "textures/items/totem.png", reward: 80, stat: getKills, goal: 150 },
    { id: "kills_500", name: "Veteran Slayer", desc: "Defeat 500 mobs", icon: "textures/items/totem.png", reward: 200, stat: getKills, goal: 500 },
    { id: "kills_1500", name: "Mob Annihilator", desc: "Defeat 1,500 mobs", icon: "textures/items/totem.png", reward: 600, stat: getKills, goal: 1500 },

    // --- PvP Arena (wager duel wins - world-scoped stat, same as the arena's own leaderboard) ---
    { id: "pvp_5", name: "Duelist", desc: "Win 5 PvP Arena duels", icon: "textures/items/diamond_sword", reward: 40, stat: p => getPvpStatsForPlayer(p.name).wins, goal: 5 },
    { id: "pvp_25", name: "Gladiator", desc: "Win 25 PvP Arena duels", icon: "textures/items/diamond_sword", reward: 150, stat: p => getPvpStatsForPlayer(p.name).wins, goal: 25 },
    { id: "pvp_100", name: "Arena Champion", desc: "Win 100 PvP Arena duels", icon: "textures/items/diamond_sword", reward: 500, stat: p => getPvpStatsForPlayer(p.name).wins, goal: 100 },

    // --- Playtime (minutes) ---
    { id: "playtime_15", name: "Just Visiting", desc: "Play for 15 minutes", icon: "textures/items/totem.png", reward: 10, stat: p => getStat(getPlaytimeObjective(), p), goal: 15 },
    { id: "playtime_60", name: "Settling In", desc: "Play for 1 hour", icon: "textures/items/totem.png", reward: 25, stat: p => getStat(getPlaytimeObjective(), p), goal: 60 },
    { id: "playtime_300", name: "Familiar Face", desc: "Play for 5 hours", icon: "textures/items/totem.png", reward: 75, stat: p => getStat(getPlaytimeObjective(), p), goal: 300 },
    { id: "playtime_600", name: "Regular", desc: "Play for 10 hours", icon: "textures/items/totem.png", reward: 150, stat: p => getStat(getPlaytimeObjective(), p), goal: 600 },
    { id: "playtime_1500", name: "Old Timer", desc: "Play for 25 hours", icon: "textures/items/totem.png", reward: 300, stat: p => getStat(getPlaytimeObjective(), p), goal: 1500 },
    { id: "playtime_3000", name: "Server Resident", desc: "Play for 50 hours", icon: "textures/items/totem.png", reward: 500, stat: p => getStat(getPlaytimeObjective(), p), goal: 3000 },

    // --- Leveling ---
    { id: "level_5", name: "First Steps", desc: "Reach Level 5", icon: "textures/blocks/beacon.png", reward: 20, stat: getLevel, goal: 5 },
    { id: "level_10", name: "Rising Star", desc: "Reach Level 10", icon: "textures/blocks/beacon.png", reward: 50, stat: getLevel, goal: 10 },
    { id: "level_15", name: "Skilled", desc: "Reach Level 15", icon: "textures/blocks/beacon.png", reward: 75, stat: getLevel, goal: 15 },
    { id: "level_25", name: "Veteran Adventurer", desc: "Reach Level 25", icon: "textures/blocks/beacon.png", reward: 150, stat: getLevel, goal: 25 },
    { id: "level_35", name: "Elite", desc: "Reach Level 35", icon: "textures/blocks/beacon.png", reward: 250, stat: getLevel, goal: 35 },
    { id: "level_50", name: "Veteran Status", desc: "Reach Level 50 - halfway there", icon: "textures/blocks/beacon.png", reward: 500, stat: getLevel, goal: 50 },
    { id: "level_55", name: "Fall Guard", desc: "Reach Level 55", icon: "textures/blocks/beacon.png", reward: 600, stat: getLevel, goal: 55 },
    { id: "level_65", name: "Second Chance", desc: "Reach Level 65", icon: "textures/blocks/beacon.png", reward: 800, stat: getLevel, goal: 65 },
    { id: "level_75", name: "Ore Sense", desc: "Reach Level 75", icon: "textures/blocks/beacon.png", reward: 1000, stat: getLevel, goal: 75 },
    { id: "level_85", name: "Adrenaline Rush", desc: "Reach Level 85", icon: "textures/blocks/beacon.png", reward: 1300, stat: getLevel, goal: 85 },
    { id: "level_90", name: "Well Fed", desc: "Reach Level 90", icon: "textures/blocks/beacon.png", reward: 1600, stat: getLevel, goal: 90 },
    { id: "level_100", name: "Apex Legend", desc: `Reach Level ${getMaxLevel()} (max level)`, icon: "textures/blocks/beacon.png", reward: 2500, stat: getLevel, goal: 100 },

    // --- Kill streak (best no-death streak, all-time high) ---
    { id: "streak_10", name: "Untouchable", desc: "Reach a 10-kill streak without dying", icon: "textures/items/totem.png", reward: 50, stat: p => getStat(getKillStreakObjective(), p), goal: 10 },
    { id: "streak_25", name: "Death Defier", desc: "Reach a 25-kill streak without dying", icon: "textures/items/totem.png", reward: 200, stat: p => getStat(getKillStreakObjective(), p), goal: 25 },
    { id: "streak_50", name: "Unstoppable", desc: "Reach a 50-kill streak without dying", icon: "textures/items/totem.png", reward: 400, stat: p => getStat(getKillStreakObjective(), p), goal: 50 },
    { id: "streak_75", name: "Juggernaut", desc: "Reach a 75-kill streak without dying", icon: "textures/items/totem.png", reward: 600, stat: p => getStat(getKillStreakObjective(), p), goal: 75 },
    { id: "streak_100", name: "Immortal", desc: "Reach a 100-kill streak without dying", icon: "textures/items/totem.png", reward: 900, stat: p => getStat(getKillStreakObjective(), p), goal: 100 },
    { id: "streak_200", name: "Godlike", desc: "Reach a 200-kill streak without dying", icon: "textures/items/totem.png", reward: 2000, stat: p => getStat(getKillStreakObjective(), p), goal: 200 },

    // --- Banking (separate from the net-worth money_ achievements above -
    // these reward actually saving in the bank, not just having ZMC) ---
    { id: "bank_1000", name: "Saver", desc: "Have 1,000 ZMC banked at once", icon: "textures/blocks/gold_block.png", reward: 40, stat: getBankBalance, goal: 1000 },
    { id: "bank_10000", name: "Vault Keeper", desc: "Have 10,000 ZMC banked at once", icon: "textures/blocks/gold_block.png", reward: 300, stat: getBankBalance, goal: 10000 },
    { id: "bank_100000", name: "Fortress Vault", desc: "Have 100,000 ZMC banked at once", icon: "textures/blocks/gold_block.png", reward: 1200, stat: getBankBalance, goal: 100000 },

    // --- Completionist (capstone - goal is patched below once the full
    // list length is known) ---
    { id: "completionist", name: "Completionist", desc: "Unlock every other achievement", icon: "textures/items/totem.png", reward: 1000, stat: p => getUnlockedAchievements(p).length, goal: 0 },
];

// Patch the completionist's goal now that the array is fully built - it
// needs to beat every *other* achievement (hence -1, excluding itself).
ACHIEVEMENTS.find(a => a.id === "completionist").goal = ACHIEVEMENTS.length - 1;

function loadUnlocked(player) {
    try {
        const raw = player.getDynamicProperty(UNLOCKED_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveUnlocked(player, list) {
    try {
        player.setDynamicProperty(UNLOCKED_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save achievements for " + player.name + ": " + e);
    }
    try {
        getAchievementCountObjective().setScore(player, list.length);
    } catch (e) {
        // non-fatal, this mirror only feeds the offline profile summary
    }
}

export function getUnlockedAchievements(player) {
    const unlocked = loadUnlocked(player);
    return ACHIEVEMENTS.filter(a => unlocked.includes(a.id));
}

export function getAchievementProgress(player) {
    const unlocked = loadUnlocked(player);
    return ACHIEVEMENTS.map(a => ({
        ...a,
        unlocked: unlocked.includes(a.id),
        progress: Math.min(a.goal, a.stat(player)),
    }));
}

// Checks every achievement for this player and unlocks/pays out any newly
// earned ones. Safe to call often - already-unlocked ones are skipped fast.
export function checkAchievements(player) {
    try {
        const unlocked = loadUnlocked(player);
        let changed = false;
        for (const a of ACHIEVEMENTS) {
            if (unlocked.includes(a.id)) continue;
            if (a.stat(player) >= a.goal) {
                unlocked.push(a.id);
                changed = true;
                addMoney(player, a.reward);
                player.sendMessage(`§6§l[Achievement] §e${a.name} §7- ${a.desc} §a(+${a.reward} ZMC)`);
                try {
                    player.onScreenDisplay.setTitle(`§6Achievement Unlocked!\n§e${a.name}`, { fadeInDuration: 5, staySeconds: 40, fadeOutDuration: 10 });
                } catch (e) {
                    // titles are a nicety, never worth breaking on
                }
            }
        }
        if (changed) saveUnlocked(player, unlocked);
    } catch (e) {
        console.warn("[Shop] achievement check error: " + e);
    }
}

// Full progress screen (locked + unlocked) - separate from profile.js which
// only lists what's already unlocked for a quick glance at someone else.
export function showAchievementsMenu(player, onBack) {
    const progress = getAchievementProgress(player);
    const unlockedCount = progress.filter(a => a.unlocked).length;

    let body = `§7§m                                  §r\n§6${unlockedCount}/${ACHIEVEMENTS.length} unlocked§r\n§7§m                                  §r\n\n`;
    for (const a of progress) {
        const bar = a.unlocked ? "§a✔" : `§7${a.progress}/${a.goal}`;
        const nameColor = a.unlocked ? "§e" : "§8";
        body += `${nameColor}${a.name} §7- ${a.desc}  ${bar}\n`;
    }

    new ActionFormData()
        .title("§l§6Achievements")
        .body(body)
        .button("§lBack")
        .show(player).then(() => onBack && onBack(player))
        .catch(e => console.warn("[Shop] achievements menu error: " + e));
}

// Periodic sweep catches achievements from stats that don't have a dedicated
// call site wired in (e.g. money/playtime creeping up passively).
export function startAchievementSweep() {
    system.runInterval(() => {
        for (const player of world.getAllPlayers()) {
            checkAchievements(player);
        }
    }, 1200); // ~1 minute
}
