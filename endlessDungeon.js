// Endless Wave Mode - solo-only, stake-to-enter extension of the Dungeon
// system. Reached from the Dungeon entrance menu (see dungeon.js's
// showDungeonMenu "Endless Mode" button).
//
// This file deliberately does NOT reimplement arena reservation/building,
// damage tracking, fall-catch rescue, cooldowns, or return-teleport - all
// of that lives in dungeon.js and is reused as-is via the exports at the
// bottom of that file, plus three hook points added to its run object:
//   onSpawnFirstWave(run, arena)   - replaces dungeon.js's fixed-array spawnWave
//   onWaveCleared(run, arena)      - replaces dungeon.js's awardWaveClear
//   onFinish(run, arena, cleared)  - replaces dungeon.js's clear/wipe reward block
// Only the things that are actually different about Endless mode live here:
// procedurally-escalating waves (no fixed wave count), a ZMC stake charged
// up front and lost on death, and a personal-best/leaderboard stat.
//
// Money still flows only through money.js, and ZMC/Crate Key rewards are
// paid through dungeon.js's awardDungeonZmc/grantEpicCrateKey so Endless
// runs share the exact same daily Dungeon ZMC cap and Epic Crate cap as
// normal difficulty runs - grinding Endless can't be used to bypass those.

import { world, system, Difficulty } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { getMoney, hasMoney, removeMoney, addMoney, refundMoney, resolveDisplayName } from "./money";
import { addXp } from "./leveling";
import { logTransaction } from "./transactionLog";
import { recordEvent } from "./eventTracking";
import { formatResetCountdown } from "./dailyReset";
import { grantFreeCrateOpen } from "./crateVouchers";
import { findOnlinePlayerByName } from "./playerPicker";
import {
    startRun, abortRun, notifyRun, randomFloorSpot,
    playerToArena, mobToArena, cooldownRemainingMs, DIMENSION_ID,
    awardDungeonZmc, dungeonZmcRemainingToday,
    grantEpicCrateKey, epicCratesGrantedToday, DAILY_EPIC_CRATE_CAP,
} from "./dungeon";

/* ======================================================================= *
 *  CONFIG
 * ======================================================================= */

const STAKE_PRESETS = [500, 2000, 5000, 15000];
const MIN_STAKE = 100;
const MAX_STAKE = 50000;

// Wave pacing: starts at the same 3s breather as normal Dungeon waves, then
// shrinks ("faster spawns") down to a 1s floor so it never becomes an
// unplayable spam-fest.
const WAVE_PAUSE_START_TICKS = 60;
const WAVE_PAUSE_MIN_TICKS = 20;
const WAVE_PAUSE_SHRINK_PER_WAVE = 2;

// Mob count grows every 2 waves, capped well below anything that would
// meaningfully lag a single-player instance.
const MOB_BASE_COUNT = 3;
const MOB_COUNT_CAP = 18;

// A mini-boss (reuses the same Ravager the normal Hard-tier boss wave
// uses) shows up every 5th wave; every 4th boss wave (wave 20, 40, ...)
// brings a second one instead of just scaling one boss forever.
const BOSS_WAVE_INTERVAL = 5;
const BOSS_DOUBLE_INTERVAL = BOSS_WAVE_INTERVAL * 4;
const ENDLESS_BOSS_MOB_ID = "minecraft:ravager";
const ENDLESS_BOSS_NAME = "§4§l☠ Endless Warden ☠";

// Reward/XP scale linearly with wave number - deliberately uncapped here
// since awardDungeonZmc below clips the actual payout to the same shared
// daily Dungeon ZMC cap normal runs use, so a long lucky run still can't
// inflate the economy past that ceiling in one sitting.
const BASE_REWARD = 120;
const REWARD_PER_WAVE = 18;
const BASE_XP = 20;
const XP_PER_WAVE = 4;

// Crate Key odds only start kicking in once a run has proven itself past
// the early waves, then climb (capped) the deeper a run goes.
const CRATE_CHANCE_START_WAVE = 5;
const BASE_CRATE_CHANCE = 0.02;
const CRATE_CHANCE_PER_WAVE = 0.015;
const MAX_CRATE_CHANCE = 0.40;

