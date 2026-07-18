// Repeatable PvE wave-clear dungeon. Solo or up-to-4-player parties fight
// through scaling waves of mobs in a sealed arena for ZMC, XP, and (on the
// harder tiers) Crate Keys - the highest active-play ZMC/hr earner on the
// server, meant to pull players off passive mining and into risk-for-reward
// combat.
//
// Arena build technique is copy-pasted in spirit from randomEvents.js's
// World Boss raid arena, not pvpArena.js's - that's a deliberate choice.
// /fill kept silently no-op'ing out here on fresh chunks, while per-block
// getBlock()/setPermutation() with a per-tile retry loop (not just a
// center-tile spot check) is the one approach that's actually proven
// reliable at this distance from spawn. See setDungeonBlock/
// placeDungeonArenaBlocks/ensureDungeonArenaBuilt below - same shape as the
// boss raid's equivalents, just multiplied across 3 concurrent instances.
//
// Same in-memory-state tradeoff as pvpArena.js's activeMatches and tpa.js's
// pending requests: run state (waves, party rosters, damage) lives in Maps,
// not dynamic properties. A mid-run restart loses that run - acceptable,
// see startDungeonSystem() forcing every instance's inUse back to false on
// load so a dead run can never permanently lock an instance out.

import { world, system, BlockPermutation, Difficulty } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { addMoney } from "./money";
import { addXp } from "./leveling";
import { grantFreeCrateOpen } from "./crateVouchers";
import { queueMoney } from "./mailbox";
import { logTransaction } from "./transactionLog";
import { recordEvent } from "./eventTracking";
import { dayNumber, formatResetCountdown } from "./dailyReset";
// Endless Wave Mode (endlessDungeon.js) hangs its menu off this file's
// Dungeon entrance UI - see the "Endless" button in showDungeonMenu below.
// This import is circular (endlessDungeon.js imports run-lifecycle helpers
// back from this file, see the `export { ... }` block at the bottom), which
// is safe here because every usage on both sides happens lazily inside
// function bodies, never at top-level module evaluation time.
import { showEndlessMenu } from "./endlessDungeon";

/* ======================================================================= *
 *  CONFIG
 * ======================================================================= */

const DIMENSION_ID = "minecraft:overworld";
// ~3s window between teleport-in and the first wave spawning/being able to
// deal damage, so players can't die before their client finishes loading in.
const GRACE_PERIOD_TICKS = 60;
const ARENA_RADIUS = 12;       // 25x25 floor
const ARENA_WALL_HEIGHT = 7;
// Vex can fly straight through blocks (including the arena's tinted glass
// walls) as part of their normal vanilla AI, and evokers periodically
// summon a fresh batch of them mid-fight. Left unchecked, a vex that drifts
// through a wall wanders off into the world and is never coming back - if
// that vex happened to be one of the mobs this wave actually needs dead
// (Hard mode spawns vex directly as a wave mob, not just as evoker
// summons), the run gets stuck forever waiting on a kill nobody can reach.
// LEASH_* below define how far a tagged arena mob is allowed to drift
// before the watchdog (see leashArenaMobs) teleports it back onto the
// floor - checked periodically for every arena with an active run.
const LEASH_CHECK_INTERVAL_TICKS = 30; // ~1.5s
const LEASH_HORIZONTAL_BUFFER = 1; // blocks of slack past the wall before pulling a mob back
const LEASH_VERTICAL_BUFFER = 2;
const FLOOR_BLOCK = "minecraft:deepslate_tiles";
const WALL_BLOCK = "minecraft:tinted_glass";
// Tinted glass looks see-through but actually blocks 100% of light from
// getting in from outside - combined with zero light sources anywhere in
// the original build, the arena interior was pitch black despite the glass
// walls making it look like it should be lit. This fixes that with an
// embedded glowstone grid in the roof plus a glowstone strip running
// around the base of all four walls, so the floor and the whole fighting
// space stay bright regardless of what's happening outside.
const LIGHT_BLOCK = "minecraft:glowstone";
const LIGHT_GRID_SPACING = 4;

// Three concurrent instances, spaced well clear of the PvP arenas
// (x=21000+) and the World Boss raid arena (x=21150) so none of their
// ticking areas or fall-catch bounds can ever overlap.
const INSTANCE_DEFS = [
    { id: "A", x: 21400, z: 20000, y: 180 },
    { id: "B", x: 21500, z: 20000, y: 180 },
    { id: "C", x: 21600, z: 20000, y: 180 },
];

const MAX_PARTY_SIZE = 4;
const PARTY_JOIN_WINDOW_TICKS = 600; // 30s
const RUN_COOLDOWN_MS = 2 * 60_000;
const WAVE_PAUSE_TICKS = 60; // ~3s breather between waves
const DAILY_ZMC_CAP = 30_000;
const DAILY_EPIC_CRATE_CAP = 6;

const BOSS_MOB_ID = "minecraft:ravager";
const BOSS_NAME_TAG = "§c§l☠ Dungeon Warden ☠";

// Wave counts below are the SOLO baseline. Party scaling multiplies these
// by up to 4x (see scaledMobCount) rather than handing parties an easier
// per-capita ride for teaming up.
const DIFFICULTIES = {
    easy: {
        key: "easy",
        label: "Easy",
        color: "§a",
        waveBaseline: [2, 3, 4, 5, 6],
        mobPool: ["minecraft:zombie", "minecraft:skeleton", "minecraft:spider", "minecraft:husk"],
        strengthForWave: () => null,
        rewardPerWave: 100,
        fullClearBonus: 500,
        xpPerWave: 15,
        crateRule: "none",
    },
    normal: {
        key: "normal",
        label: "Normal",
        color: "§e",
        waveBaseline: [3, 4, 5, 6, 7, 8, 9],
        mobPool: [
            "minecraft:zombie", "minecraft:skeleton", "minecraft:spider", "minecraft:husk",
            "minecraft:drowned", "minecraft:cave_spider", "minecraft:witch",
        ],
        // Strength I (amplifier 0) on waves 4 and 7 only.
        strengthForWave: (waveNumber) => (waveNumber === 4 || waveNumber === 7) ? 0 : null,
        rewardPerWave: 150,
        fullClearBonus: 750,
        xpPerWave: 25,
        crateRule: "rare15", // 15% chance at a Crate Key on full clear
    },
    hard: {
        key: "hard",
        label: "Hard",
        color: "§c",
        waveBaseline: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        mobPool: [
            "minecraft:zombie", "minecraft:skeleton", "minecraft:spider", "minecraft:husk",
            "minecraft:drowned", "minecraft:cave_spider", "minecraft:witch",
            "minecraft:vindicator", "minecraft:pillager", "minecraft:evoker", "minecraft:vex",
        ],
        // Amplifier climbs every 2 waves (wave 3-4 -> I, 5-6 -> II, ...),
        // capped at IV so it never becomes flatly unkillable.
        strengthForWave: (waveNumber) => waveNumber < 3 ? null : Math.min(Math.floor((waveNumber - 1) / 2), 4),
        rewardPerWave: 150,
        fullClearBonus: 1200,
        mvpBonus: 350, // on top of fullClearBonus, to whoever did the most damage this run
        xpPerWave: 40,
        crateRule: "epicGuaranteed", // guaranteed Epic Crate Key, subject to the 6/day cap
        bossWave: 12, // last wave also spawns the Dungeon Warden
    },
};

