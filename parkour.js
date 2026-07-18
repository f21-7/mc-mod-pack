// Four parkour courses, built automatically in the sky (no in-world
// building required - same idea as mine.js carving out its own space).
// Players can practice any course anytime for a personal-best time, and
// during a "Parkour Rush" event, whoever finishes the live course FIRST
// wins a ZMC prize.
//
// Falling off a course never hurts and never ends your run - you're just
// sent back to your last checkpoint, same spirit as the mine's fall-damage
// fix.

import { world, system, BlockPermutation } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { addMoney } from "./money";
import { logTransaction } from "./transactionLog";
import { recordEvent } from "./eventTracking";

/* ================= CONFIG ================= */
// Floating in the sky, far from spawn/mine coordinates, so nothing existing
// gets overwritten. Move these x/z values if they happen to land somewhere
// awkward - nothing needs "undoing" first, the build just overwrites air.
const DIMENSION_ID = "minecraft:overworld";
const BASE_Y = 150;
// tickRunners already samples every single tick (see startParkourSystem -
// system.runInterval(tickRunners, 1), the fastest Bedrock scripting allows),
// so registration speed was never really about tick rate - it was this
// radius being tight enough that a fast jump could land just past a
// checkpoint's trigger zone on the one tick it got sampled. Widened so
// checkpoints/finish reliably fire the moment you're near them instead of
// needing to land dead-center.
const CHECKPOINT_RADIUS = 2;
const FINISH_RADIUS = 2;
// Sudden horizontal-velocity change (blocks/tick) big enough in one tick to
// be an external shove rather than the player's own acceleration - used to
// cancel PvP knockback and fishing-rod reel-ins while on a course. Normal
// sprint-jumping ramps up gradually well under this in a single tick.
const KNOCKBACK_ACCEL_THRESHOLD = 0.35;
// How far a player has to actually move off the start platform before the
// timer starts. Teleporting them to the start left them facing whichever
// way they happened to be facing before - not necessarily toward the
// course - so starting the clock on arrival was charging them for the
// half-second or so it takes to turn around and get moving.
const START_MOVE_THRESHOLD = 0.3;
const FALL_MARGIN = 6; // blocks below the lowest platform before we call it a fall
// How much bigger the place/break protection + deep-cleanup zone is than
// the tight course.bounds. Wide enough to catch someone building a
// staircase/pillar in from the side, capped so the deep sweep doesn't
// reach far enough down to start deleting real generated terrain.
const NO_BUILD_MARGIN = 24; // horizontal, blocks past course.bounds on every side
const NO_BUILD_DOWN_MARGIN = 40; // extra blocks below course.bounds.minY
const NO_BUILD_UP_MARGIN = 20; // extra blocks above course.bounds.maxY

// Builds an absolute path from a list of RELATIVE {dx,dy,dz} steps. Vertical
// "up" steps are deliberately kept to +1 max across every course - jumping
// up more than a block in one leap isn't realistically possible in
// survival, so difficulty comes from horizontal gap distance, zigzag turns,
// and how far you drop, not from impossible climbs.
function buildPath(originX, originZ, vectors) {
    const points = [{ x: originX, y: BASE_Y, z: originZ }];
    let { x, y, z } = points[0];
    for (const v of vectors) {
        x += v.dx;
        y += v.dy;
        z += v.dz;
        points.push({ x, y, z });
    }
    return points;
}

function repeatingVectors(count, dxPattern, dyPattern, dzPattern) {
    const out = [];
    for (let i = 0; i < count; i++) {
        out.push({
            dx: dxPattern[i % dxPattern.length],
            dy: dyPattern[i % dyPattern.length],
            dz: dzPattern[i % dzPattern.length],
        });
    }
    return out;
}

// These vector patterns are a starting point, not gospel - they're plain JS
// arrays, so nudge dx/dy/dz values in-line if a jump ends up feeling
// impossible or too easy once you've actually played it.
export const COURSES = [
    {
        id: "rookie",
        name: "Rookie Run",
        difficulty: "§aEasy",
        block: "minecraft:white_concrete",
        checkpointEvery: 5,
        reward: 1000,
        originX: 20000,
        originZ: 20000,
        vectors: repeatingVectors(15, [2], [0, 1, 0, -1, 0, -1], [0]),
    },
    {
        id: "skyline",
        name: "Skyline Sprint",
        difficulty: "§eMedium",
        block: "minecraft:yellow_concrete",
        checkpointEvery: 5,
        reward: 1750,
        originX: 20100,
        originZ: 20000,
        vectors: repeatingVectors(18, [3], [0, 1, 0, -1, -1, 0, 1, -2], [0, 1, 0, -1]),
    },
    {
        id: "vertigo",
        name: "Vertigo",
        difficulty: "§6Hard",
        block: "minecraft:orange_concrete",
        checkpointEvery: 4,
        reward: 3000,
        originX: 20200,
        originZ: 20000,
        vectors: repeatingVectors(20, [3, 2, 3, 2], [0, 1, -2, 0, 1, -3, 0, 1, -1], [0, -2, 2, -1, 1, 0, -2, 2]),
    },
    {
        id: "doomwalk",
        name: "Doomwalk",
        difficulty: "§4Extreme",
        block: "minecraft:red_concrete",
        checkpointEvery: 4,
        reward: 5000,
        originX: 20300,
        originZ: 20000,
        vectors: repeatingVectors(22, [3, 3, 2, 3], [1, 0, -3, 1, 0, -4, 1, 0, -2], [2, -2, 1, -1, 2, -2, 1, -1]),
    },
];

const CHECKPOINT_BLOCK = "minecraft:sea_lantern";
const FINISH_BLOCK = "minecraft:emerald_block";

/* ================= BUILDING ================= */

