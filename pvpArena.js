// PvP Wager Arena: two players each stake ZMC, fight in a neutral arena with
// identical gear (not their own), and the winner takes the pot. The whole
// point of stripping both players down to the same loaner kit is fairness -
// a day-one player and a maxed-out veteran fight on equal footing, so the
// wager is decided by skill, not by who has better gear. Everything a player
// walked in with (armor, enchanted gear, inventory) is stashed and handed
// back untouched once the duel ends, whoever wins.
//
// Same in-memory-state tradeoff as tpa.js's pending requests and parkour.js's
// activeRuns: match/challenge state lives in a Map, not a dynamic property.
// If the server restarts mid-duel that state is lost - acceptable here since
// a duel resolves in minutes, and pendingRestores (below) still recovers a
// player's stashed items the moment they're next seen (reconnect or respawn)
// as long as the process didn't restart in between.

import { world, system, BlockPermutation, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { addMoney, removeMoney, getMoney, refundMoney } from "./money";
import { getEquippable, EQUIPMENT_SLOTS_TO_CHECK } from "./inventoryUtils";
import { logTransaction } from "./transactionLog";
import { recordEvent } from "./eventTracking";
import { notify } from "./mailbox";

/* ================= CONFIG ================= */

const DIMENSION_ID = "minecraft:overworld";
// Floating far away from parkour (X 20000-20300) and everything else, same
// "build in the sky, nothing to undo first" approach as parkour.js/mine.js.
const ARENA_BASE_X = 21000;
const ARENA_BASE_Z = 20000;
const ARENA_Y = 180;
const ARENA_SPACING = 40;
const ARENA_COUNT = 3; // up to 3 duels running at once
const ARENA_RADIUS = 7; // 15x15 floor
const ARENA_WALL_HEIGHT = 3;
const ARENA_ROOF_EDGE_HEIGHT = 2; // railing height on the spectator deck above the roof
const FLOOR_BLOCK = "minecraft:smooth_quartz";
const WALL_BLOCK = "minecraft:glass";

const MIN_WAGER = 10;
const CHALLENGE_TIMEOUT_MS = 60_000;
const MATCH_TIMEOUT_MS = 10 * 60_000; // safety net - if nobody dies in 10 min, call it a draw and refund both

const DUEL_KIT = [
    { id: "minecraft:iron_sword", amount: 1 },
    { id: "minecraft:bow", amount: 1 },
    { id: "minecraft:arrow", amount: 64 },
];

/* ================= ARENA BUILDING ================= */

const ARENAS = [];

function setBlock(dim, x, y, z, blockId) {
    // Same reasoning as parkour.js's setBlock: this can fail quietly if the
    // chunk isn't loaded yet, so don't let one bad block abort the whole
    // build and leave the arena's layout (spawn points, bounds) half-set.
    try {
        const block = dim.getBlock({ x, y, z });
        if (block) block.setPermutation(BlockPermutation.resolve(blockId));
    } catch (e) {
        // non-fatal - see comment above
    }
}

function computeArenaLayout(index) {
    const centerX = ARENA_BASE_X + index * ARENA_SPACING;
    const centerZ = ARENA_BASE_Z;
    const roofY = ARENA_Y + ARENA_WALL_HEIGHT + 1;
    return {
        id: index,
        centerX,
        centerZ,
        spawnA: { x: centerX - ARENA_RADIUS + 2, y: ARENA_Y + 1, z: centerZ },
        spawnB: { x: centerX + ARENA_RADIUS - 2, y: ARENA_Y + 1, z: centerZ },
        spectatorSpot: { x: centerX + 0.5, y: roofY + 1, z: centerZ + 0.5 },
        bounds: {
            minX: centerX - ARENA_RADIUS - 2, maxX: centerX + ARENA_RADIUS + 2,
            minY: ARENA_Y - 10, maxY: roofY + ARENA_ROOF_EDGE_HEIGHT + 10,
            minZ: centerZ - ARENA_RADIUS - 2, maxZ: centerZ + ARENA_RADIUS + 2,
        },
        reserved: false,
    };
}

function ensureArenaLoaded(arena) {
    // Same fix as parkour.js's ensureCourseLoaded: these arenas sit at
    // x=21000+, terrain nobody's ever visited, so nothing loads/generates
    // out there on its own. Force it with a ticking area before placing
    // any blocks, or the whole build silently no-ops.
    const dim = world.getDimension(DIMENSION_ID);
    const name = `pvp_${arena.id}`;
    try {
        dim.runCommand(`tickingarea remove ${name}`);
    } catch (e) {
        // fine - didn't exist yet
    }
    try {
        const b = arena.bounds;
        dim.runCommand(`tickingarea add ${b.minX} ${b.minY} ${b.minZ} ${b.maxX} ${b.maxY} ${b.maxZ} ${name}`);
    } catch (e) {
        console.warn(`[Shop] pvp arena #${arena.id} failed to create ticking area: ` + e);
    }
}

function placeArenaBlocks(arena) {
    const dim = world.getDimension(DIMENSION_ID);
    const centerX = arena.centerX;
    const centerZ = arena.centerZ;

    for (let dx = -ARENA_RADIUS; dx <= ARENA_RADIUS; dx++) {
        for (let dz = -ARENA_RADIUS; dz <= ARENA_RADIUS; dz++) {
            setBlock(dim, centerX + dx, ARENA_Y, centerZ + dz, FLOOR_BLOCK);
        }
    }

    // Glass perimeter walls - tall enough that knockback near the edge
    // doesn't casually tip someone off, but see-through so a fight never
    // feels like it's happening in a box.
    for (let dx = -ARENA_RADIUS; dx <= ARENA_RADIUS; dx++) {
        for (const dz of [-ARENA_RADIUS, ARENA_RADIUS]) {
            for (let h = 1; h <= ARENA_WALL_HEIGHT; h++) {
                setBlock(dim, centerX + dx, ARENA_Y + h, centerZ + dz, WALL_BLOCK);
            }
        }
    }
    for (let dz = -ARENA_RADIUS; dz <= ARENA_RADIUS; dz++) {
        for (const dx of [-ARENA_RADIUS, ARENA_RADIUS]) {
            for (let h = 1; h <= ARENA_WALL_HEIGHT; h++) {
                setBlock(dim, centerX + dx, ARENA_Y + h, centerZ + dz, WALL_BLOCK);
            }
        }
    }

    // Glass roof seals the box completely - no arrow (or player) can escape
    // upward, which means spectators can stand right on top of it and watch
    // straight down with zero risk of ever being hit by a stray shot.
    const roofY = ARENA_Y + ARENA_WALL_HEIGHT + 1;
    for (let dx = -ARENA_RADIUS; dx <= ARENA_RADIUS; dx++) {
        for (let dz = -ARENA_RADIUS; dz <= ARENA_RADIUS; dz++) {
            setBlock(dim, centerX + dx, roofY, centerZ + dz, WALL_BLOCK);
        }
    }
    // Waist-high railing around the deck's edge so spectators don't wander
    // off the side while looking down.
    for (let dx = -ARENA_RADIUS; dx <= ARENA_RADIUS; dx++) {
        for (const dz of [-ARENA_RADIUS, ARENA_RADIUS]) {
            for (let h = 1; h <= ARENA_ROOF_EDGE_HEIGHT; h++) {
                setBlock(dim, centerX + dx, roofY + h, centerZ + dz, WALL_BLOCK);
            }
        }
    }
    for (let dz = -ARENA_RADIUS; dz <= ARENA_RADIUS; dz++) {
        for (const dx of [-ARENA_RADIUS, ARENA_RADIUS]) {
            for (let h = 1; h <= ARENA_ROOF_EDGE_HEIGHT; h++) {
                setBlock(dim, centerX + dx, roofY + h, centerZ + dz, WALL_BLOCK);
            }
        }
    }
}

// Checks the arena floor is actually solid, not just that the build ran
// without throwing - same reasoning as parkour.js's courseLooksBuilt.
function arenaLooksBuilt(arena) {
    try {
        const dim = world.getDimension(DIMENSION_ID);
        const block = dim.getBlock({ x: arena.centerX, y: ARENA_Y, z: arena.centerZ });
        return !!block && block.typeId === FLOOR_BLOCK;
    } catch (e) {
        return false;
    }
}

function buildArena(index) {
    const arena = computeArenaLayout(index);
    ensureArenaLoaded(arena);
    placeArenaBlocks(arena);
    return arena;
}

function generateArenas() {
    for (let i = 0; i < ARENA_COUNT; i++) {
        try {
            ARENAS.push(buildArena(i));
        } catch (e) {
            console.warn(`[Shop] pvp arena #${i} failed to build: ` + e);
        }
    }
}

function findFreeArena() {
    return ARENAS.find(a => !a.reserved) || null;
}

function isInsideAnyArena(dimensionId, location) {
    if (dimensionId !== DIMENSION_ID) return false;
    return ARENAS.some(a => {
        const b = a.bounds;
        return location.x >= b.minX && location.x <= b.maxX
            && location.y >= b.minY && location.y <= b.maxY
            && location.z >= b.minZ && location.z <= b.maxZ;
    });
}

// Keep the arenas looking like arenas - same reasoning as parkour.js.
try {
    world.beforeEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideAnyArena(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't place blocks in the PvP arena.");
        }
    });
} catch (err) {
    console.warn("[Shop] pvp arena playerPlaceBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerBreakBlock.subscribe(e => {
        if (isInsideAnyArena(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't break blocks in the PvP arena.");
        }
    });
} catch (err) {
    console.warn("[Shop] pvp arena playerBreakBlock hook failed to register: " + err);
}