/* ======================================================================= *
 *  ARENA BUILDING - same per-block retry technique as randomEvents.js's
 *  World Boss raid arena. See that file's setBossBlock/placeBossArenaBlocks/
 *  ensureBossArenaBuilt for the reasoning; this is the same approach applied
 *  across 3 named instances instead of 1.
 * ======================================================================= */

function setDungeonBlock(dim, x, y, z, permutation) {
    try {
        const block = dim.getBlock({ x, y, z });
        if (block) {
            block.setPermutation(permutation);
            return true;
        }
    } catch (e) {
        // chunk not loaded yet - non-fatal, the retry loop tries again
    }
    return false;
}

function computeDungeonLayout(def) {
    const cx = def.x, cz = def.z, cy = def.y, r = ARENA_RADIUS;
    const wallTop = cy + ARENA_WALL_HEIGHT;
    // Spectator ledge: a small enclosed room tucked against the inside of
    // the +Z wall, raised above the fighting floor, with its own glass
    // floor so dead party members can watch straight down into the pit
    // without being reachable by anything down there.
    const ledgeY = cy + 4;
    const ledgeZNear = cz + r - 2;
    const ledgeZFar = cz + r - 1;
    return {
        id: def.id,
        centerX: cx,
        centerZ: cz,
        floorY: cy,
        wallTop,
        ledgeY,
        ledgeZNear,
        ledgeZFar,
        spawnSpot: { x: cx + 0.5, y: cy + 1, z: cz + 0.5 },
        spectatorSpot: { x: cx + 0.5, y: ledgeY + 1, z: ((ledgeZNear + ledgeZFar) / 2) + 0.5 },
        bounds: {
            minX: cx - r - 3, maxX: cx + r + 3,
            minY: cy - 10, maxY: wallTop + 10,
            minZ: cz - r - 3, maxZ: cz + r + 3,
        },
        inUse: false,
        run: null,
        floorComplete: false,
        tickingAreaRequested: false,
        tickingAreaAttempts: 0,
        lastError: null,
    };
}

const TICKING_REREQUEST_ATTEMPTS = 20; // ~10s apart at the 10-tick retry cadence, same as the boss raid

function ensureDungeonArenaLoaded(arena) {
    const dim = world.getDimension(DIMENSION_ID);
    const name = `dungeon_${arena.id}`;
    try {
        dim.runCommand(`tickingarea remove ${name}`);
    } catch (e) {
        // fine - didn't exist yet
    }
    try {
        const b = arena.bounds;
        dim.runCommand(`tickingarea add ${b.minX} ${b.minY} ${b.minZ} ${b.maxX} ${b.maxY} ${b.maxZ} ${name} true`);
    } catch (e) {
        arena.lastError = "tickingarea add threw: " + e;
        console.warn(`[Shop] dungeon arena ${arena.id} failed to create ticking area: ` + e);
    }
}

function placeDungeonArenaBlocks(arena) {
    const dim = world.getDimension(DIMENSION_ID);
    const cx = arena.centerX, cz = arena.centerZ, r = ARENA_RADIUS;
    const floorY = arena.floorY, wallTop = arena.wallTop;
    const floorPerm = BlockPermutation.resolve(FLOOR_BLOCK);
    const wallPerm = BlockPermutation.resolve(WALL_BLOCK);
    const lightPerm = BlockPermutation.resolve(LIGHT_BLOCK);

    let floorPlaced = 0;
    const floorExpected = (2 * r + 1) * (2 * r + 1);
    for (let x = cx - r; x <= cx + r; x++) {
        for (let z = cz - r; z <= cz + r; z++) {
            if (setDungeonBlock(dim, x, floorY, z, floorPerm)) floorPlaced++;
        }
    }
    if (floorPlaced === 0) {
        arena.lastError = "getBlock/setPermutation placed 0 floor blocks - chunk likely still loading/generating";
        return { floorPlaced, floorExpected };
    }

    // Walls + sealed roof - non-fatal if these fail, the floor is what
    // matters for spawning/fall safety, same priority order as the boss raid.
    // A glowstone strip runs around the base of every wall (one block up
    // from the floor) so the light source is right at eye level instead of
    // hidden up in the ceiling.
    for (let x = cx - r; x <= cx + r; x++) {
        for (let y = floorY + 1; y <= wallTop; y++) {
            const litNear = y === floorY + 1 && (x - (cx - r)) % LIGHT_GRID_SPACING === 0;
            setDungeonBlock(dim, x, y, cz - r, litNear ? lightPerm : wallPerm);
            setDungeonBlock(dim, x, y, cz + r, litNear ? lightPerm : wallPerm);
        }
    }
    for (let z = cz - r; z <= cz + r; z++) {
        for (let y = floorY + 1; y <= wallTop; y++) {
            const litNear = y === floorY + 1 && (z - (cz - r)) % LIGHT_GRID_SPACING === 0;
            setDungeonBlock(dim, cx - r, y, z, litNear ? lightPerm : wallPerm);
            setDungeonBlock(dim, cx + r, y, z, litNear ? lightPerm : wallPerm);
        }
    }
    // Roof: sealed with a checkerboard-spaced glowstone grid so light pours
    // straight down over the whole floor instead of just the edges.
    for (let x = cx - r; x <= cx + r; x++) {
        for (let z = cz - r; z <= cz + r; z++) {
            const onGrid = (x - (cx - r)) % LIGHT_GRID_SPACING === 0 && (z - (cz - r)) % LIGHT_GRID_SPACING === 0;
            setDungeonBlock(dim, x, wallTop + 1, z, onGrid ? lightPerm : wallPerm);
        }
    }

    // Spectator ledge: raised floor + full glass box sealing it off from
    // the pit below (only reachable by teleport, never on foot). Same
    // glowstone-in-ceiling treatment as the main arena so it isn't dark.
    for (let x = cx - r; x <= cx + r; x++) {
        for (let z = arena.ledgeZNear; z <= arena.ledgeZFar; z++) {
            setDungeonBlock(dim, x, arena.ledgeY, z, floorPerm);
            const onGrid = (x - (cx - r)) % LIGHT_GRID_SPACING === 0;
            setDungeonBlock(dim, x, arena.ledgeY + 3, z, onGrid ? lightPerm : wallPerm); // ledge ceiling
        }
    }
    for (let x = cx - r; x <= cx + r; x++) {
        for (let h = 1; h <= 2; h++) {
            setDungeonBlock(dim, x, arena.ledgeY + h, arena.ledgeZNear - 1, wallPerm);
            setDungeonBlock(dim, x, arena.ledgeY + h, arena.ledgeZFar, wallPerm);
        }
    }
    for (const z of [arena.ledgeZNear - 1, arena.ledgeZFar]) {
        for (let h = 1; h <= 2; h++) {
            setDungeonBlock(dim, cx - r, arena.ledgeY + h, z, wallPerm);
            setDungeonBlock(dim, cx + r, arena.ledgeY + h, z, wallPerm);
        }
    }

    return { floorPlaced, floorExpected };
}