function endlessMobPool(waveNumber) {
    let pool = ["minecraft:zombie", "minecraft:skeleton", "minecraft:spider", "minecraft:husk"];
    if (waveNumber >= 6) pool = pool.concat(["minecraft:cave_spider", "minecraft:drowned", "minecraft:witch"]);
    if (waveNumber >= 11) pool = pool.concat(["minecraft:vindicator", "minecraft:pillager", "minecraft:evoker", "minecraft:vex"]);
    if (waveNumber >= 16) pool = pool.concat(["minecraft:wither_skeleton", "minecraft:piglin_brute"]);
    return pool;
}

function endlessMobCount(waveNumber) {
    return Math.min(MOB_COUNT_CAP, MOB_BASE_COUNT + Math.floor(waveNumber / 2));
}

// Strength I every 4 waves, capped at amplifier 4 (Strength V) - same
// capped-escalation shape as normal Hard-tier's strengthForWave.
function endlessStrengthAmp(waveNumber) {
    return Math.min(4, Math.floor(waveNumber / 4));
}

function endlessWavePauseTicks(waveNumber) {
    return Math.max(WAVE_PAUSE_MIN_TICKS, WAVE_PAUSE_START_TICKS - waveNumber * WAVE_PAUSE_SHRINK_PER_WAVE);
}

/* ======================================================================= *
 *  PERSONAL BEST / LEADERBOARD - own scoreboard objective, same pattern
 *  as money.js's kill-streak/playtime boards.
 * ======================================================================= */

const ENDLESS_OBJECTIVE = "zmcendless";

export function getEndlessObjective() {
    let obj = world.scoreboard.getObjective(ENDLESS_OBJECTIVE);
    if (!obj) obj = world.scoreboard.addObjective(ENDLESS_OBJECTIVE, "Endless Best Wave");
    return obj;
}

export function getEndlessBest(player) {
    try {
        const obj = getEndlessObjective();
        const score = obj.getScore(player);
        return typeof score === "number" ? score : 0;
    } catch (e) {
        return 0;
    }
}

// Only overwrites if the new run actually beats the player's current best.
function recordEndlessIfHigher(player, waves) {
    try {
        const obj = getEndlessObjective();
        const current = obj.getScore(player) ?? 0;
        if (waves > current) obj.setScore(player, waves);
    } catch (e) {
        // non-fatal, leaderboard tracking is a bonus feature
    }
}