// Same gap parkour.js had: bucket placement doesn't fire playerPlaceBlock
// in Bedrock, so it slides right past the hook above. Cancel the bucket
// use itself instead, while standing anywhere inside an arena.
const LIQUID_BUCKETS = new Set([
    "minecraft:water_bucket",
    "minecraft:lava_bucket",
    "minecraft:powder_snow_bucket",
]);

try {
    world.beforeEvents.itemUse.subscribe(e => {
        if (!LIQUID_BUCKETS.has(e.itemStack?.typeId)) return;
        if (isInsideAnyArena(e.source.dimension.id, e.source.location)) {
            e.cancel = true;
            e.source.sendMessage("§cNo buckets in the PvP arena.");
        }
    });
} catch (err) {
    console.warn("[Shop] pvp arena itemUse (bucket) hook failed to register: " + err);
}

/* ================= LOADOUT SAVE / RESTORE ================= */

function saveLoadout(player) {
    const inv = player.getComponent("minecraft:inventory").container;
    const slots = [];
    for (let i = 0; i < inv.size; i++) slots.push(inv.getItem(i));

    const equipment = {};
    const equippable = getEquippable(player);
    if (equippable) {
        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
            equipment[slot] = equippable.getEquipment(slot);
        }
    }

    return {
        slots,
        equipment,
        location: { x: player.location.x, y: player.location.y, z: player.location.z },
        dimensionId: player.dimension.id,
    };
}