// Only flips true once every single floor tile confirms placed - see the
// boss raid's identical bossArenaFloorComplete note for why a center-tile
// spot check alone isn't good enough (an unfilled tile out here is just
// open air, and anything that walks onto it falls straight through).
function dungeonArenaLooksBuilt(arena) {
    if (!arena.floorComplete) return false;
    try {
        const dim = world.getDimension(DIMENSION_ID);
        const block = dim.getBlock({ x: arena.centerX, y: arena.floorY, z: arena.centerZ });
        return !!block && block.typeId === FLOOR_BLOCK;
    } catch (e) {
        return false;
    }
}

function clearDungeonArenaInterior(arena) {
    const dim = world.getDimension(DIMENSION_ID);
    const cx = arena.centerX, cz = arena.centerZ, r = ARENA_RADIUS;
    const airPerm = BlockPermutation.resolve("minecraft:air");
    for (let x = cx - r + 1; x <= cx + r - 1; x++) {
        for (let z = cz - r + 1; z <= cz + r - 1; z++) {
            for (let y = arena.floorY + 1; y <= arena.wallTop; y++) {
                setDungeonBlock(dim, x, y, z, airPerm);
            }
        }
    }
}

function ensureDungeonArenaBuilt(arena) {
    if (dungeonArenaLooksBuilt(arena)) return true;
    arena.lastError = null;
    if (!arena.tickingAreaRequested || arena.tickingAreaAttempts % TICKING_REREQUEST_ATTEMPTS === 0) {
        ensureDungeonArenaLoaded(arena);
        arena.tickingAreaRequested = true;
    }
    arena.tickingAreaAttempts++;
    const { floorPlaced, floorExpected } = placeDungeonArenaBlocks(arena);
    if (floorPlaced === 0) return false;
    if (floorPlaced < floorExpected) {
        arena.lastError = `floor only ${floorPlaced}/${floorExpected} tiles placed - still waiting on remaining chunks`;
        return false;
    }
    arena.floorComplete = true;
    return true;
}

function isInsideAnyDungeonArena(dimensionId, location) {
    if (dimensionId !== DIMENSION_ID) return false;
    return ARENAS.some(a => {
        const b = a.bounds;
        return location.x >= b.minX && location.x <= b.maxX
            && location.y >= b.minY && location.y <= b.maxY
            && location.z >= b.minZ && location.z <= b.maxZ;
    });
}

try {
    world.beforeEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideAnyDungeonArena(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't place blocks in the Dungeon.");
        }
    });
} catch (err) {
    console.warn("[Shop] dungeon playerPlaceBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerBreakBlock.subscribe(e => {
        if (isInsideAnyDungeonArena(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't break blocks in the Dungeon.");
        }
    });
} catch (err) {
    console.warn("[Shop] dungeon playerBreakBlock hook failed to register: " + err);
}

const DUNGEON_LIQUID_BUCKETS = new Set([
    "minecraft:water_bucket",
    "minecraft:lava_bucket",
    "minecraft:powder_snow_bucket",
]);

try {
    world.beforeEvents.itemUse.subscribe(e => {
        if (!DUNGEON_LIQUID_BUCKETS.has(e.itemStack?.typeId)) return;
        if (isInsideAnyDungeonArena(e.source.dimension.id, e.source.location)) {
            e.cancel = true;
            e.source.sendMessage("§cNo buckets in the Dungeon.");
        }
    });
} catch (err) {
    console.warn("[Shop] dungeon itemUse (bucket) hook failed to register: " + err);
}

/* ======================================================================= *
 *  INSTANCE / RUN STATE
 * ======================================================================= */

const ARENAS = INSTANCE_DEFS.map(computeDungeonLayout);

// entity.id -> arenaId, so entityHurt/entityDie can find which run a mob
// belongs to without scanning every arena on every hit.
const mobToArena = new Map();
// player name -> arenaId, so death/leave/fall handling can find their run.
const playerToArena = new Map();
// player name -> ms timestamp they're next allowed to queue.
const dungeonCooldown = new Map();
// starter name -> pending party object, while the 30s join window is open.
const pendingParties = new Map();

function findFreeArena() {
    return ARENAS.find(a => !a.inUse) || null;
}

function findOnlinePlayerByName(name) {
    return world.getAllPlayers().find(p => p.name === name) || null;
}

function cooldownRemainingMs(name) {
    const until = dungeonCooldown.get(name);
    if (!until) return 0;
    return Math.max(0, until - Date.now());
}

function setCooldown(name) {
    dungeonCooldown.set(name, Date.now() + RUN_COOLDOWN_MS);
}

/* ======================================================================= *
 *  DAILY CAPS - same dynamic-property-per-day shape as killRewards.js's
 *  daily kill cap and gacha.js's crate opensToday.
 * ======================================================================= */

function loadCapState(player) {
    try {
        const raw = player.getDynamicProperty("zc_dungeon_caps");
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && parsed.day === dayNumber()) return parsed;
    } catch (e) {
        // fall through to a fresh state
    }
    return { day: dayNumber(), zmcEarned: 0, epicCrates: 0 };
}

function saveCapState(player, state) {
    try {
        player.setDynamicProperty("zc_dungeon_caps", JSON.stringify(state));
    } catch (e) {
        console.warn("[Shop] failed to save dungeon cap state: " + e);
    }
}