function setBlock(x, y, z, blockId) {
    // Wrapped in try/catch on purpose: these courses sit way out at
    // x=20000+, so the very first time the world builds them the chunk
    // may not be loaded/generated yet and getBlock/setPermutation can
    // throw. One bad block used to abort buildCourse() partway through,
    // which left course.bounds/checkpoints/finish unset - that's what was
    // causing endless "back to your last checkpoint" loops to nowhere.
    // Swallowing the error here lets buildCourse() finish setting up that
    // metadata regardless, and startParkourSystem() below now also delays
    // the initial build so this shouldn't even trigger in practice.
    try {
        const dim = world.getDimension(DIMENSION_ID);
        const block = dim.getBlock({ x, y, z });
        if (block) block.setPermutation(BlockPermutation.resolve(blockId));
    } catch (e) {
        // non-fatal - see comment above
    }
}

function ensureCourseLoaded(course, bounds) {
    // Coordinates this far from spawn (x=20000+) sit in terrain nobody has
    // ever visited. Minecraft only loads/generates chunks near a player
    // (or inside a ticking area) - it does NOT load them just because a
    // script tries to touch a block out there. Without this, getBlock()
    // in setBlock() above quietly returns nothing (no error, nothing to
    // catch) and every placement silently no-ops, which is what was
    // leaving these courses completely blockless.
    // A ticking area forces the chunks under `bounds` to load and
    // generate, and keeps them loaded permanently afterward so the course
    // stays intact even with nobody standing on it.
    const dim = world.getDimension(DIMENSION_ID);
    const name = `pk_${course.id}`;
    try {
        dim.runCommand(`tickingarea remove ${name}`);
    } catch (e) {
        // fine - didn't exist yet
    }
    try {
        dim.runCommand(
            `tickingarea add ${bounds.minX} ${bounds.minY} ${bounds.minZ} ${bounds.maxX} ${bounds.maxY} ${bounds.maxZ} ${name}`
        );
    } catch (e) {
        console.warn(`[Shop] parkour course "${course.id}" failed to create ticking area: ` + e);
    }
}

function buildCourse(course) {
    const points = buildPath(course.originX, course.originZ, course.vectors);
    course.points = points;

    // Bounds are needed up front now (not just at the end) so we can force
    // the region to load/generate before placing anything in it.
    const xs = points.map(p => p.x), ys = points.map(p => p.y), zs = points.map(p => p.z);
    course.bounds = {
        minX: Math.min(...xs) - 3, maxX: Math.max(...xs) + 3,
        minY: Math.min(...ys) - FALL_MARGIN, maxY: Math.max(...ys) + 10,
        minZ: Math.min(...zs) - 3, maxZ: Math.max(...zs) + 3,
    };

    // THE ACTUAL "why are blocks allowed" BUG: the place/break protection
    // used to only cover course.bounds, which hugs the path with just a
    // 3-block margin. That's enough to stop someone from placing blocks
    // ON the course, but it does nothing to stop someone building a
    // staircase/pillar up from the ground alongside it and just walking
    // in from outside that thin margin - which is unprotected AND never
    // gets swept, so it sits there forever. noBuildBounds is a much
    // bigger buffer around the same course, used for place/break
    // cancellation and for a one-time deep cleanup sweep, so approaches
    // like that get blocked and cleared too. Deliberately NOT extended
    // all the way down to bedrock - these courses sit at BASE_Y=150,
    // clear of normal terrain, but sweeping too far down risks deleting
    // actual generated terrain (hills, trees) far below instead of just
    // a cheesed staircase.
    course.noBuildBounds = {
        minX: course.bounds.minX - NO_BUILD_MARGIN, maxX: course.bounds.maxX + NO_BUILD_MARGIN,
        minY: course.bounds.minY - NO_BUILD_DOWN_MARGIN, maxY: course.bounds.maxY + NO_BUILD_UP_MARGIN,
        minZ: course.bounds.minZ - NO_BUILD_MARGIN, maxZ: course.bounds.maxZ + NO_BUILD_MARGIN,
    };

    ensureCourseLoaded(course, course.bounds);

    // Tracks every coordinate that's SUPPOSED to be solid on this course
    // ("x,y,z" -> expected blockId). sweepStrayBlocks() below uses this to
    // tell "part of the course" apart from "someone placed this" - anything
    // solid inside course.bounds that isn't in this map gets cleared.
    const expectedBlocks = new Map();
    const markExpected = (x, y, z, blockId) => expectedBlocks.set(`${x},${y},${z}`, blockId);

    // 3x3 start platform, one layer thick, so landing on it is forgiving.
    const start = points[0];
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            setBlock(start.x + dx, start.y, start.z + dz, course.block);
            markExpected(start.x + dx, start.y, start.z + dz, course.block);
        }
    }

    const checkpoints = [{ index: 0, point: start }];
    for (let i = 1; i < points.length; i++) {
        const isLast = i === points.length - 1;
        const isCheckpoint = !isLast && i % course.checkpointEvery === 0;
        const blockId = isLast ? FINISH_BLOCK : isCheckpoint ? CHECKPOINT_BLOCK : course.block;
        setBlock(points[i].x, points[i].y, points[i].z, blockId);
        markExpected(points[i].x, points[i].y, points[i].z, blockId);
        if (isCheckpoint) checkpoints.push({ index: i, point: points[i] });
    }

    course.checkpoints = checkpoints;
    course.finish = points[points.length - 1];
    course.expectedBlocks = expectedBlocks;
}

// Clears out anything inside `bounds` that isn't part of the intended
// build - i.e. blocks players placed (or that got left behind from before
// the place/break protection below existed). This is what actually digs
// people out if they're already boxed in by stray blocks on a course right
// now; the protection hooks further down only stop it from happening again.
// Runs as a background job (system.runJob) because a course's bounding box
// can be tens of thousands of blocks - doing it all in one tick would
// freeze the server. `bounds` defaults to the course's own tight bounds,
// but can be passed course.noBuildBounds for a deeper (and slower) pass.
function* sweepStrayBlocksJob(course, bounds) {
    const b = bounds || course.bounds;
    const expected = course.expectedBlocks;
    const dim = world.getDimension(DIMENSION_ID);
    let ticked = 0;
    for (let x = b.minX; x <= b.maxX; x++) {
        for (let y = b.minY; y <= b.maxY; y++) {
            for (let z = b.minZ; z <= b.maxZ; z++) {
                const expectedId = expected.get(`${x},${y},${z}`);
                try {
                    const block = dim.getBlock({ x, y, z });
                    if (block) {
                        if (expectedId) {
                            if (block.typeId !== expectedId) {
                                block.setPermutation(BlockPermutation.resolve(expectedId));
                            }
                        } else if (block.typeId !== "minecraft:air") {
                            // Not part of the course and not air - someone
                            // placed it. Take it back out.
                            block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                        }
                    }
                } catch (e) {
                    // chunk not loaded / edge of world - skip, non-fatal
                }
                ticked++;
                if (ticked % 400 === 0) yield;
            }
        }
    }
}