function clearLoadout(player) {
    const inv = player.getComponent("minecraft:inventory").container;
    for (let i = 0; i < inv.size; i++) inv.setItem(i, undefined);
    const equippable = getEquippable(player);
    if (equippable) {
        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) equippable.setEquipment(slot, undefined);
    }
}

function restoreLoadout(player, saved) {
    try {
        clearLoadout(player);
        const inv = player.getComponent("minecraft:inventory").container;
        saved.slots.forEach((item, i) => { if (item) inv.setItem(i, item); });
        const equippable = getEquippable(player);
        if (equippable) {
            for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
                const item = saved.equipment[slot];
                if (item) equippable.setEquipment(slot, item);
            }
        }
    } catch (e) {
        console.warn(`[Shop] pvp arena failed to restore loadout for ${player.name}: ` + e);
    }
}

function giveDuelKit(player) {
    try {
        const inv = player.getComponent("minecraft:inventory").container;
        for (const piece of DUEL_KIT) {
            inv.addItem(new ItemStack(piece.id, piece.amount));
        }
    } catch (e) {
        console.warn(`[Shop] pvp arena failed to give duel kit to ${player.name}: ` + e);
    }
}

function healFull(player) {
    try {
        player.runCommand("effect @s clear");
    } catch (e) { /* non-fatal */ }
    try {
        const health = player.getComponent("minecraft:health");
        if (health) health.setCurrentValue(health.effectiveMax);
    } catch (e) { /* non-fatal */ }
    try {
        player.runCommand("effect @s saturation 1 255 true");
    } catch (e) { /* non-fatal */ }
}

function teleportToSaved(player, saved) {
    try {
        const dim = world.getDimension(saved.dimensionId);
        player.teleport(saved.location, { dimension: dim });
    } catch (e) {
        console.warn(`[Shop] pvp arena failed to teleport ${player.name} back: ` + e);
    }
}

/* ================= STATS (wins/losses/streak, world-scoped so it works
   for offline players too - same reasoning as parkour.js's best-times
   board) ================= */
const PVP_STATS_KEY = "pvp_arena_stats";