// Awards ZMC clipped to whatever's left of the player's 30k/day dungeon cap.
// Returns the amount actually paid out (may be less than requested, or 0).
function awardDungeonZmc(player, amount, reason) {
    if (amount <= 0) return 0;
    const state = loadCapState(player);
    const remaining = Math.max(0, DAILY_ZMC_CAP - state.zmcEarned);
    const paid = Math.min(amount, remaining);
    if (paid > 0) {
        addMoney(player, paid);
        state.zmcEarned += paid;
        saveCapState(player, state);
        logTransaction("event", player.name, `Dungeon: ${reason}`, paid);
    }
    return paid;
}

function dungeonZmcRemainingToday(player) {
    return Math.max(0, DAILY_ZMC_CAP - loadCapState(player).zmcEarned);
}

function epicCratesGrantedToday(player) {
    return loadCapState(player).epicCrates;
}

function grantEpicCrateKey(player) {
    const state = loadCapState(player);
    state.epicCrates += 1;
    saveCapState(player, state);
    grantFreeCrateOpen(player, 1);
}

/* ======================================================================= *
 *  MOB SCALING
 * ======================================================================= */

// +100% mobs per additional player beyond the first, capped at 4 players -
// an exact 1-to-1 scale so a full squad faces 4x the solo baseline instead
// of getting an easier per-capita ride just for teaming up.
function scaledMobCount(baseline, partySize) {
    const cappedSize = Math.min(Math.max(partySize, 1), MAX_PARTY_SIZE);
    return Math.ceil(baseline * (1 + (cappedSize - 1) * 1.0));
}

function randomFloorSpot(arena) {
    const r = ARENA_RADIUS - 2; // stay off the walls
    const x = arena.centerX + (Math.random() * 2 - 1) * r;
    const z = arena.centerZ + (Math.random() * 2 - 1) * r;
    return { x, y: arena.floorY + 1, z };
}

function pickWaveMobs(config, waveNumber, partySize) {
    const waveIdx = waveNumber - 1;
    const baseline = config.waveBaseline[waveIdx];
    const count = scaledMobCount(baseline, partySize);
    const ids = [];
    for (let i = 0; i < count; i++) {
        ids.push(config.mobPool[Math.floor(Math.random() * config.mobPool.length)]);
    }
    return ids;
}

/* ======================================================================= *
 *  RUNNING A DUNGEON
 * ======================================================================= */