function sweepStrayBlocks(course, bounds) {
    try {
        system.runJob(sweepStrayBlocksJob(course, bounds));
    } catch (e) {
        console.warn(`[Shop] parkour course "${course.id}" stray-block sweep failed to start: ` + e);
    }
}

function generateAllCourses() {
    for (const course of COURSES) {
        try {
            buildCourse(course);
            sweepStrayBlocks(course); // fast pass over the tight path bounds
            sweepStrayBlocks(course, course.noBuildBounds); // slower deep clean over the wider buffer, catches existing staircases/pillars
        } catch (e) {
            console.warn(`[Shop] parkour course "${course.id}" failed to build: ` + e);
        }
    }
}

function isInsideCourseBounds(dimensionId, location, course) {
    if (dimensionId !== DIMENSION_ID || !course.bounds) return false;
    const b = course.bounds;
    return location.x >= b.minX && location.x <= b.maxX
        && location.y >= b.minY && location.y <= b.maxY
        && location.z >= b.minZ && location.z <= b.maxZ;
}

function isInsideAnyCourse(dimensionId, location) {
    return COURSES.some(c => isInsideCourseBounds(dimensionId, location, c));
}

// Wider check used specifically for place/break protection - this is what
// actually stops someone from building a staircase in from outside the
// tight course bounds (the gap that let blocks sit there un-swept before).
function isInsideCourseNoBuildZone(dimensionId, location, course) {
    if (dimensionId !== DIMENSION_ID || !course.noBuildBounds) return false;
    const b = course.noBuildBounds;
    return location.x >= b.minX && location.x <= b.maxX
        && location.y >= b.minY && location.y <= b.maxY
        && location.z >= b.minZ && location.z <= b.maxZ;
}

function isInsideAnyCourseNoBuildZone(dimensionId, location) {
    return COURSES.some(c => isInsideCourseNoBuildZone(dimensionId, location, c));
}

/* ================= PROTECTION & FALL SAFETY ================= */
// Same reasoning as mine.js: keep the course looking like a course (no
// placing/breaking blocks on it), and make falls harmless since the whole
// point is jumping around blindly trying again, not fall damage.

try {
    world.beforeEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideAnyCourseNoBuildZone(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't place blocks near a parkour course.");
        }
    });
} catch (err) {
    console.warn("[Shop] parkour playerPlaceBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerBreakBlock.subscribe(e => {
        if (isInsideAnyCourseNoBuildZone(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't break blocks near a parkour course.");
        }
    });
} catch (err) {
    console.warn("[Shop] parkour playerBreakBlock hook failed to register: " + err);
}

// Backup for the placeBlock cancel above. beforeEvents.playerPlaceBlock
// cancellation is the normal line of defense, but it's a single point of
// failure - if it's ever skipped (e.g. a multi-block item, or the event
// just not firing for some placement method), this after-event catches
// the block that actually landed and immediately rips it back out instead
// of letting it sit there and box someone in.
try {
    world.afterEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideAnyCourseNoBuildZone(e.dimension.id, e.block.location)) {
            try {
                e.block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                e.player.sendMessage("§cThat block was removed - the parkour course can't be built on.");
            } catch (err) {
                // non-fatal
            }
        }
    });
} catch (err) {
    console.warn("[Shop] parkour playerPlaceBlock after-event backup failed to register: " + err);
}

// Bucket placement (water/lava/powder snow) doesn't fire playerPlaceBlock
// in Bedrock - it's a separate mechanic that slips right past the hook
// above, which is how people were dumping water/lava on the course.
const LIQUID_BUCKETS = new Set([
    "minecraft:water_bucket",
    "minecraft:lava_bucket",
    "minecraft:powder_snow_bucket",
]);

function faceOffset(face) {
    switch (face) {
        case "Up": return { x: 0, y: 1, z: 0 };
        case "Down": return { x: 0, y: -1, z: 0 };
        case "North": return { x: 0, y: 0, z: -1 };
        case "South": return { x: 0, y: 0, z: 1 };
        case "East": return { x: 1, y: 0, z: 0 };
        case "West": return { x: -1, y: 0, z: 0 };
        default: return { x: 0, y: 0, z: 0 };
    }
}

// THE ACTUAL BUG: this used to gate on the PLAYER'S OWN location
// (isInsideAnyCourse(e.source.location)) via the itemUse event. Buckets
// have several blocks of reach, and the course bounds only pad the path by
// 3 blocks - so someone standing just outside course.bounds could still
// aim a bucket in and empty it onto the course, completely unflagged,
// since their own feet were never inside the bounds. That's almost
// certainly how lava/water ended up on the course despite this "protection"
// existing - lava especially can't be punched out by hand, so it can trap
// someone at a checkpoint until it burns out or an admin intervenes.
//
// playerInteractWithBlock fires with the actual block being targeted, so
// we check the clicked block AND the block the liquid will land in (one
// step off the clicked face) against course bounds - not the player.
try {
    world.beforeEvents.playerInteractWithBlock.subscribe(e => {
        if (!LIQUID_BUCKETS.has(e.itemStack?.typeId)) return;
        const off = faceOffset(e.blockFace);
        const target = {
            x: e.block.location.x + off.x,
            y: e.block.location.y + off.y,
            z: e.block.location.z + off.z,
        };
        if (isInsideAnyCourseNoBuildZone(e.dimension.id, e.block.location) || isInsideAnyCourseNoBuildZone(e.dimension.id, target)) {
            e.cancel = true;
            e.player.sendMessage("§cNo buckets on the parkour course.");
        }
    });
} catch (err) {
    console.warn("[Shop] parkour playerInteractWithBlock (bucket) hook failed to register: " + err);
}