function loadPvpStats() {
    try {
        const raw = world.getDynamicProperty(PVP_STATS_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function savePvpStats(list) {
    try {
        world.setDynamicProperty(PVP_STATS_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save pvp arena stats: " + e);
    }
}

function getOrCreateStat(list, name) {
    let entry = list.find(e => e.name === name);
    if (!entry) {
        entry = { name, wins: 0, losses: 0, streak: 0, bestStreak: 0 };
        list.push(entry);
    }
    return entry;
}

function kd(entry) {
    return entry.wins / Math.max(entry.losses, 1);
}

// Records the result and returns each side's fresh totals plus their new
// rank (1-indexed) on the wins board and the streak board, so the caller
// can decide whether it's worth telling the winner "you just hit top 5".
function recordDuelResult(winnerName, loserName) {
    const list = loadPvpStats();
    const winner = getOrCreateStat(list, winnerName);
    const loser = getOrCreateStat(list, loserName);

    winner.wins += 1;
    winner.streak += 1;
    if (winner.streak > winner.bestStreak) winner.bestStreak = winner.streak;

    loser.losses += 1;
    loser.streak = 0;

    savePvpStats(list);

    const byWins = [...list].sort((a, b) => b.wins - a.wins);
    const byStreak = [...list].sort((a, b) => b.bestStreak - a.bestStreak);
    return {
        winner: { ...winner },
        winsRank: byWins.findIndex(e => e.name === winnerName) + 1,
        streakRank: byStreak.findIndex(e => e.name === winnerName) + 1,
    };
}

// Same "did you just crack the podium" messaging shape as parkour's
// personal-best announcement, reused for both the wins board and the
// streak board.
function rankAnnouncement(rank) {
    if (rank === 1) return "§6§l🥇 You're now #1!";
    if (rank <= 3) return `§e🥈 Top 3! (#${rank})`;
    if (rank <= 5) return `§aTop 5! (#${rank})`;
    return null;
}

export function getPvpStatsEntries() {
    return loadPvpStats();
}

// Single-player lookup for profile.js - world-scoped storage means this
// works identically whether the player is online or offline.
export function getPvpStatsForPlayer(name) {
    const entry = loadPvpStats().find(e => e.name === name);
    return entry
        ? { wins: entry.wins, losses: entry.losses, bestStreak: entry.bestStreak }
        : { wins: 0, losses: 0, bestStreak: 0 };
}



const activeMatches = new Map(); // arenaId -> match
const playerMatch = new Map();   // playerName -> arenaId
const pendingChallenges = new Map(); // targetName -> { fromName, wager, expiresAt }
const pendingRestores = new Map(); // playerName -> { ...saved loadout, reward }

const spectators = new Map();        // playerName -> { arenaId, location, dimensionId }
const spectatorsByArena = new Map(); // arenaId -> Set(playerName)

function findOnlinePlayerByName(name) {
    for (const p of world.getAllPlayers()) {
        if (p.name === name) return p;
    }
    return null;
}

function isBusy(name) {
    return playerMatch.has(name) || pendingChallenges.has(name);
}

// Lets other systems (leveling perks, etc.) check if a player is actively
// mid-duel, so wager-arena fights stay decided by skill/gear parity alone -
// no leveling perks (Fall Guard, Second Chance, and similar) leaking in.
export function isPlayerInPvpMatch(player) {
    return playerMatch.has(player.name);
}

/* ================= SPECTATING ================= */
// Spectators just get teleported onto the sealed glass roof of the arena
// they picked - the roof means there's no way for a stray arrow (or the
// fighters themselves) to reach them, so no gamemode switch or invisibility
// trickery is needed. They keep their own inventory/gamemode the whole time
// and can reopen the shop to leave whenever they like.

function startSpectating(player, arenaId, onBack) {
    if (playerMatch.has(player.name)) {
        player.sendMessage("§cFinish your own duel first.");
        return showPvpArenaMenu(player, onBack);
    }
    const match = activeMatches.get(arenaId);
    const arena = ARENAS.find(a => a.id === arenaId);
    if (!match || !arena) {
        player.sendMessage("§7That duel already ended.");
        return showPvpArenaMenu(player, onBack);
    }

    // Moving from one duel to another - drop the old spot silently first.
    stopSpectating(player, { silent: true });

    spectators.set(player.name, {
        arenaId,
        location: { x: player.location.x, y: player.location.y, z: player.location.z },
        dimensionId: player.dimension.id,
    });
    let set = spectatorsByArena.get(arenaId);
    if (!set) { set = new Set(); spectatorsByArena.set(arenaId, set); }
    set.add(player.name);

    player.teleport(arena.spectatorSpot, { dimension: world.getDimension(DIMENSION_ID) });
    player.sendMessage(`§b👁 Spectating §f${match.players[0]} §7vs §f${match.players[1]}§b. Reopen the shop and choose "Stop Spectating" to leave anytime.`);
}

function stopSpectating(player, opts = {}) {
    const state = spectators.get(player.name);
    if (!state) {
        if (!opts.silent) player.sendMessage("§7You're not spectating anything.");
        return;
    }
    spectators.delete(player.name);
    const set = spectatorsByArena.get(state.arenaId);
    if (set) {
        set.delete(player.name);
        if (set.size === 0) spectatorsByArena.delete(state.arenaId);
    }
    try {
        const dim = world.getDimension(state.dimensionId);
        player.teleport(state.location, { dimension: dim });
    } catch (e) {
        console.warn(`[Shop] pvp arena failed to return spectator ${player.name}: ` + e);
    }
    if (!opts.silent) player.sendMessage("§7Stopped spectating.");
}

// Called when a duel ends so anyone watching gets sent back automatically
// instead of being left standing on a roof with nothing happening below.
function evictSpectators(arenaId, reasonText) {
    const set = spectatorsByArena.get(arenaId);
    if (!set) return;
    for (const name of Array.from(set)) {
        const p = findOnlinePlayerByName(name);
        if (p) {
            stopSpectating(p, { silent: true });
            p.sendMessage(`§7The duel you were watching just ended (${reasonText}).`);
        }
        // If they're offline, leave their spectators entry in place - the
        // playerSpawn hook below notices the match is gone and sends them
        // back the moment they reconnect.
    }
}

/* ================= APPLYING A PENDING RESTORE ================= */
// Covers both "died mid-duel, waiting to respawn" and "disconnected mid-duel,
// waiting to reconnect" with the same hook, since both show up as this event.

try {
    world.afterEvents.playerSpawn.subscribe(({ player }) => {
        const saved = pendingRestores.get(player.name);
        if (saved) {
            pendingRestores.delete(player.name);
            try {
                restoreLoadout(player, saved);
                teleportToSaved(player, saved);
                const health = player.getComponent("minecraft:health");
                if (health) health.setCurrentValue(health.effectiveMax);
                if (saved.reward) {
                    addMoney(player, saved.reward);
                    player.sendMessage(`§a§l⚔ VICTORY!§r §aYou won the duel and collected §e${saved.reward} ZMC§a!`);
                } else if (saved.lostWager) {
                    player.sendMessage(`§c§lDefeated.§r §7You lost §c${saved.lostWager} ZMC§7 from the wager.`);
                }
            } catch (e) {
                console.warn(`[Shop] pvp arena pending restore failed for ${player.name}: ` + e);
            }
        }

        const spec = spectators.get(player.name);
        if (spec && !activeMatches.has(spec.arenaId)) {
            stopSpectating(player, { silent: true });
            player.sendMessage("§7The duel you were watching had already ended.");
        }
    });
} catch (err) {
    console.warn("[Shop] pvp arena playerSpawn restore hook failed to register: " + err);
}

/* ================= MATCH RESOLUTION ================= */

function resolveMatchWin(arenaId, winnerName, loserName, reasonText) {
    const match = activeMatches.get(arenaId);
    if (!match) return;
    activeMatches.delete(arenaId);
    playerMatch.delete(winnerName);
    playerMatch.delete(loserName);
    const arena = ARENAS.find(a => a.id === arenaId);
    if (arena) arena.reserved = false;

    const pot = match.wager * 2;
    const { winsRank, streakRank, winner: winnerStats } = recordDuelResult(winnerName, loserName);
    const winsBadge = rankAnnouncement(winsRank);
    const streakBadge = winnerStats.streak >= 2 ? rankAnnouncement(streakRank) : null;
    let statsLine = winnerStats.streak >= 2 ? `\n§b🔥 ${winnerStats.streak} win streak!` : "";
    if (winsBadge) statsLine += `\n§7Wins leaderboard: ${winsBadge}`;
    if (streakBadge) statsLine += `\n§7Streak leaderboard: ${streakBadge}`;

    const winner = findOnlinePlayerByName(winnerName);
    if (winner) {
        try {
            restoreLoadout(winner, match.saved[winnerName]);
            teleportToSaved(winner, match.saved[winnerName]);
            const health = winner.getComponent("minecraft:health");
            if (health) health.setCurrentValue(health.effectiveMax);
            addMoney(winner, pot);
            winner.sendMessage(`§a§l⚔ VICTORY!§r §aYou defeated ${loserName} and won §e${pot} ZMC§a!${statsLine}`);
        } catch (e) {
            console.warn("[Shop] pvp arena winner payout error: " + e);
        }
    } else {
        pendingRestores.set(winnerName, { ...match.saved[winnerName], reward: pot });
    }

    // Loser is either mid-death-screen or already gone - always queue,
    // restoreLoadout/teleport happen the moment they're next seen (respawn
    // or reconnect). No reward, but they get their own stuff back.
    pendingRestores.set(loserName, { ...match.saved[loserName], lostWager: match.wager });
    const loserPlayer = findOnlinePlayerByName(loserName);
    if (loserPlayer) loserPlayer.sendMessage(`§7You lost the duel to ${winnerName} (${reasonText}).`);

    logTransaction("event", winnerName, `won a PvP Arena duel vs ${loserName} (${reasonText})`, pot);
    recordEvent("pvparena", "claimed", winnerName, `beat ${loserName} for ${pot} ZMC (${reasonText})`);
    evictSpectators(arenaId, reasonText);
}

function resolveMatchDraw(arenaId, reasonText) {
    const match = activeMatches.get(arenaId);
    if (!match) return;
    activeMatches.delete(arenaId);
    const arena = ARENAS.find(a => a.id === arenaId);
    if (arena) arena.reserved = false;

    for (const name of match.players) {
        playerMatch.delete(name);
        const p = findOnlinePlayerByName(name);
        if (p) {
            try {
                restoreLoadout(p, match.saved[name]);
                teleportToSaved(p, match.saved[name]);
                const health = p.getComponent("minecraft:health");
                if (health) health.setCurrentValue(health.effectiveMax);
                refundMoney(p, match.wager); // refund - own wager back, not new income
                p.sendMessage(`§7The duel ended in a draw (${reasonText}) - your §f${match.wager} ZMC§7 wager was refunded.`);
            } catch (e) {
                console.warn("[Shop] pvp arena draw restore error: " + e);
            }
        } else {
            pendingRestores.set(name, { ...match.saved[name], reward: match.wager });
        }
    }
    recordEvent("pvparena", "ended", "auto", `draw (${reasonText})`);
    evictSpectators(arenaId, reasonText);
}

world.afterEvents.entityDie.subscribe(event => {
    try {
        const { deadEntity } = event;
        if (deadEntity.typeId !== "minecraft:player") return;
        const arenaId = playerMatch.get(deadEntity.name);
        if (arenaId === undefined) return;
        const match = activeMatches.get(arenaId);
        if (!match) return;
        const loserName = deadEntity.name;
        const winnerName = match.players.find(n => n !== loserName);
        if (!winnerName) return;
        resolveMatchWin(arenaId, winnerName, loserName, "defeated in the arena");
    } catch (e) {
        console.warn("[Shop] pvp arena entityDie handling error: " + e);
    }
});

// Leaving mid-duel forfeits it - your opponent gets the pot, you get your
// own stuff back the moment you reconnect.
try {
    world.beforeEvents.playerLeave.subscribe(e => {
        const arenaId = playerMatch.get(e.player.name);
        if (arenaId === undefined) return;
        const match = activeMatches.get(arenaId);
        if (!match) return;
        const loserName = e.player.name;
        const winnerName = match.players.find(n => n !== loserName);
        if (!winnerName) return;
        resolveMatchWin(arenaId, winnerName, loserName, "forfeited by leaving");
    });
} catch (err) {
    console.warn("[Shop] pvp arena playerLeave forfeit hook failed to register: " + err);
}

/* ================= TIMEOUT SAFETY NET ================= */

function checkMatchTimeouts() {
    const now = Date.now();
    for (const [arenaId, match] of activeMatches) {
        if (now - match.startedAt >= MATCH_TIMEOUT_MS) {
            resolveMatchDraw(arenaId, "10 minute time limit");
        }
    }
}

// Unlike parkour.js's courses, duels never had any ongoing "did you fall
// through the floor" check - only the one-time verification right after
// teleporting in. If an arena failed to build (or somehow got broken
// later) and a fight was already underway, a fighter falling out had
// nothing bringing them back. This runs alongside checkMatchTimeouts and
// catches that: anyone in an active match who ends up well below their
// arena's floor gets teleported back to their spawn point in it.
function checkArenaFalls() {
    if (activeMatches.size === 0) return;
    for (const [arenaId, match] of activeMatches) {
        const arena = ARENAS.find(a => a.id === arenaId);
        if (!arena) continue;
        match.players.forEach((name, i) => {
            const player = findOnlinePlayerByName(name);
            if (!player) return;
            if (player.dimension.id !== DIMENSION_ID) return;
            if (player.location.y >= ARENA_Y - 5) return;
            if (!arenaLooksBuilt(arena)) {
                try {
                    ensureArenaLoaded(arena);
                    placeArenaBlocks(arena);
                } catch (e) {
                    console.warn(`[Shop] pvp arena #${arena.id} rebuild-on-fall failed: ` + e);
                }
            }
            const spawn = i === 0 ? arena.spawnA : arena.spawnB;
            player.teleport(spawn, { dimension: world.getDimension(DIMENSION_ID) });
            player.sendMessage("§7You fell out of the arena - back you go.");
        });
    }
}

/* ================= STARTING A MATCH ================= */

// Retries the "is this arena actually solid" check a few times, spaced a
// second apart, instead of only once. A never-before-visited chunk this
// far out can take a bit to finish generating even after the ticking area
// and the player's own presence both kick chunk loading into gear - one
// early check was giving up before generation caught up.
function verifyAndHealArena(arena, requester, target, attemptsLeft) {
    if (arenaLooksBuilt(arena)) return;
    try {
        ensureArenaLoaded(arena);
        placeArenaBlocks(arena);
    } catch (e) {
        console.warn(`[Shop] pvp arena #${arena.id} rebuild attempt failed: ` + e);
    }
    if (arenaLooksBuilt(arena)) {
        requester.sendMessage("§7(Arena had to regenerate under you - fight on!)");
        target.sendMessage("§7(Arena had to regenerate under you - fight on!)");
        return;
    }
    if (attemptsLeft > 0) {
        system.runTimeout(() => verifyAndHealArena(arena, requester, target, attemptsLeft - 1), 20);
        return;
    }
    requester.sendMessage("§cThis arena isn't loading properly. Tell an admin if this keeps happening.");
    target.sendMessage("§cThis arena isn't loading properly. Tell an admin if this keeps happening.");
}

function startMatch(requester, target, wager) {
    const arena = findFreeArena();
    if (!arena) {
        requester.sendMessage("§cAll PvP arenas are in use right now - try again in a moment.");
        target.sendMessage("§cAll PvP arenas are in use right now - try again in a moment.");
        return;
    }

    removeMoney(requester, wager);
    removeMoney(target, wager);
    arena.reserved = true;

    stopSpectating(requester, { silent: true });
    stopSpectating(target, { silent: true });

    const savedRequester = saveLoadout(requester);
    const savedTarget = saveLoadout(target);
    clearLoadout(requester);
    clearLoadout(target);
    giveDuelKit(requester);
    giveDuelKit(target);
    healFull(requester);
    healFull(target);

    requester.teleport(arena.spawnA, { dimension: world.getDimension(DIMENSION_ID) });
    target.teleport(arena.spawnB, { dimension: world.getDimension(DIMENSION_ID) });

    // Same self-heal idea as parkour.js's startRun, but retried a few times
    // instead of checked once: this terrain has never been generated
    // before (x=21000+), and a brand new chunk can take longer than half a
    // second to actually finish generating around the teleported player,
    // even though loaded chunks normally show up fast. One check right
    // after teleporting was firing before generation caught up, so this
    // spreads the check out over several seconds before giving up.
    system.runTimeout(() => verifyAndHealArena(arena, requester, target, 6), 10);

    activeMatches.set(arena.id, {
        players: [requester.name, target.name],
        wager,
        startedAt: Date.now(),
        saved: { [requester.name]: savedRequester, [target.name]: savedTarget },
    });
    playerMatch.set(requester.name, arena.id);
    playerMatch.set(target.name, arena.id);

    const potMsg = `§c⚔ Wager: §e${wager} ZMC each §7(§e${wager * 2} ZMC§7 pot) - only your sword, bow, and arrows. Fight!`;
    requester.sendMessage(potMsg);
    target.sendMessage(potMsg);

    logTransaction("event", requester.name, `entered a PvP Arena duel vs ${target.name}`, wager * 2);
    recordEvent("pvparena", "started", requester.name, `${requester.name} vs ${target.name} for ${wager} ZMC each`);
}

/* ================= CHALLENGE FLOW ================= */

function resolveChallenge(target, accepted) {
    const req = pendingChallenges.get(target.name);
    if (!req) return;
    pendingChallenges.delete(target.name);

    const requester = findOnlinePlayerByName(req.fromName);
    if (!requester) {
        target.sendMessage("§7That player already left.");
        return;
    }

    if (!accepted) {
        target.sendMessage(`§7You declined ${requester.name}'s duel challenge.`);
        requester.sendMessage(`§c${target.name} declined your duel challenge.`);
        return;
    }

    if (isBusy(requester.name) || isBusy(target.name)) {
        target.sendMessage("§cThat challenge is no longer valid - one of you is already busy.");
        return;
    }
    if (getMoney(requester) < req.wager) {
        requester.sendMessage("§cYou no longer have enough ZMC to cover that wager - challenge canceled.");
        target.sendMessage(`§c${requester.name} no longer has enough ZMC to cover that wager - challenge canceled.`);
        return;
    }
    if (getMoney(target) < req.wager) {
        target.sendMessage("§cYou no longer have enough ZMC to cover that wager - challenge canceled.");
        requester.sendMessage(`§c${target.name} no longer has enough ZMC to cover that wager - challenge canceled.`);
        return;
    }

    startMatch(requester, target, req.wager);
}

function promptIncomingChallenge(target, fromName, wager) {
    notify(target, `§c⚔ ${fromName} challenged you to a PvP duel for §e${wager} ZMC§c! Respond within 60s.`);
    new ActionFormData()
        .title("§l§4PvP Wager Challenge")
        .body(`§f${fromName} §7challenges you to a duel for §e${wager} ZMC§7 each (§e${wager * 2} ZMC§7 pot).\n\n§7You'll both be stripped to just an iron sword, a bow, and arrows - full health and saturation. Your own gear is safe and comes back after.`)
        .button("§a§lAccept")
        .button("§c§lDecline")
        .show(target).then(r => {
            if (r.canceled) return; // stays pending until it times out
            resolveChallenge(target, r.selection === 0);
        }).catch(e => console.warn("[Shop] pvp arena challenge prompt error: " + e));
}

function sendChallenge(requester, target, wager) {
    if (target.name === requester.name) {
        requester.sendMessage("§cYou can't challenge yourself.");
        return;
    }
    if (isBusy(requester.name)) {
        requester.sendMessage("§cYou're already in a duel or have a pending challenge.");
        return;
    }
    if (isBusy(target.name)) {
        requester.sendMessage(`§c${target.name} is already in a duel or has a pending challenge.`);
        return;
    }
    if (!Number.isFinite(wager) || wager < MIN_WAGER) {
        requester.sendMessage(`§cWager must be at least ${MIN_WAGER} ZMC.`);
        return;
    }
    if (getMoney(requester) < wager) {
        requester.sendMessage("§cYou don't have enough ZMC to cover that wager.");
        return;
    }

    pendingChallenges.set(target.name, {
        fromName: requester.name,
        wager,
        expiresAt: Date.now() + CHALLENGE_TIMEOUT_MS,
    });

    requester.sendMessage(`§aChallenge sent to §f${target.name}§a for §e${wager} ZMC§a. It expires in 60 seconds.`);
    promptIncomingChallenge(target, requester.name, wager);

    system.runTimeout(() => {
        const req = pendingChallenges.get(target.name);
        if (req && req.fromName === requester.name && req.expiresAt <= Date.now() + 1) {
            pendingChallenges.delete(target.name);
            requester.sendMessage(`§7Your duel challenge to ${target.name} timed out.`);
            try { target.sendMessage(`§7The duel challenge from ${requester.name} timed out.`); } catch (e) { /* target may have left */ }
        }
    }, Math.round(CHALLENGE_TIMEOUT_MS / 50));
}

/* ================= MENU ================= */

function promptWager(player, target, onBack) {
    new ModalFormData()
        .title(`Challenge ${target.name}`)
        .textField(`Wager amount (min ${MIN_WAGER} ZMC) - you have ${getMoney(player)} ZMC`, "100")
        .show(player).then(r => {
            if (r.canceled) return showPvpArenaMenu(player, onBack);
            const wager = Math.floor(Number(r.formValues[0]));
            if (!Number.isFinite(wager) || wager < MIN_WAGER) {
                player.sendMessage(`§cEnter a whole number of at least ${MIN_WAGER} ZMC.`);
                return showPvpArenaMenu(player, onBack);
            }
            if (getMoney(player) < wager) {
                player.sendMessage("§cYou don't have enough ZMC for that wager.");
                return showPvpArenaMenu(player, onBack);
            }
            sendChallenge(player, target, wager);
        }).catch(e => console.warn("[Shop] pvp arena wager prompt error: " + e));
}

function showChallengeTargetMenu(player, onBack) {
    const others = world.getAllPlayers().filter(p => p.name !== player.name && !isBusy(p.name));
    if (others.length === 0) {
        player.sendMessage("§7No other players are free to challenge right now.");
        return showPvpArenaMenu(player, onBack);
    }

    const form = new ActionFormData()
        .title("§lChallenge a Player")
        .body("§7Pick who to challenge to a wager duel.");
    others.forEach(p => form.button(p.name, "textures/items/diamond_sword"));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === others.length) return showPvpArenaMenu(player, onBack);
        promptWager(player, others[r.selection], onBack);
    }).catch(e => console.warn("[Shop] pvp arena challenge target menu error: " + e));
}

function showSpectateMenu(player, onBack) {
    const matches = Array.from(activeMatches.entries());
    if (matches.length === 0) {
        player.sendMessage("§7No duels are running right now.");
        return showPvpArenaMenu(player, onBack);
    }

    const form = new ActionFormData()
        .title("§lSpectate a Duel")
        .body("§7Pick a duel to watch from a safe glass box above the arena.");
    matches.forEach(([, match]) => {
        const elapsedSec = Math.floor((Date.now() - match.startedAt) / 1000);
        form.button(`§f${match.players[0]} §7vs §f${match.players[1]}\n§e${match.wager} ZMC each §7- ${elapsedSec}s in`);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === matches.length) return showPvpArenaMenu(player, onBack);
        const [arenaId] = matches[r.selection];
        startSpectating(player, arenaId, onBack);
    }).catch(e => console.warn("[Shop] pvp arena spectate menu error: " + e));
}