function formatMobName(typeId) {
    return typeId.replace("minecraft:", "").split("_")
        .map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function saveParticipantLocation(run, player) {
    run.savedLocations.set(player.name, {
        location: { x: player.location.x, y: player.location.y, z: player.location.z },
        dimensionId: player.dimension.id,
    });
}

function returnParticipant(run, name, opts = {}) {
    const saved = run.savedLocations.get(name);
    playerToArena.delete(name);
    const player = findOnlinePlayerByName(name);
    if (!player || !saved) return;
    try {
        player.teleport(saved.location, { dimension: world.getDimension(saved.dimensionId) });
        if (!opts.silent) player.sendMessage(opts.message || "§7You've been returned from the Dungeon.");
    } catch (e) {
        console.warn(`[Shop] dungeon failed to return ${name}: ` + e);
    }
}

// There's no getEntityById in this API surface, so leftover wave mobs from
// an aborted run (death/wipe mid-wave) are cleaned up by scanning the arena
// dimension for anything still tagged with this run's arenaId instead of a
// direct lookup - same "best effort, non-fatal" spirit as the rest of this
// module's cleanup code.
function despawnTaggedMobs(arena) {
    try {
        const dim = world.getDimension(DIMENSION_ID);
        const tag = `zc_dungeon_${arena.id}`;
        for (const entity of dim.getEntities({ tags: [tag] })) {
            try {
                mobToArena.delete(entity.id);
                entity.remove();
            } catch (e) {
                // already gone - fine
            }
        }
    } catch (e) {
        console.warn(`[Shop] dungeon ${arena.id} mob cleanup failed: ` + e);
    }
}

function spawnWave(run, arena) {
    if (world.getDifficulty() === Difficulty.Peaceful) {
        notifyRun(run, "§cThe Dungeon can't spawn mobs on Peaceful difficulty - hostile mobs get auto-removed there. Switch to Easy/Normal/Hard and try again.");
        abortRun(run, arena);
        return;
    }
    const config = DIFFICULTIES[run.difficultyKey];
    const waveNumber = run.waveIndex + 1;
    const dim = world.getDimension(DIMENSION_ID);
    const tag = `zc_dungeon_${arena.id}`;
    const mobIds = pickWaveMobs(config, waveNumber, run.originalPartySize);
    const strengthAmp = config.strengthForWave(waveNumber);

    run.waveMobIds = new Set();
    for (const typeId of mobIds) {
        try {
            const spot = randomFloorSpot(arena);
            const entity = dim.spawnEntity(typeId, spot);
            if (!entity || !entity.isValid()) continue;
            entity.addTag(tag);
            if (strengthAmp !== null) {
                try { entity.addEffect("strength", 999999, { amplifier: strengthAmp, showParticles: false }); } catch (e) {}
            }
            run.waveMobIds.add(entity.id);
            mobToArena.set(entity.id, arena.id);
        } catch (e) {
            console.warn(`[Shop] dungeon ${arena.id} wave ${waveNumber} mob spawn failed: ` + e);
        }
    }

    if (config.bossWave === waveNumber) {
        try {
            const spot = randomFloorSpot(arena);
            const boss = dim.spawnEntity(BOSS_MOB_ID, spot);
            if (boss && boss.isValid()) {
                boss.addTag(tag);
                boss.nameTag = BOSS_NAME_TAG;
                boss.addEffect("resistance", 999999, { amplifier: 1, showParticles: false });
                boss.addEffect("strength", 999999, { amplifier: 1, showParticles: false });
                boss.addEffect("glowing", 999999, { showParticles: false });
                run.waveMobIds.add(boss.id);
                mobToArena.set(boss.id, arena.id);
            }
        } catch (e) {
            console.warn(`[Shop] dungeon ${arena.id} boss wave spawn failed: ` + e);
        }
    }

    if (run.waveMobIds.size === 0) {
        // Every spawn attempt failed (e.g. chunk hiccup) - don't strand the
        // run on an empty wave forever, retry shortly instead of silently
        // "completing" a wave nobody actually fought. This used to retry
        // with zero player-facing feedback, which is exactly why a stuck
        // wave looked like "nothing spawns" instead of "still trying" - now
        // it says so after a few failed attempts.
        run.waveSpawnRetries = (run.waveSpawnRetries || 0) + 1;
        if (run.waveSpawnRetries === 5) {
            notifyRun(run, "§7Still trying to spawn this wave - hang tight...");
        }
        system.runTimeout(() => spawnWave(run, arena), 20);
        return;
    }
    run.waveSpawnRetries = 0;

    notifyRun(run, `${config.color}§lWave ${waveNumber}/${config.waveBaseline.length}§r §7- ${run.waveMobIds.size} mobs incoming!`);
}

function notifyRun(run, message) {
    for (const name of run.aliveNames) {
        const p = findOnlinePlayerByName(name);
        if (p) p.sendMessage(message);
    }
    for (const name of run.spectatorNames) {
        const p = findOnlinePlayerByName(name);
        if (p) p.sendMessage(message);
    }
}

function awardWaveClear(run, arena) {
    const config = DIFFICULTIES[run.difficultyKey];
    const waveNumber = run.waveIndex + 1;
    for (const name of run.aliveNames) {
        const player = findOnlinePlayerByName(name);
        if (!player) continue;
        const paid = awardDungeonZmc(player, config.rewardPerWave, `${config.label} wave ${waveNumber} cleared`);
        addXp(player, config.xpPerWave, "dungeon");
        if (paid > 0) {
            player.sendMessage(`§a+${paid} ZMC §7(wave ${waveNumber} cleared)`);
        } else {
            player.sendMessage(`§7Wave ${waveNumber} cleared - daily Dungeon ZMC cap reached, XP still earned. Resets in ${formatResetCountdown()}.`);
        }
    }

    run.waveIndex++;
    if (run.waveIndex >= config.waveBaseline.length) {
        finishRun(run, arena, true);
        return;
    }
    system.runTimeout(() => spawnWave(run, arena), WAVE_PAUSE_TICKS);
}

function topDamagePlayerName(run) {
    let best = null, bestDmg = -1;
    for (const [name, dmg] of run.damage) {
        if (dmg > bestDmg) { best = name; bestDmg = dmg; }
    }
    return best;
}

function finishRun(run, arena, cleared) {
    const config = DIFFICULTIES[run.difficultyKey];
    despawnTaggedMobs(arena);

    if (run.onFinish) {
        // Endless mode (no fixed clear condition, stake win/loss, personal
        // best) fully owns the reward/messaging step here. The generic
        // cooldown/return/arena-release cleanup below still applies to it
        // exactly the same as every other run.
        run.onFinish(run, arena, cleared);
    } else if (cleared) {
        const mvpName = config.mvpBonus ? topDamagePlayerName(run) : null;
        for (const name of run.aliveNames) {
            const player = findOnlinePlayerByName(name);
            let bonus = config.fullClearBonus;
            if (config.mvpBonus && name === mvpName) bonus += config.mvpBonus;
            if (player) {
                const paid = awardDungeonZmc(player, bonus, `${config.label} full clear bonus`);
                player.sendMessage(`§a§l✔ FULL CLEAR!§r §a+${paid} ZMC${name === mvpName ? " §e(MVP bonus included)" : ""}`);
            } else {
                queueMoney(name, bonus, `Dungeon (${config.label}) full clear bonus`);
            }
        }

        // Crate rule only pays out the host, so a 4-player party can't
        // quadruple-generate crates from one clear.
        const host = findOnlinePlayerByName(run.hostName);
        if (host && run.aliveNames.has(run.hostName)) {
            if (config.crateRule === "rare15" && Math.random() < 0.15) {
                grantFreeCrateOpen(host, 1);
                host.sendMessage("§bA Crate Key is waiting from your full clear - open the Mystery Crates menu to use it.");
            } else if (config.crateRule === "epicGuaranteed") {
                const grantedToday = epicCratesGrantedToday(host);
                if (grantedToday < DAILY_EPIC_CRATE_CAP) {
                    grantEpicCrateKey(host);
                    host.sendMessage(`§bGuaranteed Crate Key earned (${grantedToday + 1}/${DAILY_EPIC_CRATE_CAP} today) - open the Mystery Crates menu to use it.`);
                } else if (Math.random() < 0.10) {
                    grantFreeCrateOpen(host, 1);
                    host.sendMessage("§bDaily guarantee used up, but you got a bonus Crate Key anyway - open the Mystery Crates menu to use it.");
                } else {
                    host.sendMessage(`§7Daily guaranteed Crate Key limit (${DAILY_EPIC_CRATE_CAP}) reached - resets in ${formatResetCountdown()}.`);
                }
            }
        }

        recordEvent("dungeon", "claimed", run.hostName, `${config.label} full clear, ${run.aliveNames.size} survivor(s)`);
        notifyRun(run, `${config.color}§l${config.label} Dungeon cleared!§r`);
    } else {
        notifyRun(run, `§7The dungeon run has ended.`);
    }

    for (const name of new Set([...run.aliveNames, ...run.spectatorNames])) {
        setCooldown(name);
        returnParticipant(run, name, { message: cleared ? undefined : "§7You've been returned - the run ended." });
    }

    clearDungeonArenaInterior(arena);
    arena.inUse = false;
    arena.run = null;
}

// Used when a run needs to be scrapped without a clear (e.g. Peaceful
// difficulty, or every spawn attempt failing) - same cleanup as a wipe,
// just without a "the run has ended" combat implication.
function abortRun(run, arena) {
    finishRun(run, arena, false);
}

/* ======================================================================= *
 *  DEATH / DAMAGE HANDLING
 * ======================================================================= */

world.afterEvents.entityHurt.subscribe(event => {
    try {
        const { hurtEntity, damage, damageSource } = event;
        const arenaId = mobToArena.get(hurtEntity.id);
        if (!arenaId) return;
        const arena = ARENAS.find(a => a.id === arenaId);
        if (!arena || !arena.run) return;
        const attacker = damageSource && damageSource.damagingEntity;
        if (!attacker || attacker.typeId !== "minecraft:player") return;
        arena.run.damage.set(attacker.name, (arena.run.damage.get(attacker.name) || 0) + damage);
    } catch (e) {
        // non-fatal
    }
});

world.afterEvents.entityDie.subscribe(event => {
    try {
        const { deadEntity, damageSource } = event;

        if (deadEntity.typeId === "minecraft:player") {
            const arenaId = playerToArena.get(deadEntity.name);
            if (!arenaId) return;
            const arena = ARENAS.find(a => a.id === arenaId);
            if (!arena || !arena.run) return;
            handleParticipantDeath(arena.run, arena, deadEntity.name);
            return;
        }

        const arenaId = mobToArena.get(deadEntity.id);
        if (!arenaId) return;
        mobToArena.delete(deadEntity.id);
        const arena = ARENAS.find(a => a.id === arenaId);
        if (!arena || !arena.run) return;
        const run = arena.run;
        run.waveMobIds.delete(deadEntity.id);
        if (run.waveMobIds.size === 0) {
            // Endless runs supply their own escalating-reward wave-clear
            // logic (see endlessDungeon.js) instead of the fixed-array
            // awardWaveClear below, which assumes a finite waveBaseline.
            if (run.onWaveCleared) run.onWaveCleared(run, arena);
            else awardWaveClear(run, arena);
        }
    } catch (e) {
        console.warn("[Shop] dungeon entityDie handling error: " + e);
    }
});

// Pulls any arena-tagged mob back onto the arena floor if it's drifted out
// past the walls. Vex phasing through the tinted glass is the main culprit
// (they can fly through blocks by design), but this is a general safety
// net for anything that ends up outside the fight space - a stuck wave mob
// can never be killed, which is exactly what silently blocks a run from
// ever reaching its next wave.
function leashArenaMobs(arena) {
    if (!arena.run) return;
    try {
        const dim = world.getDimension(DIMENSION_ID);
        const tag = `zc_dungeon_${arena.id}`;
        const maxHorizontal = ARENA_RADIUS + LEASH_HORIZONTAL_BUFFER;
        for (const entity of dim.getEntities({ tags: [tag] })) {
            if (!entity.isValid()) continue;
            const loc = entity.location;
            const dx = loc.x - arena.centerX;
            const dz = loc.z - arena.centerZ;
            const horizontalDist = Math.sqrt(dx * dx + dz * dz);
            const escaped = horizontalDist > maxHorizontal
                || loc.y < arena.floorY - LEASH_VERTICAL_BUFFER
                || loc.y > arena.wallTop + LEASH_VERTICAL_BUFFER;
            if (!escaped) continue;
            try {
                entity.teleport(randomFloorSpot(arena), { dimension: dim });
            } catch (e) {
                // best effort - if this attempt fails, the next check retries
            }
        }
    } catch (e) {
        console.warn(`[Shop] dungeon ${arena.id} leash check failed: ` + e);
    }
}

try {
    system.runInterval(() => {
        for (const arena of ARENAS) leashArenaMobs(arena);
    }, LEASH_CHECK_INTERVAL_TICKS);
} catch (err) {
    console.warn("[Shop] dungeon leash watchdog failed to register: " + err);
}

// Vex summoned naturally by an evoker's spell (as opposed to ones we spawn
// directly as a wave mob) never go through spawnWave, so they'd otherwise
// carry no arena tag at all - invisible to the leash watchdog above and to
// despawnTaggedMobs' end-of-run cleanup, free to fly through a wall and
// wander the server forever. Tagging them here (without adding them to
// run.waveMobIds - they're a bonus threat, not a required kill) means
// they're contained and cleaned up exactly like every other dungeon mob.
try {
    world.afterEvents.entitySpawn.subscribe(e => {
        if (e.entity.typeId !== "minecraft:vex") return;
        if (e.entity.dimension.id !== DIMENSION_ID) return;
        const loc = e.entity.location;
        const arena = ARENAS.find(a => {
            const dx = loc.x - a.centerX;
            const dz = loc.z - a.centerZ;
            return Math.sqrt(dx * dx + dz * dz) <= ARENA_RADIUS + 10
                && loc.y >= a.floorY - 10 && loc.y <= a.wallTop + 10;
        });
        if (!arena || !arena.run) return;
        try {
            e.entity.addTag(`zc_dungeon_${arena.id}`);
            mobToArena.set(e.entity.id, arena.id);
        } catch (err) {
            // non-fatal - worst case this particular vex just isn't leashed
        }
    });
} catch (err) {
    console.warn("[Shop] dungeon vex entitySpawn hook failed to register: " + err);
}


// earned - nothing to claw back). Party death benches that one player to
// the spectator ledge; the run only actually ends once every party member
// is down.
function handleParticipantDeath(run, arena, name) {
    if (run.aliveNames.size <= 1 && run.aliveNames.has(name)) {
        // Solo, or last party member standing - either way this ends it.
        run.aliveNames.delete(name);
        const player = findOnlinePlayerByName(name);
        if (player) {
            try {
                player.teleport(world.getDefaultSpawnLocation(), { dimension: world.getDimension(DIMENSION_ID) });
            } catch (e) {
                // non-fatal - the general finishRun return-to-saved-location below still applies once respawned
            }
        }
        run.spectatorNames.delete(name); // already dead, not spectating
        // This player is now in neither aliveNames nor spectatorNames, so
        // finishRun's cleanup loop below will never reach them - do their
        // share of that cleanup here, or playerToArena keeps them marked
        // as "still in a dungeon" forever (blocking queueing/menus) even
        // though they already respawned at world spawn.
        playerToArena.delete(name);
        setCooldown(name);
        finishRun(run, arena, false);
        return;
    }

    run.aliveNames.delete(name);
    run.spectatorNames.add(name);
    const player = findOnlinePlayerByName(name);
    if (player) {
        try {
            player.teleport(arena.spectatorSpot, { dimension: world.getDimension(DIMENSION_ID) });
            player.sendMessage("§7You died - moved to the spectator ledge. You keep what you've earned so far.");
        } catch (e) {
            console.warn(`[Shop] dungeon failed to move ${name} to the spectator ledge: ` + e);
        }
    }
}

/* ======================================================================= *
 *  FALL-CATCH RESCUE - same cadence/reasoning as the World Boss raid's
 *  checkBossArenaFalls and pvpArena.js's checkArenaFalls.
 * ======================================================================= */

function checkDungeonFalls() {
    for (const arena of ARENAS) {
        const run = arena.run;
        if (!run) continue;
        const allNames = new Set([...run.aliveNames, ...run.spectatorNames]);
        for (const name of allNames) {
            const player = findOnlinePlayerByName(name);
            if (!player) continue;
            if (player.dimension.id !== DIMENSION_ID) continue;
            if (player.location.y >= arena.floorY - 5) continue;
            ensureDungeonArenaBuilt(arena);
            const dest = run.spectatorNames.has(name) ? arena.spectatorSpot : arena.spawnSpot;
            try {
                player.teleport(dest, { dimension: world.getDimension(DIMENSION_ID) });
                player.sendMessage("§7You fell out of the Dungeon - back you go.");
            } catch (e) {
                console.warn(`[Shop] dungeon fall-catch teleport failed for ${name}: ` + e);
            }
        }
    }
}

/* ======================================================================= *
 *  STARTING A RUN
 * ======================================================================= */

const ARENA_BUILD_RETRY_TICKS = 10;
const ARENA_BUILD_MAX_ATTEMPTS = 200; // ~100s before giving up, same headroom as the boss raid

function tryLaunchRun(arena, difficultyKey, names, hostName, attempt, extra = {}) {
    const built = ensureDungeonArenaBuilt(arena);
    if (!built) {
        if (attempt >= ARENA_BUILD_MAX_ATTEMPTS) {
            for (const name of names) {
                const p = findOnlinePlayerByName(name);
                if (p) p.sendMessage(`§cThe Dungeon arena couldn't load in time. Last error: ${arena.lastError || "unknown"}`);
            }
            arena.inUse = false;
            return;
        }
        system.runTimeout(() => tryLaunchRun(arena, difficultyKey, names, hostName, attempt + 1, extra), ARENA_BUILD_RETRY_TICKS);
        return;
    }
    launchRunNow(arena, difficultyKey, names, hostName, extra);
}

// `extra` lets a caller other than the normal fixed-difficulty flow (namely
// endlessDungeon.js) hook into this same run lifecycle without this file
// needing to know anything about Endless mode specifically:
//   mode             - tag stored on the run, e.g. "endless" (default "normal")
//   onWaveCleared(run, arena)   - replaces awardWaveClear when set
//   onFinish(run, arena, cleared) - replaces the cleared/!cleared reward block when set
//   onSpawnFirstWave(run, arena) - replaces the initial spawnWave call when set
//   displayLabel/displayColor/waveLabel - override the "X Dungeon - N waves" intro text
//   meta             - arbitrary bag for the caller's own per-run state (e.g. stake amount)
function launchRunNow(arena, difficultyKey, names, hostName, extra = {}) {
    clearDungeonArenaInterior(arena);

    const run = {
        difficultyKey,
        hostName,
        waveIndex: 0,
        waveMobIds: new Set(),
        aliveNames: new Set(names),
        spectatorNames: new Set(),
        damage: new Map(),
        savedLocations: new Map(),
        originalPartySize: names.length,
        startedAt: Date.now(),
        mode: extra.mode || "normal",
        onWaveCleared: extra.onWaveCleared || null,
        onFinish: extra.onFinish || null,
        onSpawnFirstWave: extra.onSpawnFirstWave || null,
        meta: extra.meta || {},
    };
    arena.run = run;

    for (const name of names) {
        const player = findOnlinePlayerByName(name);
        if (!player) { run.aliveNames.delete(name); continue; }
        saveParticipantLocation(run, player);
        playerToArena.set(name, arena.id);
        try {
            player.teleport(arena.spawnSpot, { dimension: world.getDimension(DIMENSION_ID) });
            // Load-in grace period: the client needs a beat to actually
            // finish rendering the new chunk after a long-distance
            // teleport. Without this, wave 1 mobs spawning in the same
            // tick as the teleport can land a hit (or a ranged shot)
            // before the player has regained control, killing them before
            // they've even seen the arena. High-amplifier resistance for
            // a few seconds bridges that gap; it wears off well before
            // combat actually starts (see the runTimeout below).
            player.addEffect("resistance", GRACE_PERIOD_TICKS, { amplifier: 9, showParticles: false });
        } catch (e) {
            console.warn(`[Shop] dungeon failed to teleport ${name} into arena ${arena.id}: ` + e);
        }
    }

    if (run.aliveNames.size === 0) {
        arena.inUse = false;
        arena.run = null;
        return;
    }

    const config = DIFFICULTIES[difficultyKey];
    const label = extra.displayLabel || (config && config.label) || "Dungeon";
    const color = extra.displayColor || (config && config.color) || "§4";
    const waveLabel = extra.waveLabel !== undefined ? extra.waveLabel : (config ? config.waveBaseline.length : "?");
    notifyRun(run, `${color}§l${label} Dungeon§r §7- ${names.length} player(s), ${waveLabel} waves. Get ready...`);
    logTransaction("event", hostName, `Dungeon (${label}) started, ${names.length} player(s)`, 0);
    recordEvent("dungeon", "started", hostName, `${label}, ${names.length} player(s)`);
    system.runTimeout(() => {
        notifyRun(run, `${color}§lFight!`);
        if (run.onSpawnFirstWave) run.onSpawnFirstWave(run, arena);
        else spawnWave(run, arena);
    }, GRACE_PERIOD_TICKS);
}

function startRun(difficultyKey, names, hostName, onNoInstance, extra = {}) {
    const arena = findFreeArena();
    if (!arena) {
        if (onNoInstance) onNoInstance();
        return false;
    }
    arena.inUse = true; // reserve immediately so nothing else claims it mid-build
    tryLaunchRun(arena, difficultyKey, names, hostName, 0, extra);
    return true;
}

/* ======================================================================= *
 *  MENUS / QUEUEING
 * ======================================================================= */

function difficultyBody(config) {
    const waves = config.waveBaseline.length;
    const max = config.rewardPerWave * waves + config.fullClearBonus + (config.mvpBonus || 0);
    let crateLine = "§7No crates.";
    if (config.crateRule === "rare15") crateLine = "§715% chance at a Crate Key on full clear.";
    if (config.crateRule === "epicGuaranteed") crateLine = `§7Guaranteed Crate Key on full clear (capped at ${DAILY_EPIC_CRATE_CAP}/day).`;
    return `${config.color}§l${config.label}§r §7- ${waves} waves\n` +
        `§7${config.rewardPerWave} ZMC/wave + ${config.fullClearBonus} full clear bonus${config.mvpBonus ? ` (+${config.mvpBonus} MVP)` : ""}\n` +
        `§7Max: §a${max} ZMC§7 | XP: ${config.xpPerWave}/wave\n${crateLine}`;
}

function showDungeonDifficultyMenu(player, onBack, mode) {
    const form = new ActionFormData()
        .title(mode === "party" ? "§l§4Start a Party Run" : "§l§4Solo Dungeon Run")
        .body(Object.values(DIFFICULTIES).map(difficultyBody).join("\n\n"))
        .button("§a§lEasy", "textures/items/leather_helmet")
        .button("§e§lNormal", "textures/items/iron_helmet")
        .button("§c§lHard", "textures/items/diamond_helmet")
        .button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === 3) return onBack ? onBack(player) : undefined;
        const key = ["easy", "normal", "hard"][r.selection];
        if (mode === "party") return beginPartyQueue(player, key, onBack);
        return beginSoloRun(player, key, onBack);
    }).catch(e => console.warn("[Shop] dungeon difficulty menu error: " + e));
}