// Anything here would let someone skip jumps outright (Ender Pearl/Eye of
// Ender teleporting past gaps) or fake a legit time with an artificial
// speed/jump boost (drinking a potion, or a splash/lingering one thrown at
// their own feet) - same "not a real completion" problem the Elytra check
// above exists to stop, just via different items.
const BANNED_COURSE_ITEMS = new Set([
    "minecraft:potion",
    "minecraft:splash_potion",
    "minecraft:lingering_potion",
    "minecraft:ender_pearl",
    "minecraft:ender_eye",
]);

try {
    world.beforeEvents.itemUse.subscribe(e => {
        const onCourse = isInsideAnyCourse(e.source.dimension.id, e.source.location);
        const hasActiveRun = activeRuns.has(e.source.name);
        if (!onCourse && !hasActiveRun) return;
        if (e.itemStack?.typeId === "minecraft:elytra") {
            // Catches right-click-equipping an Elytra before it's even on -
            // the per-tick strip in tickRunners is the backup for anything
            // that equips it another way (e.g. dragging it into the armor
            // slot in the inventory screen, which doesn't fire this event).
            e.cancel = true;
            e.source.sendMessage("§cElytras aren't allowed on parkour courses.");
            return;
        }
        if (BANNED_COURSE_ITEMS.has(e.itemStack?.typeId)) {
            e.cancel = true;
            e.source.sendMessage("§cPotions and Ender Pearls/Eyes aren't allowed on parkour courses.");
        }
    });
} catch (err) {
    console.warn("[Shop] parkour itemUse (elytra/potion/pearl) hook failed to register: " + err);
}

try {
    world.afterEvents.entityHurt.subscribe(event => {
        const { hurtEntity, damage } = event;
        if (hurtEntity.typeId !== "minecraft:player") return;
        try {
            const onCourse = isInsideAnyCourse(hurtEntity.dimension.id, hurtEntity.location);
            const hasActiveRun = activeRuns.has(hurtEntity.name);
            if (!onCourse && !hasActiveRun) return;
            // Originally only healed fall damage back ("falling off a
            // course never hurts"). But stray water/lava that slips past
            // the placement guards can drown or burn someone at a
            // checkpoint - and since they get teleported straight back to
            // that same spot on every fall/reset, it can kill them over
            // and over before anyone gets a chance to clean it up. A
            // course is supposed to be entirely safe, so this now heals
            // back ANY damage taken while on a course or mid-run, not
            // just falls.
            const health = hurtEntity.getComponent("minecraft:health");
            if (health) health.setCurrentValue(Math.min(health.currentValue + damage, health.effectiveMax));
            // A melee hit shoves the target before this after-event even
            // fires, so healing the health back alone still left people
            // getting knocked off the course. Zeroing velocity right after
            // cancels that shove in the same tick it happened.
            hurtEntity.clearVelocity();
        } catch (e) {
            // non-fatal
        }
    });
} catch (err) {
    console.warn("[Shop] parkour damage protection hook failed to register: " + err);
}

// Fishing rods don't deal damage when they hook/reel in a player, so the
// entityHurt heal-back above never sees a rod pull - it never fires. This
// is a separate, tick-based backstop: track each protected player's
// horizontal velocity and cancel it the moment it spikes hard in one tick,
// which is what both a melee knockback AND a fishing-rod reel-in look like
// (as opposed to a player's own sprint-jump, which ramps up gradually).
const lastHorizVelocity = new Map();
const lastKnockbackMsgAt = new Map();

function isProtectedFromPvp(player) {
    return activeRuns.has(player.name) || isInsideAnyCourse(player.dimension.id, player.location);
}

function tickPvpProtection() {
    for (const player of world.getAllPlayers()) {
        if (!isProtectedFromPvp(player)) {
            lastHorizVelocity.delete(player.name);
            continue;
        }
        try {
            const vel = player.getVelocity();
            const prev = lastHorizVelocity.get(player.name);
            lastHorizVelocity.set(player.name, { x: vel.x, z: vel.z });
            if (!prev) continue;
            const dx = vel.x - prev.x, dz = vel.z - prev.z;
            const suddenAccel = Math.sqrt(dx * dx + dz * dz);
            if (suddenAccel > KNOCKBACK_ACCEL_THRESHOLD) {
                player.clearVelocity();
                lastHorizVelocity.set(player.name, { x: 0, z: 0 });
                const now = Date.now();
                const lastMsg = lastKnockbackMsgAt.get(player.name) || 0;
                if (now - lastMsg > 1500) {
                    lastKnockbackMsgAt.set(player.name, now);
                    player.sendMessage("§b🛡 You're protected from PvP hits, knockback, and fishing rod pulls while on a parkour course.");
                }
            }
        } catch (e) {
            // non-fatal
        }
    }
}

// Any stray liquid/hazard block that ends up within a couple blocks of an
// active runner gets ripped out immediately, every tick pass. This is the
// fast, targeted backstop - it catches things right where a player
// actually is (e.g. a flooded checkpoint they keep getting teleported
// back into) without waiting on the slower full-bounds sweep.
const HAZARD_BLOCKS = new Set([
    "minecraft:water",
    "minecraft:flowing_water",
    "minecraft:lava",
    "minecraft:flowing_lava",
    "minecraft:powder_snow",
]);

function clearHazardsNear(dim, loc) {
    const cx = Math.floor(loc.x), cy = Math.floor(loc.y), cz = Math.floor(loc.z);
    for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
            for (let dz = -2; dz <= 2; dz++) {
                try {
                    const block = dim.getBlock({ x: cx + dx, y: cy + dy, z: cz + dz });
                    if (block && HAZARD_BLOCKS.has(block.typeId)) {
                        block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                    }
                } catch (e) {
                    // non-fatal - chunk edge / not loaded
                }
            }
        }
    }
}

/* ================= RUNS ================= */
// Keyed by player name (same convention money.js/transactionLog.js use
// elsewhere) rather than entity id, since names are the stable identifier
// used throughout the rest of the addon.
const activeRuns = new Map();

function distSq(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz;
}