function showPvpStatsLeaderboard(player, onBack) {
    const list = loadPvpStats();
    const medal = (i) => (i === 0 ? "§6🥇" : i === 1 ? "§7🥈" : i === 2 ? "§c🥉" : `§7${i + 1}.`);

    let body = "§7Top 5 by duel wins, and top 5 by best win streak.\n";
    body += "\n§l§eWins (K/D)\n";
    const byWins = [...list].sort((a, b) => b.wins - a.wins).slice(0, 5);
    body += byWins.length
        ? byWins.map((e, i) => `${medal(i)} §r${e.name} §7- §f${e.wins}W/${e.losses}L §7(${kd(e).toFixed(2)} K/D)`).join("\n") + "\n"
        : "§7No duels finished yet.\n";

    body += "\n§l§bBest Win Streak\n";
    const byStreak = [...list].filter(e => e.bestStreak > 0).sort((a, b) => b.bestStreak - a.bestStreak).slice(0, 5);
    body += byStreak.length
        ? byStreak.map((e, i) => `${medal(i)} §r${e.name} §7- §f${e.bestStreak} wins in a row`).join("\n") + "\n"
        : "§7No win streaks yet.\n";

    const form = new ActionFormData().title("§l§4PvP Arena Leaderboard").body(body);
    form.button("§7« Back", "textures/ui/arrow_left");
    form.show(player)
        .then(r => {
            if (r.canceled) return;
            if (onBack) onBack(player);
        })
        .catch(e => console.warn("[Shop] pvp arena leaderboard menu error: " + e));
}