export function getEndlessLeaderboard(limit = 10) {
    const obj = getEndlessObjective();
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

/* ======================================================================= *
 *  WAVE SPAWNING - stands in for dungeon.js's spawnWave. Same defensive
 *  shape (Peaceful guard, tag-and-track every mob, retry an empty wave)
 *  but mob pool/count/strength are computed procedurally instead of read
 *  from a fixed DIFFICULTIES entry.
 * ======================================================================= */

function spawnEndlessBoss(dim, arena, run, waveNumber, tag) {
    const amp = Math.min(4, Math.floor(waveNumber / 10));
    const count = (waveNumber % BOSS_DOUBLE_INTERVAL === 0) ? 2 : 1;
    for (let i = 0; i < count; i++) {
        try {
            const spot = randomFloorSpot(arena);
            const boss = dim.spawnEntity(ENDLESS_BOSS_MOB_ID, spot);
            if (!boss || !boss.isValid()) continue;
            boss.addTag(tag);
            boss.nameTag = `${ENDLESS_BOSS_NAME}§r §7(Wave ${waveNumber})`;
            boss.addEffect("resistance", 999999, { amplifier: amp, showParticles: false });
            boss.addEffect("strength", 999999, { amplifier: amp + 1, showParticles: false });
            boss.addEffect("glowing", 999999, { showParticles: false });
            run.waveMobIds.add(boss.id);
            mobToArena.set(boss.id, arena.id);
        } catch (e) {
            console.warn(`[Shop] endless ${arena.id} boss spawn failed (wave ${waveNumber}): ` + e);
        }
    }
}

function spawnEndlessWave(run, arena) {
    if (world.getDifficulty() === Difficulty.Peaceful) {
        notifyRun(run, "§cEndless Mode can't spawn mobs on Peaceful difficulty - hostile mobs get auto-removed there. Switch to Easy/Normal/Hard world difficulty and try again.");
        abortRun(run, arena);
        return;
    }

    const waveNumber = run.waveIndex + 1;
    const dim = world.getDimension(DIMENSION_ID);
    const tag = `zc_dungeon_${arena.id}`;
    const pool = endlessMobPool(waveNumber);
    const count = endlessMobCount(waveNumber);
    const amp = endlessStrengthAmp(waveNumber);

    run.waveMobIds = new Set();
    for (let i = 0; i < count; i++) {
        try {
            const typeId = pool[Math.floor(Math.random() * pool.length)];
            const spot = randomFloorSpot(arena);
            const entity = dim.spawnEntity(typeId, spot);
            if (!entity || !entity.isValid()) continue;
            entity.addTag(tag);
            if (amp > 0) {
                try { entity.addEffect("strength", 999999, { amplifier: amp, showParticles: false }); } catch (e) {}
            }
            run.waveMobIds.add(entity.id);
            mobToArena.set(entity.id, arena.id);
        } catch (e) {
            console.warn(`[Shop] endless ${arena.id} wave ${waveNumber} mob spawn failed: ` + e);
        }
    }

    const isBossWave = waveNumber % BOSS_WAVE_INTERVAL === 0;
    if (isBossWave) spawnEndlessBoss(dim, arena, run, waveNumber, tag);

    if (run.waveMobIds.size === 0) {
        // Every spawn attempt failed (chunk hiccup) - retry shortly instead
        // of stranding the run on a wave nobody can actually fight.
        system.runTimeout(() => spawnEndlessWave(run, arena), 20);
        return;
    }

    notifyRun(run, `§4§lWave ${waveNumber}§r §7- ${run.waveMobIds.size} mobs incoming!${isBossWave ? " §4§l+ BOSS!" : ""}`);
}

/* ======================================================================= *
 *  WAVE CLEARED / RUN END - the onWaveCleared and onFinish hooks passed
 *  into dungeon.js's startRun.
 * ======================================================================= */

function handleEndlessWaveCleared(run, arena) {
    const waveNumber = run.waveIndex + 1; // the wave that was just cleared
    const player = findOnlinePlayerByName(run.hostName);

    if (player) {
        const reward = BASE_REWARD + waveNumber * REWARD_PER_WAVE;
        const xp = BASE_XP + waveNumber * XP_PER_WAVE;
        const paid = awardDungeonZmc(player, reward, `Endless wave ${waveNumber} survived`);
        addXp(player, xp, "dungeon");

        let msg = `§4§l☠ Wave ${waveNumber} survived!§r`;
        msg += paid > 0 ? ` §a+${paid} ZMC` : ` §7(daily Dungeon ZMC cap reached - resets in ${formatResetCountdown()})`;
        msg += ` §7| +${xp} XP`;

        if (waveNumber >= CRATE_CHANCE_START_WAVE) {
            const chance = Math.min(MAX_CRATE_CHANCE, BASE_CRATE_CHANCE + waveNumber * CRATE_CHANCE_PER_WAVE);
            if (Math.random() < chance) {
                const grantedToday = epicCratesGrantedToday(player);
                if (grantedToday < DAILY_EPIC_CRATE_CAP) {
                    grantEpicCrateKey(player);
                    msg += `\n§bCrate Key earned (${grantedToday + 1}/${DAILY_EPIC_CRATE_CAP} today)!`;
                } else {
                    grantFreeCrateOpen(player, 1);
                    msg += `\n§bDaily guaranteed Crate Key limit reached, but you got a bonus Crate Key anyway!`;
                }
            }
        }
        player.sendMessage(msg);
    }

    run.waveIndex++;
    const pause = endlessWavePauseTicks(run.waveIndex + 1);
    system.runTimeout(() => spawnEndlessWave(run, arena), pause);
}

// cleared is only ever false in practice today (Endless has no manual
// "cash out" yet - a run only ends on death). Handled defensively either
// way so adding a retreat/cash-out option later is a small, safe addition.
function handleEndlessFinish(run, arena, cleared) {
    const wavesSurvived = run.waveIndex;
    const stake = (run.meta && run.meta.stake) || 0;
    const player = findOnlinePlayerByName(run.hostName);

    const prevTop = getEndlessLeaderboard(1);
    const prevTopScore = prevTop.length ? prevTop[0].score : 0;

    let isNewPersonalBest = false;
    if (player) {
        const currentBest = getEndlessBest(player);
        if (wavesSurvived > currentBest) {
            recordEndlessIfHigher(player, wavesSurvived);
            isNewPersonalBest = true;
        }
    }

    logTransaction("event", run.hostName, `Endless Mode ended - survived ${wavesSurvived} wave(s), ${stake} ZMC stake ${cleared ? "returned" : "lost"}`, stake);
    recordEvent("dungeon", cleared ? "endless_retreat" : "endless_death", run.hostName, `${wavesSurvived} wave(s), stake ${stake}`);

    if (player) {
        let msg = cleared
            ? `§7Endless run ended - you survived §f${wavesSurvived}§7 wave(s).`
            : `§c§lYou fell in the Endless dungeon.§r §7Survived §f${wavesSurvived}§7 wave(s) - your §e${stake} ZMC§7 stake is gone.`;
        if (isNewPersonalBest) msg += `\n§d§l✦ New personal best! (${wavesSurvived} wave${wavesSurvived === 1 ? "" : "s"})`;
        player.sendMessage(msg);
    }

    if (wavesSurvived > 0 && wavesSurvived > prevTopScore) {
        world.sendMessage(`§4§l☠ ENDLESS RECORD!§r §f${run.hostName}§7 just survived §f${wavesSurvived}§7 waves in Endless Mode - a new server best!`);
    }
}

/* ======================================================================= *
 *  MENUS
 * ======================================================================= */

function attemptStartEndless(player, stakeAmount, onBack) {
    if (playerToArena.has(player.name)) {
        player.sendMessage("§cYou're already in a Dungeon run.");
        return showEndlessMenu(player, onBack);
    }
    const remaining = cooldownRemainingMs(player.name);
    if (remaining > 0) {
        player.sendMessage(`§cYou're on Dungeon cooldown - try again in ${Math.ceil(remaining / 1000)}s.`);
        return showEndlessMenu(player, onBack);
    }
    if (!Number.isFinite(stakeAmount) || stakeAmount < MIN_STAKE || stakeAmount > MAX_STAKE) {
        player.sendMessage(`§cStake must be between ${MIN_STAKE} and ${MAX_STAKE} ZMC.`);
        return showEndlessMenu(player, onBack);
    }
    if (!hasMoney(player, stakeAmount)) {
        player.sendMessage(`§cNot enough ZMC to stake ${stakeAmount}.`);
        return showEndlessMenu(player, onBack);
    }

    // Charge first - same "verify -> charge -> only then start" order as
    // every other transaction in this addon.
    removeMoney(player, stakeAmount);
    logTransaction("event", player.name, "Endless Mode stake placed", stakeAmount);

    const started = startRun("endless", [player.name], player.name, () => {
        // No free Dungeon instance right now - nothing started, so refund
        // immediately rather than eating the stake for nothing.
        refundMoney(player, stakeAmount);
        player.sendMessage("§cAll Dungeon instances are in use - your stake has been refunded.");
    }, {
        mode: "endless",
        displayLabel: "Endless",
        displayColor: "§4",
        waveLabel: "∞",
        onSpawnFirstWave: (run, arena) => spawnEndlessWave(run, arena),
        onWaveCleared: (run, arena) => handleEndlessWaveCleared(run, arena),
        onFinish: (run, arena, cleared) => handleEndlessFinish(run, arena, cleared),
        meta: { stake: stakeAmount },
    });

    if (started) player.sendMessage(`§7Staked §e${stakeAmount} ZMC§7 - claiming a Dungeon instance...`);
}

function promptCustomStake(player, onBack) {
    new ModalFormData()
        .title("§4§lCustom Endless Stake")
        .textField(`Amount in ZMC (${MIN_STAKE}-${MAX_STAKE})`, `${MIN_STAKE}`)
        .show(player).then(r => {
            if (r.canceled) return showEndlessMenu(player, onBack);
            const amount = Math.floor(Number(r.formValues[0]));
            if (!Number.isFinite(amount) || amount < MIN_STAKE || amount > MAX_STAKE) {
                player.sendMessage(`§cEnter a whole number between ${MIN_STAKE} and ${MAX_STAKE}.`);
                return showEndlessMenu(player, onBack);
            }
            attemptStartEndless(player, amount, onBack);
        }).catch(e => console.warn("[Shop] endless custom stake error: " + e));
}

function showEndlessLeaderboardMenu(player, onBack) {
    const rows = getEndlessLeaderboard(10);
    let body = rows.length ? "" : "§7No Endless runs recorded yet - be the first!";
    rows.forEach((row, i) => {
        body += `§7${i + 1}. §f${row.name}§7 - §f${row.score}§7 wave${row.score === 1 ? "" : "s"}\n`;
    });

    new ActionFormData()
        .title("§4§l☠ Endless Leaderboard")
        .body(body)
        .button("§lBack")
        .show(player).then(() => { if (onBack) onBack(player); })
        .catch(e => console.warn("[Shop] endless leaderboard menu error: " + e));
}

export function showEndlessMenu(player, onBack) {
    const inRun = playerToArena.has(player.name);
    const remaining = cooldownRemainingMs(player.name);
    const best = getEndlessBest(player);
    const top = getEndlessLeaderboard(3);
    const zmcLeft = dungeonZmcRemainingToday(player);

    let body = "§7Solo-only, high-risk Dungeon mode. Stake ZMC before you start - waves get harder and rewards get bigger the longer you survive. Die, and the stake is gone.\n";
    body += `\n§eYour best: §f${best} wave${best === 1 ? "" : "s"} survived`;
    body += `\n§eDaily Dungeon ZMC remaining: §f${zmcLeft} §7(shared with normal Dungeon runs)`;
    if (top.length) {
        body += "\n\n§l§4Top Survivors:";
        top.forEach((row, i) => { body += `\n§7${i + 1}. §f${row.name} §7- §f${row.score}`; });
    }
    if (inRun) body += "\n\n§c§lYou're currently in a Dungeon run.";
    else if (remaining > 0) body += `\n\n§c§lOn cooldown: ${Math.ceil(remaining / 1000)}s`;
    body += `\n\n§eBalance: §f${getMoney(player)} ZMC`;

    const form = new ActionFormData()
        .title("§4§l☠ Endless Mode")
        .body(body);
    STAKE_PRESETS.forEach(s => form.button(`§lStake ${s} ZMC`, "textures/items/nether_star.png"));
    form.button("§lCustom Stake...", "textures/items/book_enchanted.png");
    form.button("§lFull Leaderboard", "textures/blocks/gold_block.png");
    form.button("§lBack");

    const customIndex = STAKE_PRESETS.length;
    const leaderboardIndex = STAKE_PRESETS.length + 1;
    const backIndex = STAKE_PRESETS.length + 2;

    form.show(player).then(r => {
        if (r.canceled || r.selection === backIndex) return onBack ? onBack(player) : undefined;
        if (r.selection === leaderboardIndex) return showEndlessLeaderboardMenu(player, () => showEndlessMenu(player, onBack));
        if (r.selection === customIndex) return promptCustomStake(player, onBack);
        return attemptStartEndless(player, STAKE_PRESETS[r.selection], onBack);
    }).catch(e => console.warn("[Shop] endless menu error: " + e));
}