// Confirms the course's start platform is actually solid, not just that
// buildCourse() ran without throwing. Standing a player on the course is
// the one thing that reliably forces that chunk to be loaded, so this
// check (and the rebuild it triggers below) is the real safety net -
// everything generateAllCourses() does at startup is best-effort only.
function courseLooksBuilt(course) {
    try {
        const dim = world.getDimension(DIMENSION_ID);
        const start = course.points[0];
        const block = dim.getBlock({ x: start.x, y: start.y, z: start.z });
        return !!block && block.typeId === course.block;
    } catch (e) {
        return false;
    }
}

// THE OTHER ACTUAL BUG: there used to be no way out of a run at all short
// of finishing the course. Falling just resets you to your last checkpoint
// ON THE SAME COURSE (by design - that's the whole point of checkpoints),
// it was never an exit. And startRun() below refused to start anything else
// while activeRuns still had you, with no alternative offered. If you
// started the wrong course, needed to go do something else, or just wanted
// out, there was nothing to do but grind the whole course to the finish
// block. This teleports back to wherever the player actually was before
// they started (falling back to their world spawn point if that's ever
// missing/invalid) and clears their run state.
function leaveRun(player) {
    const state = activeRuns.get(player.name);
    if (!state) {
        player.sendMessage("§cYou're not currently on a parkour run.");
        return;
    }
    activeRuns.delete(player.name);
    try {
        const dim = world.getDimension(state.returnDimensionId || "minecraft:overworld");
        player.teleport(state.returnLoc, { dimension: dim });
    } catch (e) {
        try {
            const spawn = player.getSpawnPoint();
            if (spawn) player.teleport(spawn, { dimension: world.getDimension(spawn.dimension?.id || "minecraft:overworld") });
        } catch (e2) {
            // last resort - just leave them where they are with the run
            // cleared rather than throwing, since that would leave
            // activeRuns in a broken half-cleaned state
        }
    }
    player.sendMessage("§7You left the course.");
}

function startRun(player, course) {
    if (activeRuns.has(player.name)) {
        player.sendMessage("§cYou're already mid-run - open the Parkour menu to leave, or finish/fall off first.");
        return;
    }
    const equippable = player.getComponent("minecraft:equippable");
    const chest = equippable && equippable.getEquipment("Chest");
    if (chest && chest.typeId === "minecraft:elytra") {
        player.sendMessage("§cTake off your Elytra before starting a parkour run.");
        return;
    }

    // Remember where the player actually was before teleporting them out to
    // the course (and which dimension), so leaveRun() below has somewhere
    // real to send them back to instead of nowhere. This is what was
    // missing before - once you were on a course, there was no stored
    // "away" location and no menu option to use it, so the only ways out
    // were falling (which just loops you back onto the SAME course) or
    // finishing it outright.
    const returnLoc = { x: player.location.x, y: player.location.y, z: player.location.z };
    const returnDimensionId = player.dimension.id;

    beginRun(player, course, returnLoc, returnDimensionId);
    player.sendMessage(`§aStarting ${course.name} §7(${course.difficulty}§7)§r§a - good luck!${rushLine(course)}`);
}

// Shared by startRun (fresh run, from wherever the player was standing)
// and finishRun's auto-restart (same course again, but keeps the ORIGINAL
// pre-run return location instead of overwriting it with the finish
// platform - so "Leave Course" still sends you back to where you actually
// came from, not to a lap you never asked to start).
function beginRun(player, course, returnLoc, returnDimensionId) {
    const start = course.points[0];
    const startLoc = { x: start.x + 0.5, y: start.y + 1, z: start.z + 0.5 };
    player.teleport(startLoc, { dimension: world.getDimension(DIMENSION_ID) });
    activeRuns.set(player.name, {
        courseId: course.id,
        // Left null on purpose - the clock doesn't start on teleport
        // (you land facing whichever way you were already facing and
        // have to turn around first, which was eating into your time for
        // free). tickRunners below sets this the first tick it sees you
        // actually move away from startLoc.
        startedAt: null,
        started: false,
        startLoc,
        checkpointOrder: 0,
        lastCheckpointLoc: startLoc,
        returnLoc,
        returnDimensionId,
    });

    // Give the teleport a few ticks to actually load the chunk around the
    // player, then confirm the course is really there. If it isn't (the
    // startup build silently failed, which is exactly what kept happening),
    // rebuild it right now - the player standing on it guarantees this
    // rebuild will actually stick, unlike the from-a-distance attempt at
    // world start.
    system.runTimeout(() => {
        if (courseLooksBuilt(course)) return;
        try {
            buildCourse(course);
            sweepStrayBlocks(course);
        } catch (e) {
            console.warn(`[Shop] parkour course "${course.id}" rebuild-on-start failed: ` + e);
        }
        if (courseLooksBuilt(course)) {
            player.sendMessage("§7(Course had to regenerate under you - you're good, keep going!)");
        } else {
            player.sendMessage("§cThis course isn't loading properly right now. Fly/walk closer to the course area and try again, or tell an admin.");
        }
    }, 10);
}

function rushLine(course) {
    const rush = loadParkourRush();
    return rush && Date.now() < rush.endsAt && rush.courseId === course.id
        ? `\n§b⚡ Parkour Rush is live on this course - first to finish wins §a${rush.reward} ZMC§b!`
        : "";
}

export function formatTime(ms) {
    return (ms / 1000).toFixed(2) + "s";
}

/* ---- personal bests, stored per-course as a small JSON leaderboard ---- */
function bestTimesKey(course) {
    return `parkour_best_${course.id}`;
}