export function showPvpArenaMenu(player, onBack) {
    const inMatch = playerMatch.has(player.name);
    const isSpectating = spectators.has(player.name);
    const incoming = pendingChallenges.get(player.name);
    const hasIncoming = incoming && incoming.expiresAt > Date.now();
    const liveDuelCount = activeMatches.size;

    let body = "§7Wager ZMC on a 1v1 duel. Both fighters are equalized: iron sword, bow, arrows, full health and saturation, nothing else - your own gear is stashed safely and returned after. Winner takes the whole pot.\n";
    if (inMatch) body += "\n§c§lYou're currently in a duel.";
    if (isSpectating) body += "\n§b§lYou're currently spectating a duel.";
    if (hasIncoming) body += `\n§e§l${incoming.fromName} has challenged you for ${incoming.wager} ZMC - check your Mailbox or wait for the popup.`;

    const actions = [];
    actions.push({
        label: "§a§l⚔ Challenge a Player",
        icon: "textures/items/diamond_sword",
        run: () => {
            if (inMatch) {
                player.sendMessage("§cYou're already in a duel.");
                return showPvpArenaMenu(player, onBack);
            }
            return showChallengeTargetMenu(player, onBack);
        },
    });
    actions.push({
        label: `§b§l👁 Spectate a Duel §7(${liveDuelCount} live)`,
        icon: "textures/ui/magnifyingGlass",
        run: () => showSpectateMenu(player, onBack),
    });
    if (isSpectating) {
        actions.push({
            label: "§c§l🚪 Stop Spectating",
            icon: "textures/ui/arrow_left",
            run: () => {
                stopSpectating(player);
                showPvpArenaMenu(player, onBack);
            },
        });
    }

    actions.push({
        label: "§6§l🏆 Leaderboard",
        icon: "textures/ui/trophy",
        run: () => showPvpStatsLeaderboard(player, () => showPvpArenaMenu(player, onBack)),
    });

    const form = new ActionFormData().title("§l§4PvP Wager Arena").body(body);
    actions.forEach(a => form.button(a.label, a.icon));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === actions.length) return onBack ? onBack(player) : undefined;
        return actions[r.selection].run();
    }).catch(e => console.warn("[Shop] pvp arena menu error: " + e));
}

/* ================= ADMIN HOOKS ================= */

export function getActiveArenaMatches() {
    return Array.from(activeMatches.entries()).map(([arenaId, match]) => ({
        arenaId,
        players: match.players,
        wager: match.wager,
        startedAt: match.startedAt,
    }));
}

// Refunds both wagers and restores both players - used by the admin panel to
// break up a duel (e.g. a dispute, or someone needs to be pulled out).
export function forceEndArenaMatch(arenaId) {
    resolveMatchDraw(arenaId, "ended by an admin");
}

/* ================= STARTUP ================= */

export function startPvpArenaSystem() {
    // Deferred a tick, same fix as parkour.js's startParkourSystem - these
    // arenas are just as far from spawn (x=21000+) and hit the exact same
    // "world isn't ready for this yet" problem if built immediately.
    system.run(() => generateArenas());
    system.runInterval(checkMatchTimeouts, 200); // every ~10s
    system.runInterval(checkArenaFalls, 5); // every ~0.25s, same cadence as parkour's tickRunners
}