function beginSoloRun(player, difficultyKey, onBack) {
    const remaining = cooldownRemainingMs(player.name);
    if (remaining > 0) {
        player.sendMessage(`§cYou're on Dungeon cooldown - try again in ${Math.ceil(remaining / 1000)}s.`);
        return;
    }
    if (playerToArena.has(player.name)) {
        player.sendMessage("§cYou're already in a Dungeon run.");
        return;
    }
    const started = startRun(difficultyKey, [player.name], player.name, () => {
        player.sendMessage("§cAll dungeon instances are in use.");
    });
    if (started) player.sendMessage("§7Claiming a Dungeon instance...");
}

function beginPartyQueue(player, difficultyKey, onBack) {
    const remaining = cooldownRemainingMs(player.name);
    if (remaining > 0) {
        player.sendMessage(`§cYou're on Dungeon cooldown - try again in ${Math.ceil(remaining / 1000)}s.`);
        return;
    }
    if (playerToArena.has(player.name) || pendingParties.has(player.name)) {
        player.sendMessage("§cYou're already in (or forming) a Dungeon run.");
        return;
    }
    const arena = findFreeArena();
    if (!arena) {
        player.sendMessage("§cAll dungeon instances are in use.");
        return;
    }
    arena.inUse = true; // reserved for the duration of the join window

    const config = DIFFICULTIES[difficultyKey];
    const party = {
        starterName: player.name,
        difficultyKey,
        arena,
        joinedNames: new Set([player.name]),
        deadline: Date.now() + (PARTY_JOIN_WINDOW_TICKS / 20) * 1000,
    };
    pendingParties.set(player.name, party);

    world.sendMessage(`§l§4[DUNGEON]§r §f${player.name}§7 is starting a §f${config.label}§7 party run! §e(up to ${MAX_PARTY_SIZE} players, 30s to join)`);
    for (const p of world.getAllPlayers()) {
        if (p.name === player.name) continue;
        promptJoinParty(p, party, config);
    }

    system.runTimeout(() => finalizeParty(party), PARTY_JOIN_WINDOW_TICKS);
}