function loadBestTimes(course) {
    try {
        const raw = world.getDynamicProperty(bestTimesKey(course));
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveBestTimes(course, list) {
    try {
        world.setDynamicProperty(bestTimesKey(course), JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save parkour best times: " + e);
    }
}

function recordTime(player, course, ms) {
    const list = loadBestTimes(course);
    const existing = list.find(e => e.name === player.name);
    let isPersonalBest = false;
    if (!existing) {
        list.push({ name: player.name, ms });
        isPersonalBest = true;
    } else if (ms < existing.ms) {
        existing.ms = ms;
        isPersonalBest = true;
    }
    list.sort((a, b) => a.ms - b.ms);
    saveBestTimes(course, list.slice(0, 20));
    const rank = list.findIndex(e => e.name === player.name) + 1;
    return { isPersonalBest, rank };
}

// Same "you just cracked the podium" messaging shape used in pvpArena.js
// for its wins/streak boards.
function rankAnnouncement(rank) {
    if (rank === 1) return "§6§l🥇 You're now #1 on this course!";
    if (rank <= 3) return `§e🥈 Top 3! (#${rank})`;
    if (rank <= 5) return `§aTop 5! (#${rank})`;
    return null;
}

function getPersonalBest(player, course) {
    const entry = loadBestTimes(course).find(e => e.name === player.name);
    return entry ? entry.ms : null;
}

// Admin cleanup: leaderboard times were being set by players gliding an
// Elytra across the course before that was blocked (start-of-run check,
// mid-run strip, and course-wide itemUse cancel all added above) - times
// set that way are far faster than anything jumped legitimately, so the
// leaderboard is effectively unbeatable now until those old entries are
// gone. These let an admin wipe a single course's board (every player's
// time on it) or pull out just one name, without touching the other
// courses' boards or anything else stored on the world.
export function adminClearCourseLeaderboard(course) {
    saveBestTimes(course, []);
}

export function adminRemoveLeaderboardEntry(course, playerName) {
    const target = playerName.trim().toLowerCase();
    const list = loadBestTimes(course).filter(e => e.name.toLowerCase() !== target);
    saveBestTimes(course, list);
}

export function getLeaderboardEntries(course) {
    return loadBestTimes(course);
}

function finishRun(player, course, state) {
    const elapsedMs = Date.now() - state.startedAt;
    activeRuns.delete(player.name);
    const { isPersonalBest, rank } = recordTime(player, course, elapsedMs);
    const pbTag = isPersonalBest ? " §e(New personal best!)" : "";
    const badge = isPersonalBest ? rankAnnouncement(rank) : null;
    const badgeLine = badge ? `\n${badge}` : "";

    const rush = loadParkourRush();
    if (rush && rush.courseId === course.id && Date.now() < rush.endsAt && !rush.winnerName) {
        rush.winnerName = player.name;
        saveParkourRush(null);
        addMoney(player, rush.reward);
        logTransaction("event", player.name, `won Parkour Rush on ${course.name} (${formatTime(elapsedMs)})`, rush.reward);
        recordEvent("parkour", "won", player.name, `${course.name}, ${formatTime(elapsedMs)}`);
        world.sendMessage(`§b§l🏁 PARKOUR RUSH WON!§r §b${player.name} finished ${course.name} in ${formatTime(elapsedMs)} and takes home §a${rush.reward} ZMC§b!`);
        if (badge) player.sendMessage(badge);
    } else {
        player.sendMessage(`§a🏁 Finished ${course.name} in §f${formatTime(elapsedMs)}§a!${pbTag}${badgeLine}`);
    }

    // Straight back to the start of the same course instead of leaving the
    // player standing on the finish block - reuses the return location
    // captured when they FIRST started, not the finish platform, so
    // "Leave Course" still sends them back to wherever they actually came
    // from even after several automatic laps.
    beginRun(player, course, state.returnLoc, state.returnDimensionId);
    player.sendMessage(`§7Course restarting - go again!${rushLine(course)}`);
}

// Blocks the obvious exploit: startRun() only checks for an equipped
// Elytra at the moment a run begins, so nothing stopped someone from
// starting bare-chested and then equipping one mid-run to just glide over
// every gap instead of jumping. Called every tick for active runners -
// if one's equipped, it gets taken right back off and handed back.
function stripElytraIfEquipped(player) {
    try {
        const equippable = player.getComponent("minecraft:equippable");
        if (!equippable) return false;
        const chest = equippable.getEquipment("Chest");
        if (chest && chest.typeId === "minecraft:elytra") {
            equippable.setEquipment("Chest", undefined);
            const inv = player.getComponent("minecraft:inventory");
            if (inv && inv.container) inv.container.addItem(chest);
            return true;
        }
    } catch (e) {
        // non-fatal
    }
    return false;
}

// Same idea as stripElytraIfEquipped, for effects instead of gear. The
// itemUse block above stops drinking/throwing one of these WHILE on a
// course or mid-run, but it can't stop someone from chugging a Speed or
// Jump Boost potion right before starting (they're not on the course or
// in activeRuns yet at that point) and carrying the effect in with them.
// Stripping it every tick for active runners closes that gap.
const BANNED_COURSE_EFFECTS = ["speed", "jump_boost", "slow_falling", "levitation"];

function stripBannedEffectsIfPresent(player) {
    let stripped = false;
    for (const effectId of BANNED_COURSE_EFFECTS) {
        try {
            if (player.getEffect(effectId)) {
                player.removeEffect(effectId);
                stripped = true;
            }
        } catch (e) {
            // non-fatal
        }
    }
    return stripped;
}

function tickRunners() {
    if (activeRuns.size === 0) return;

    // Hazard-clearing is a 5x5x5 (125 block) scan - fine once, expensive at
    // 20x/second per active runner. Every 4 ticks (5x/sec) is still fast
    // enough that a hazard block is gone well before a player could ever
    // reach it, but cuts this loop's heaviest cost by 75%.
    const clearHazardsThisTick = system.currentTick % 4 === 0;

    for (const player of world.getAllPlayers()) {
        const state = activeRuns.get(player.name);
        if (!state) continue;
        const course = COURSES.find(c => c.id === state.courseId);
        if (!course) {
            activeRuns.delete(player.name);
            continue;
        }
        const loc = player.location;

        if (clearHazardsThisTick) clearHazardsNear(player.dimension, loc);

        if (stripElytraIfEquipped(player)) {
            player.sendMessage("§cElytras aren't allowed on parkour courses - it's been taken back off.");
        }

        if (stripBannedEffectsIfPresent(player)) {
            player.sendMessage("§cSpeed/Jump Boost/Slow Falling/Levitation effects were removed - they're not allowed on parkour courses.");
        }

        if (!state.started) {
            if (distSq(loc, state.startLoc) > START_MOVE_THRESHOLD * START_MOVE_THRESHOLD) {
                state.started = true;
                state.startedAt = Date.now();
            } else {
                try {
                    player.onScreenDisplay.setActionBar("§eMove to start the timer!");
                } catch (e) {
                    // non-fatal
                }
                continue;
            }
        }

        // Live timer - the action bar is the standard "always visible,
        // never spammy" HUD spot the rest of this pack already uses
        // (mailbox/leveling/passiveIncome all do the same thing), so this
        // doesn't need its own scoreboard or title spam to be readable
        // mid-jump.
        try {
            const elapsedMs = Date.now() - state.startedAt;
            player.onScreenDisplay.setActionBar(`§b⏱ ${formatTime(elapsedMs)} §7| Checkpoint §f${state.checkpointOrder}§7/§f${course.checkpoints.length - 1}`);
        } catch (e) {
            // non-fatal
        }

        if (loc.y < course.bounds.minY + FALL_MARGIN) {
            player.teleport(state.lastCheckpointLoc, { dimension: world.getDimension(DIMENSION_ID) });
            if (state.checkpointOrder === 0) {
                // No checkpoint reached yet this run - falling back to the
                // start used to leave the clock still running from the
                // original start, silently charging time for the fall and
                // walk back. Re-arm the same "move to start the timer" gate
                // beginRun() uses so it starts fresh from whenever they
                // actually get moving again.
                state.started = false;
                state.startedAt = null;
                player.sendMessage("§cYou fell before reaching a checkpoint - timer reset!");
            } else {
                player.sendMessage("§cYou fell! Back to your last checkpoint.");
            }
            // Same self-heal as startRun - if the course isn't actually
            // solid, rebuild it now while the player is right here to
            // guarantee the chunk is loaded, instead of letting them loop
            // through empty air forever.
            if (!courseLooksBuilt(course)) {
                try {
                    buildCourse(course);
                    sweepStrayBlocks(course);
                } catch (e) {
                    console.warn(`[Shop] parkour course "${course.id}" rebuild-on-fall failed: ` + e);
                }
                player.sendMessage(
                    courseLooksBuilt(course)
                        ? "§7(Course regenerated - keep going!)"
                        : "§cThis course keeps failing to load. Please tell an admin - try a different course for now."
                );
            }
            continue;
        }

        // THE CHECKPOINT BUG: this used to only ever test the SINGLE next
        // checkpoint in order (state.checkpointOrder + 1). tickRunners only
        // samples position every few ticks, so a fast jump landing briefly
        // on a checkpoint - or one that clears a checkpoint block and lands
        // past it, closer to the checkpoint after - could get sampled on a
        // tick where the player is already near/at the NEXT checkpoint
        // instead. Since that later one didn't match, nothing registered:
        // the checkpoint you were visibly standing on just never saved.
        // Checking every checkpoint still ahead (not only the very next)
        // and jumping forward to the furthest one currently in range fixes
        // that, while still refusing to count anything not yet reached.
        let reachedIdx = -1;
        for (let idx = state.checkpointOrder + 1; idx < course.checkpoints.length; idx++) {
            const cp = course.checkpoints[idx];
            if (distSq(loc, cp.point) <= CHECKPOINT_RADIUS * CHECKPOINT_RADIUS) reachedIdx = idx;
        }
        if (reachedIdx !== -1) {
            state.checkpointOrder = reachedIdx;
            const cpPoint = course.checkpoints[reachedIdx].point;
            state.lastCheckpointLoc = { x: cpPoint.x + 0.5, y: cpPoint.y + 1, z: cpPoint.z + 0.5 };
            player.sendMessage(`§bCheckpoint ${reachedIdx}/${course.checkpoints.length - 1}!`);
            continue;
        }

        if (distSq(loc, course.finish) <= FINISH_RADIUS * FINISH_RADIUS) {
            finishRun(player, course, state);
        }
    }
}

/* ================= PARKOUR RUSH EVENT ================= */
const RUSH_KEY = "parkour_rush_state";

function loadParkourRush() {
    try {
        const raw = world.getDynamicProperty(RUSH_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveParkourRush(state) {
    try {
        world.setDynamicProperty(RUSH_KEY, state ? JSON.stringify(state) : undefined);
    } catch (e) {
        console.warn("[Shop] failed to save parkour rush state: " + e);
    }
}

function endParkourRushExpired(courseId, endsAt) {
    const rush = loadParkourRush();
    if (!rush || rush.courseId !== courseId || rush.endsAt !== endsAt) return; // already ended/won
    saveParkourRush(null);
    const course = COURSES.find(c => c.id === courseId);
    world.sendMessage(`§7⛳ Parkour Rush on ${course ? course.name : "the course"} has ended - nobody finished in time.`);
}

export function startParkourRush(durationMs) {
    const course = COURSES[Math.floor(Math.random() * COURSES.length)];
    const endsAt = Date.now() + durationMs;
    saveParkourRush({ courseId: course.id, endsAt, reward: course.reward, winnerName: null });
    system.runTimeout(() => endParkourRushExpired(course.id, endsAt), Math.round(durationMs / 50));
    return course;
}

export function isParkourRushActive() {
    const rush = loadParkourRush();
    if (!rush) return false;
    if (Date.now() >= rush.endsAt) {
        saveParkourRush(null);
        return false;
    }
    return true;
}

export function getParkourRushEndsAt() {
    const rush = loadParkourRush();
    return rush ? rush.endsAt : 0;
}

export function forceEndParkourRush() {
    const rush = loadParkourRush();
    if (!rush) return;
    saveParkourRush(null);
    const course = COURSES.find(c => c.id === rush.courseId);
    world.sendMessage(`§7⛳ Parkour Rush on ${course ? course.name : "the course"} was ended early by an admin.`);
}

/* ================= MENU ================= */

// Top 5 recorded times for a course - loadBestTimes() already sorts
// ascending by ms, so this is just the front slice of the list.
function getTopFive(course) {
    return loadBestTimes(course).slice(0, 5);
}

export function showParkourLeaderboard(player, onBack) {
    const medal = (i) => (i === 0 ? "§6🥇" : i === 1 ? "§7🥈" : i === 2 ? "§c🥉" : `§7${i + 1}.`);
    let body = "§7Top 5 fastest times on each course.\n";
    COURSES.forEach(course => {
        const top5 = getTopFive(course);
        body += `\n${course.difficulty} §r§l${course.name}\n`;
        body += top5.length
            ? top5.map((e, i) => `${medal(i)} §r${e.name} §7- §f${formatTime(e.ms)}`).join("\n") + "\n"
            : "§7No times recorded yet.\n";
    });

    const form = new ActionFormData().title("§l§6Parkour Leaderboard").body(body);
    form.button("§7« Back", "textures/ui/arrow_left");

    form.show(player)
        .then(r => {
            if (r.canceled) return;
            if (onBack) onBack(player);
        })
        .catch(e => console.warn("[Shop] parkour leaderboard menu error: " + e));
}

// Mid-run version of the menu - fix for "can't get out unless I finish":
// reopening the shop and going to Parkour while activeRuns still has you
// used to just land back on the normal course-picker, and picking ANY
// course (including the one you're already on) got refused by startRun()'s
// "already mid-run" check with no other way out offered. Now it's a
// dedicated screen with an actual exit.
function showActiveRunMenu(player, course, state, onBack) {
    const timeText = state.started ? `§f${formatTime(Date.now() - state.startedAt)}§7 so far` : "§7not started yet - move to begin the timer";
    const body = `§7You're mid-run on ${course.difficulty} §r§7${course.name} §7(${timeText}, checkpoint ${state.checkpointOrder}/${course.checkpoints.length - 1}).`;

    const form = new ActionFormData().title("§l§3Parkour").body(body);
    form.button("§aKeep Going");
    form.button("§c🏳 Leave Course");
    form.button("§7« Back", "textures/ui/arrow_left");

    form.show(player)
        .then(r => {
            if (r.canceled) return;
            if (r.selection === 0) return; // just close the menu, run continues
            if (r.selection === 1) return leaveRun(player);
            if (onBack) onBack(player);
        })
        .catch(e => console.warn("[Shop] parkour active-run menu error: " + e));
}

export function showParkourMenu(player, onBack) {
    const activeState = activeRuns.get(player.name);
    if (activeState) {
        const activeCourse = COURSES.find(c => c.id === activeState.courseId);
        if (activeCourse) return showActiveRunMenu(player, activeCourse, activeState, onBack);
        // Course lookup failed somehow - don't strand the player behind a
        // dead run, just clear it and fall through to the normal menu.
        activeRuns.delete(player.name);
    }

    const rush = loadParkourRush();
    const rushActive = rush && Date.now() < rush.endsAt;

    let body = "§7Race the clock across 4 courses. Fall? No damage - you're just sent back to your last checkpoint.\n";
    if (rushActive) {
        const rushCourse = COURSES.find(c => c.id === rush.courseId);
        const remainMin = Math.max(1, Math.ceil((rush.endsAt - Date.now()) / 60000));
        body += `\n§b§l⚡ PARKOUR RUSH LIVE:§r §b${rushCourse.name} - first to finish wins §a${rush.reward} ZMC§b (~${remainMin}m left)`;
    }

    const form = new ActionFormData().title("§l§3Parkour").body(body);
    COURSES.forEach(course => {
        const best = getPersonalBest(player, course);
        const bestTag = best != null ? ` §7(PB: ${formatTime(best)})` : "";
        const liveTag = rushActive && rush.courseId === course.id ? " §b⚡LIVE" : "";
        form.button(`${course.difficulty} §r${course.name}${liveTag}${bestTag}`);
    });
    form.button("§6🏆 Leaderboard");
    form.button("§7« Back", "textures/ui/arrow_left");

    form.show(player)
        .then(r => {
            if (r.canceled) return;
            if (r.selection === COURSES.length) return showParkourLeaderboard(player, () => showParkourMenu(player, onBack));
            if (r.selection === COURSES.length + 1) return onBack ? onBack(player) : undefined;
            startRun(player, COURSES[r.selection]);
        })
        .catch(e => console.warn("[Shop] parkour menu error: " + e));
}

/* ================= STARTUP ================= */

export function startParkourSystem() {
    // Build on a deferred tick, not immediately at script load. Scripts
    // can't reliably place/read blocks the instant the world loads -
    // especially this far from spawn (x=20000+) where the chunk hasn't
    // been generated yet - which was silently breaking every course
    // (mine.js sidesteps the same issue with a staggered system.runTimeout
    // for its tiers; parkour just never got that treatment).
    system.run(() => generateAllCourses());
    // Was every 5 ticks (250ms). Checkpoints only register on whatever
    // tick actually samples the player standing in range, and a quick
    // parkour jump can clear a checkpoint's ~1.3-block radius in well
    // under 250ms - that gap is a big part of why checkpoints would
    // sometimes just never save even though the player was clearly on
    // them. Every tick is still cheap: tickRunners bails out instantly
    // when activeRuns is empty, and otherwise just does a few distance
    // checks per active runner.
    system.runInterval(tickRunners, 1);
    // Separate from tickRunners on purpose: PvP/knockback protection needs
    // to cover anyone standing anywhere on a course (e.g. queued up on the
    // start platform), not just players with an active timed run.
    system.runInterval(tickPvpProtection, 1);

    // A sweep at world start only cleans up what's already there THEN -
    // it doesn't stop new stray blocks/liquid from building up later
    // (e.g. water creeping in from just past a course's bounds well after
    // startup). Re-running it periodically keeps every course clean on
    // an ongoing basis instead of just once.
    system.runInterval(() => {
        for (const course of COURSES) {
            if (course.bounds) sweepStrayBlocks(course);
        }
    }, 6000); // ~5 minutes - cheap, tight path bounds only

    // The wider no-build zone is a lot more blocks, so it's swept far
    // less often - this is just an ongoing backstop in case something
    // manages to end up out there despite the placement ban (e.g. a
    // pushed/falling block drifting in from just past the edge).
    system.runInterval(() => {
        for (const course of COURSES) {
            if (course.noBuildBounds) sweepStrayBlocks(course, course.noBuildBounds);
        }
    }, 24000); // ~20 minutes
}