function promptJoinParty(player, party, config) {
    new ActionFormData()
        .title("§l§4Dungeon Party Run")
        .body(`§f${party.starterName}§7 is starting a §f${config.label}§7 Dungeon run.\n\n§eJoin now?`)
        .button("§a§lJoin")
        .button("§7Not now")
        .show(player)
        .then(r => {
            if (r.canceled || r.selection !== 0) return;
            if (!pendingParties.has(party.starterName) || pendingParties.get(party.starterName) !== party) {
                player.sendMessage("§7That party run already started without you.");
                return;
            }
            if (party.joinedNames.size >= MAX_PARTY_SIZE) {
                player.sendMessage("§7That party is already full.");
                return;
            }
            if (playerToArena.has(player.name) || pendingParties.has(player.name)) {
                player.sendMessage("§cYou're already in (or forming) a Dungeon run.");
                return;
            }
            party.joinedNames.add(player.name);
            player.sendMessage("§aJoined the party - hang tight for the run to start.");
            if (party.joinedNames.size >= MAX_PARTY_SIZE) finalizeParty(party);
        })
        .catch(e => console.warn("[Shop] dungeon party join prompt error: " + e));
}

function finalizeParty(party) {
    if (!pendingParties.has(party.starterName) || pendingParties.get(party.starterName) !== party) return; // already finalized
    pendingParties.delete(party.starterName);
    const names = Array.from(party.joinedNames);
    tryLaunchRun(party.arena, party.difficultyKey, names, party.starterName, 0);
}

export function showDungeonMenu(player, onBack) {
    const inRun = playerToArena.has(player.name);
    const remaining = cooldownRemainingMs(player.name);
    const zmcLeft = dungeonZmcRemainingToday(player);

    let body = "§7Fight through scaling waves of mobs for ZMC, XP, and Crate Keys. Higher difficulty = bigger risk, bigger payout.\n";
    body += `\n§7Daily Dungeon ZMC remaining: §a${zmcLeft}/${DAILY_ZMC_CAP}`;
    if (inRun) body += "\n§c§lYou're currently in a Dungeon run.";
    else if (remaining > 0) body += `\n§c§lOn cooldown: ${Math.ceil(remaining / 1000)}s`;

    const form = new ActionFormData()
        .title("§l§4Dungeon")
        .body(body)
        .button("§a§l⚔ Solo Run", "textures/items/iron_sword")
        .button("§b§l👥 Start a Party Run", "textures/items/totem.png")
        .button("§4§l☠ Endless Mode§r §7(solo, stake ZMC)", "textures/items/nether_star.png")
        .button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === 3) return onBack ? onBack(player) : undefined;
        if (r.selection === 0) return showDungeonDifficultyMenu(player, () => showDungeonMenu(player, onBack), "solo");
        if (r.selection === 1) return showDungeonDifficultyMenu(player, () => showDungeonMenu(player, onBack), "party");
        if (r.selection === 2) return showEndlessMenu(player, () => showDungeonMenu(player, onBack));
    }).catch(e => console.warn("[Shop] dungeon menu error: " + e));
}

/* ======================================================================= *
 *  STARTUP
 * ======================================================================= */

export function startDungeonSystem() {
    // Deferred a tick, same fix as parkour.js/pvpArena.js's startup - these
    // arenas are just as far from spawn and hit the same "world isn't ready
    // yet" problem if built immediately.
    system.run(() => {
        for (const arena of ARENAS) {
            ensureDungeonArenaLoaded(arena);
            ensureDungeonArenaBuilt(arena);
            arena.inUse = false; // restart safety - never let a dead run permanently lock an instance
        }
    });
    system.runInterval(checkDungeonFalls, 10); // ~0.5s, same cadence as the boss raid's fall-catch
}

/* ======================================================================= *
 *  EXPORTS FOR endlessDungeon.js
 * ======================================================================= *
 * Endless Wave Mode deliberately does NOT reimplement arena reservation,
 * building, damage tracking, fall-catch, cooldowns, or return-teleport -
 * all of that is reused as-is via these exports plus the run.mode/
 * onWaveCleared/onFinish/onSpawnFirstWave hook points above. Only the
 * per-wave mob selection/scaling and the reward/stake/personal-best logic
 * are Endless-specific, and those live entirely in endlessDungeon.js.
 * ======================================================================= */
export {
    startRun,           // reserve + build + launch a run on any free instance
    abortRun,           // force-end a run without a "cleared" state (e.g. Peaceful difficulty guard)
    notifyRun,          // message every alive+spectating name in a run
    randomFloorSpot,    // random safe-to-spawn-on point inside an arena's floor
    playerToArena,      // Map<playerName, arenaId> - "is this player already in a run"
    mobToArena,         // Map<entityId, arenaId> - register a spawned mob so entityHurt/entityDie track it
    cooldownRemainingMs,
    DIMENSION_ID,
    awardDungeonZmc,           // pays out ZMC clipped to the shared daily Dungeon cap
    dungeonZmcRemainingToday,
    grantEpicCrateKey,         // same Epic Crate Key grant normal Hard-mode clears use
    epicCratesGrantedToday,
    DAILY_EPIC_CRATE_CAP,
};
