// Private per-player mine. v3 rewrite.
//
// The old v2 design (see git history) was one shared 48x48 room per tier
// that everybody dug in together. That caused two real problems the person
// running the server reported:
//   1. Suffocation - a cell you were standing inside could regenerate
//      right on top of you a few seconds after you dug it out, because the
//      regen timer didn't know or care where players actually were.
//   2. Barely able to pick up ore - with several players digging the same
//      small room at once, drops got buried by regenerating blocks or lost
//      in the crowd before you could walk over them.
//
// This version gives every player their own private 5x5x5 room, far out
// in unused terrain, that only they can ever enter. The room fills with
// stone/deepslate filler everywhere, and every cell that regens rolls at
// the normal rare ore odds - but instead of ever placing a real ore block
// somewhere for you to go dig up, a roll that comes up ore is handed to
// you directly the instant it rolls (see rollAndPlace/giveOreDrop) and the
// cell itself just becomes filler. Same ore rate as a fully random room,
// just given to you the moment it spawns instead of making you go find
// and mine it. (An earlier version routed rolled ore onto a limited set of
// wall cells for you to mine - once those filled up, later rolls would
// silently overwrite and destroy whatever ore was still sitting there
// unmined, with no drop and no credit. Handing ore over the instant it
// rolls removes that failure mode entirely, since nothing ore-related ever
// sits around waiting to be overwritten.) That, plus the private-room
// change, gives us a few things for free:
//   - No other player is ever in your room, so "regenerate a mined cell"
//     only ever has to worry about ONE player's position - and we simply
//     refuse to regenerate a cell you're standing near, plus actively
//     clear you out if you're ever somehow buried anyway. Suffocation is
//     no longer possible.
//   - Ore never touches the ground - it's granted straight into your
//     inventory, or into your private Mine Stash if your inventory's full
//     (or Straight-to-Stash is on), the moment it rolls. Nothing sits on
//     the ground to get buried or missed, and nothing sits in the room
//     waiting to be mined either. Filler blocks (stone/deepslate) are
//     still real blocks you break yourself, so every existing XP/money
//     hook tied to breaking a block - passiveIncome.js, leveling.js -
//     still fires normally while you dig.
//
// Because each room is private and only ever has its owner standing in it,
// we don't need a 24/7 ticking area at all (Bedrock caps those at 10 per
// world, which would've been a hard wall on player count) - a player's own
// presence keeps their own chunk loaded, same as anywhere else in the
// world. The room is topped off (any non-air cell fixed) the moment you
// walk in, so it's always full on arrival regardless of what state it was
// left in.

import { world, system, BlockPermutation } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { getLevel } from "./leveling";
import { giveItem } from "./inventoryUtils";
import { addMoney } from "./money";
import { itemMap } from "./shopData";
import { computeTotal } from "./market";
import { checkJunkSellCap, recordSaleAndFlagIfSuspicious } from "./cheatWatch";
import { logTransaction } from "./transactionLog";
import { incrementQuestProgress } from "./dailyQuests";
import { isAutoSellOn, getAutoSellRequiredLevel } from "./autoSell";

/* ================= CONFIG ================= */

const DIMENSION_ID = "minecraft:overworld";

// Every room is exactly 5x5x5 (the "infinite" part is that every block
// quietly regrows a few seconds after it's mined, forever - the room never
// depletes and never needs to be "reset").
const ROOM = 5;

// Rooms sit high in the sky (well above build height) so building one
// never risks bleeding into a cave/ocean monument/lava pocket, and are
// laid out in a straight line along X, one slot per player, far from
// anything else on the map.
const BASE_X = 30000;
const BASE_Y = 200;
const BASE_Z = 30000;
const SLOT_SPACING = 16; // room (7 wide w/ shell) + doorway platform + margin
const MAX_RESERVED_SLOTS = 10000; // reserved strip for landClaims.js to avoid, see mineOverlapsXZ

const SHELL_MATERIAL = "minecraft:deepslate_bricks";
const DOORWAY_Z = 2; // relative index (0..ROOM-1) - center column
const DOORWAY_Y = [1, 2]; // relative indices - 2-tall opening

// The little platform just outside the doorway. Made generously sized with
// a railing around the open edges - the old version was a single 1x3 strip
// with nothing behind it, so stepping back just one extra pace off the
// doorway dropped you straight into a 200-block fall (rooms sit way up in
// the sky). Now there's real room to stand and a barrier you physically
// can't walk through.
const PAD_DEPTH = 5; // blocks out from the shell wall
const PAD_HALF_WIDTH = 2; // blocks each side of the doorway's center line
const RAILING_MATERIAL = "minecraft:iron_bars";

// How long after a block is mined before it regenerates, PROVIDED the
// player isn't standing right there (see PROTECT_RADIUS below). Every cell
// regrows as plain filler (ore is handed to you directly the moment it
// rolls - see giveOreDrop/rollAndPlace - it never sits in the room waiting
// to be mined), so there's no reason to hold this delay long just to give
// you time to spot ore anymore. Kept short so stone/deepslate refills fast
// and you're rarely waiting on the room instead of digging.
const RESPAWN_DELAY_TICKS = 15; // 0.75 seconds

// Cells within this many blocks of the player (in addition to the exact
// cell they're standing in) are also held back from regenerating. Without
// this, a cell one step away from where you're actively digging could
// still reseal mid-swing even with the longer delay above.
const PROTECT_RADIUS = 1;

// Catch-up scanner: picks up any cell that went to air without going
// through our direct break hook (Miner's Reach / ore-vein clears in
// leveling.js edit blocks directly). Room is tiny (125 interior cells) so
// a full pass only takes a few ticks even spread out this thin.
const SCAN_CELLS_PER_TICK = 40;

/* ================= ORE PALETTES (scale with level, same room) ================= */
// Same odds/feel as the old 3-tier design, just applied as "what does MY
// room roll right now" based on my current level, instead of 3 separate
// physical rooms. Leveling up quietly improves your existing room's future
// regens - nothing needs to be rebuilt or re-entered.
const PALETTE_TIERS = [
    {
        minLevel: 0,
        label: "Copper",
        palette: [
            { typeId: "minecraft:stone", weight: 99.39 },
            { typeId: "minecraft:coal_ore", weight: 0.35 },
            { typeId: "minecraft:copper_ore", weight: 0.17 },
            { typeId: "minecraft:iron_ore", weight: 0.07 },
            { typeId: "minecraft:gold_ore", weight: 0.02 },
        ],
    },
    {
        minLevel: 10,
        label: "Deepslate",
        palette: [
            { typeId: "minecraft:deepslate", weight: 99.5 },
            { typeId: "minecraft:deepslate_iron_ore", weight: 0.23 },
            { typeId: "minecraft:deepslate_gold_ore", weight: 0.09 },
            { typeId: "minecraft:deepslate_redstone_ore", weight: 0.11 },
            { typeId: "minecraft:deepslate_lapis_ore", weight: 0.05 },
            { typeId: "minecraft:deepslate_diamond_ore", weight: 0.02 },
        ],
    },
    {
        minLevel: 25,
        label: "Diamond",
        palette: [
            { typeId: "minecraft:deepslate", weight: 99.8 },
            { typeId: "minecraft:deepslate_diamond_ore", weight: 0.06 },
            { typeId: "minecraft:deepslate_emerald_ore", weight: 0.03 },
            { typeId: "minecraft:deepslate_gold_ore", weight: 0.09 },
            { typeId: "minecraft:ancient_debris", weight: 0.02 },
        ],
    },
];

PALETTE_TIERS.forEach(tier => {
    tier.basePerm = BlockPermutation.resolve(tier.palette[0].typeId);
    tier.orePerms = tier.palette.slice(1).map(o => ({
        perm: BlockPermutation.resolve(o.typeId),
        typeId: o.typeId,
        weight: o.weight,
    }));
});

function maxTierIndexForLevel(level) {
    let best = 0;
    for (let i = 0; i < PALETTE_TIERS.length; i++) {
        if (level >= PALETTE_TIERS[i].minLevel) best = i;
    }
    return best;
}

function paletteForLevel(level) {
    return PALETTE_TIERS[maxTierIndexForLevel(level)];
}

// Players can mine any tier they've unlocked, not just their highest one -
// e.g. a level 30 player can still choose the Copper tier on purpose to
// farm coal/stone instead of only ever seeing Diamond-tier deepslate.
// Preference is remembered per-player; defaults to their highest unlocked
// tier so nothing changes for anyone who never opens the picker.
const TIER_PREF_KEY = "zc_mine_tier_pref";

function getTierPreference(player) {
    const raw = player.getDynamicProperty(TIER_PREF_KEY);
    return typeof raw === "number" ? raw : null;
}

export function setTierPreference(player, index) {
    try {
        player.setDynamicProperty(TIER_PREF_KEY, index);
    } catch (e) {
        console.warn("[Shop] failed to save mine tier preference for " + player.name + ": " + e);
    }
}

// The tier actually used for rolling/regenerating this player's room right
// now: their chosen preference, clamped to whatever they've actually
// unlocked (so leveling down, or a stale preference from before a level
// reset, can never hand out a tier that's too high).
function effectiveTier(player) {
    const maxIdx = maxTierIndexForLevel(getLevel(player));
    const pref = getTierPreference(player);
    const idx = pref === null ? maxIdx : Math.min(pref, maxIdx);
    return PALETTE_TIERS[idx];
}

function rollPalette(tier, multiplier) {
    const scaledOres = tier.orePerms.map(o => ({
        perm: o.perm,
        weight: Math.min(o.weight * multiplier, 40),
    }));
    const oreWeightSum = scaledOres.reduce((s, o) => s + o.weight, 0);
    const baseWeight = Math.max(0, 100 - oreWeightSum);
    const total = baseWeight + oreWeightSum;
    let r = Math.random() * total;
    if (r < baseWeight) return tier.basePerm;
    r -= baseWeight;
    for (const o of scaledOres) {
        if (r < o.weight) return o.perm;
        r -= o.weight;
    }
    return tier.basePerm;
}

/* ================= SLOT / BOUNDS MATH ================= */
// Deliberately formula-based (not looked up from a stored list) so
// "is this location inside some mine" can be answered in O(1) without ever
// needing to hold every player's instance in memory at once.

function slotOriginX(slot) {
    return BASE_X + slot * SLOT_SPACING;
}

function slotBounds(slot) {
    const originX = slotOriginX(slot);
    return {
        min: { x: originX, y: BASE_Y, z: BASE_Z },
        max: { x: originX + ROOM - 1, y: BASE_Y + ROOM - 1, z: BASE_Z + ROOM - 1 },
    };
}

function doorwayZAbs() {
    return BASE_Z + DOORWAY_Z;
}

function slotFromX(x) {
    const rel = x - BASE_X;
    if (rel < -SLOT_SPACING) return null;
    const slot = Math.floor(rel / SLOT_SPACING);
    if (slot < 0) return null;
    return slot;
}

// Generic "is this location inside ANY private mine room" - used by
// leveling.js to waive the sneak requirement for Miner's Reach. Doesn't
// need to know whose room it is.
export function isInsideAnyMine(dimensionId, location) {
    if (dimensionId !== DIMENSION_ID) return false;
    if (location.y < BASE_Y - 2 || location.y > BASE_Y + ROOM + 1) return false;
    if (location.z < BASE_Z - 2 || location.z > BASE_Z + ROOM + 1) return false;
    const slot = slotFromX(location.x);
    if (slot === null) return false;
    const b = slotBounds(slot);
    return (
        location.x >= b.min.x - 1 && location.x <= b.max.x + 1 &&
        location.y >= b.min.y - 1 && location.y <= b.max.y + 1 &&
        location.z >= b.min.z - 1 && location.z <= b.max.z + 1
    );
}

function isInsideInstance(dimensionId, location, inst) {
    return (
        dimensionId === DIMENSION_ID &&
        location.x >= inst.min.x - 1 && location.x <= inst.max.x + 1 &&
        location.y >= inst.min.y - 1 && location.y <= inst.max.y + 1 &&
        location.z >= inst.min.z - 1 && location.z <= inst.max.z + 1
    );
}

function isDoorwayCell(inst, x, y, z) {
    return x === inst.min.x - 1 && z === doorwayZAbs() &&
        DOORWAY_Y.some(dy => y === BASE_Y + dy);
}

// The far wall (opposite the doorway you walk in through) used to be a
// solid, unbreakable shell wall - so even once you'd cleared everything
// reachable, there was still a wall of deepslate bricks you could never
// actually mine through. This opens that whole face up (skips placing
// shell there) so nothing indestructible is left standing in the room.
function isFarWallFace(inst, x, y, z) {
    return (
        x === inst.max.x + 1 &&
        y >= inst.min.y && y <= inst.max.y &&
        z >= inst.min.z && z <= inst.max.z
    );
}

function isOnShell(dimensionId, location, inst) {
    if (dimensionId !== DIMENSION_ID) return false;
    const { x, y, z } = location;
    if (x < inst.min.x - 1 || x > inst.max.x + 1) return false;
    if (y < inst.min.y - 1 || y > inst.max.y + 1) return false;
    if (z < inst.min.z - 1 || z > inst.max.z + 1) return false;
    const onWallX = x === inst.min.x - 1 || x === inst.max.x + 1;
    const onWallY = y === inst.min.y - 1 || y === inst.max.y + 1;
    const onWallZ = z === inst.min.z - 1 || z === inst.max.z + 1;
    if (!(onWallX || onWallY || onWallZ)) return false;
    if (isDoorwayCell(inst, x, y, z)) return false;
    if (isFarWallFace(inst, x, y, z)) return false;
    return true;
}

// Reserves a generous strip along the whole mine line so landClaims.js can
// never let a claim swallow a room - checked as a simple rectangle, not
// per-instance, so it works even for slots nobody has been assigned yet.
export function mineOverlapsXZ(dimensionId, minX, maxX, minZ, maxZ) {
    if (dimensionId !== DIMENSION_ID) return false;
    const reservedMinX = BASE_X - 20;
    const reservedMaxX = BASE_X + MAX_RESERVED_SLOTS * SLOT_SPACING + 20;
    const reservedMinZ = BASE_Z - 20;
    const reservedMaxZ = BASE_Z + ROOM + 20;
    return minX <= reservedMaxX && maxX >= reservedMinX && minZ <= reservedMaxZ && maxZ >= reservedMinZ;
}

/* ================= MINE RUSH (temporary ore boost event) ================= */

let mineRushMultiplier = 1;
const mineRushState = { active: false, endsAt: 0 };

function burstRerollActiveRooms(multiplier) {
    // Only rooms whose owner is online AND currently standing inside get an
    // instant reroll - anyone else just gets the boosted odds the moment
    // they next walk in (regen/top-off both read isMineRushActive() live).
    for (const player of world.getAllPlayers()) {
        const inst = instanceCache.get(player.id);
        if (!inst || !inst.ready) continue;
        if (!isInsideInstance(player.dimension.id, player.location, inst)) continue;
        rerollRoom(player, inst, multiplier);
    }
}

function rerollRoom(player, inst, multiplier) {
    const dim = world.getDimension(DIMENSION_ID);
    const tier = effectiveTier(player);
    for (let x = inst.min.x; x <= inst.max.x; x++) {
        for (let y = inst.min.y; y <= inst.max.y; y++) {
            for (let z = inst.min.z; z <= inst.max.z; z++) {
                if (isPlayerOccupying(player, x, y, z)) continue;
                try {
                    const block = dim.getBlock({ x, y, z });
                    if (block && block.typeId !== "minecraft:air") {
                        rollAndPlace(player, dim, inst, tier, multiplier, x, y, z);
                    }
                } catch (e) {
                    // skip
                }
            }
        }
    }
}

function endMineRush() {
    if (!mineRushState.active) return;
    mineRushState.active = false;
    mineRushMultiplier = 1;
    world.sendMessage("§7⛏ Mine Rush has ended - mines are settling back to normal odds!");
    burstRerollActiveRooms(1);
}

export function isMineRushActive() {
    if (mineRushState.active && Date.now() >= mineRushState.endsAt) {
        endMineRush();
    }
    return mineRushState.active;
}

export function getMineRushEndsAt() {
    return mineRushState.active ? mineRushState.endsAt : 0;
}

export function startMineRush(durationMs, multiplier) {
    if (mineRushState.active) return;
    mineRushState.active = true;
    mineRushState.endsAt = Date.now() + durationMs;
    mineRushMultiplier = multiplier;
    world.sendMessage(`§l§b⚡ MINE RUSH!§r §fAll private mines just got §aboosted ore odds§f for the next ${Math.round(durationMs / 60000)} minutes - get in there!`);
    burstRerollActiveRooms(multiplier);
    system.runTimeout(() => endMineRush(), Math.round(durationMs / 50));
}

export function forceEndMineRush() {
    if (!mineRushState.active) return false;
    endMineRush();
    return true;
}

/* ================= PER-PLAYER INSTANCE ================= */

const SLOT_KEY = "zc_mine_slot";
const SLOT_SEQ_KEY = "zc_mine_slot_seq";
const instanceCache = new Map(); // player.id -> instance

function getOrAssignSlot(player) {
    let slot = player.getDynamicProperty(SLOT_KEY);
    if (typeof slot === "number") return slot;
    const seq = world.getDynamicProperty(SLOT_SEQ_KEY);
    slot = typeof seq === "number" ? seq : 0;
    world.setDynamicProperty(SLOT_SEQ_KEY, slot + 1);
    player.setDynamicProperty(SLOT_KEY, slot);
    return slot;
}

function makeInstance(slot) {
    const b = slotBounds(slot);
    return {
        min: b.min,
        max: b.max,
        entrance: { x: b.min.x - 0.5, y: BASE_Y + DOORWAY_Y[0], z: doorwayZAbs() + 0.5 },
        ready: false,
        respawnQueue: new Map(), // "x,y,z" -> dueTick
        scanCursor: 0,
    };
}

function isPlayerOccupying(player, x, y, z) {
    const loc = player.location;
    const px = Math.floor(loc.x), py = Math.floor(loc.y), pz = Math.floor(loc.z);
    return x === px && z === pz && (y === py || y === py + 1);
}

// Wider than isPlayerOccupying - true for the player's own cell(s) AND any
// cell within PROTECT_RADIUS of them, so actively-cleared space around the
// player doesn't reseal while they're still working right next to it.
function isPlayerNear(player, x, y, z) {
    const loc = player.location;
    const px = Math.floor(loc.x), py = Math.floor(loc.y), pz = Math.floor(loc.z);
    return (
        Math.abs(x - px) <= PROTECT_RADIUS &&
        Math.abs(z - pz) <= PROTECT_RADIUS &&
        (Math.abs(y - py) <= PROTECT_RADIUS || Math.abs(y - (py + 1)) <= PROTECT_RADIUS)
    );
}

// Fills/tops-off the whole room (shell + doorway + interior) synchronously.
// Room is only 5x5x5 (plus 1-thick shell = 7x7x7, ~343 cells) so this is
// cheap enough to run in one go - no job/yield needed like the old design's
// much bigger shared rooms.
//
// Lighting lives IN THE CEILING SHELL, not as free-standing blocks inside
// the room. Putting a light block out in the open interior (even just one,
// dead center) meant there was always a solid block sitting right where
// you'd naturally want to stand or dig - genuinely in the way in a room
// this small. The ceiling is part of the shell, which can never be broken,
// so swapping a few of its cells for glowstone lights the whole room from
// above permanently, with zero interior obstruction and nothing to ever
// regenerate.
function ceilingLightPositions(inst) {
    const midX = inst.min.x + Math.floor(ROOM / 2);
    const midZ = inst.min.z + Math.floor(ROOM / 2);
    const ceilingY = inst.max.y + 1;
    return [
        { x: midX, y: ceilingY, z: midZ },
        { x: inst.min.x, y: ceilingY, z: inst.min.z },
        { x: inst.min.x, y: ceilingY, z: inst.max.z },
        { x: inst.max.x, y: ceilingY, z: inst.min.z },
        { x: inst.max.x, y: ceilingY, z: inst.max.z },
    ];
}

// Maps an ore block to the item it actually hands over. Kept as a flat
// 1-for-1 table (matching the amounts leveling.js's Ore Sense duplicate
// already uses for these same ore types) rather than trying to replicate
// vanilla's randomized loot-table counts, since we're granting this
// straight from a roll rather than a real block-break event with a loot
// table attached.
const ORE_DROP_ITEM = {
    "minecraft:coal_ore": "minecraft:coal",
    "minecraft:copper_ore": "minecraft:raw_copper",
    "minecraft:iron_ore": "minecraft:raw_iron",
    "minecraft:gold_ore": "minecraft:raw_gold",
    "minecraft:deepslate_iron_ore": "minecraft:raw_iron",
    "minecraft:deepslate_gold_ore": "minecraft:raw_gold",
    "minecraft:deepslate_redstone_ore": "minecraft:redstone",
    "minecraft:deepslate_lapis_ore": "minecraft:lapis_lazuli",
    "minecraft:deepslate_diamond_ore": "minecraft:diamond",
    "minecraft:deepslate_emerald_ore": "minecraft:emerald",
    "minecraft:ancient_debris": "minecraft:ancient_debris",
};

// Hands the player whatever a rolled ore actually gives, the instant it
// rolls - same inventory-first-then-Mine-Stash routing sweepDrops() already
// uses for stuff you mine yourself, so Straight-to-Stash and a full
// inventory both behave exactly like they do everywhere else in the mine.
function giveOreDrop(player, oreTypeId, amount) {
    const itemId = ORE_DROP_ITEM[oreTypeId] || oreTypeId;
    if (isStashDirectOn(player)) {
        addToStash(player, itemId, amount);
        return;
    }
    const leftover = giveItem(player, itemId, amount);
    if (leftover > 0) {
        addToStash(player, itemId, leftover);
        try {
            player.onScreenDisplay.setActionBar(`§eInventory full - §f${leftover} §esent to your Mine Stash.`);
        } catch (e) {}
    }
}

// Rolls one cell at the normal room-wide odds. The cell itself always ends
// up as plain filler - if the roll comes up real ore, that ore is handed
// straight to the player right here instead of being placed as a block
// somewhere for them to go dig up. This is the fix for ore "disappearing":
// the old version parked rolled ore on a limited set of wall cells, and
// once those filled up, the next ore roll would silently overwrite (and
// destroy, with zero drop) whatever ore was already sitting there
// unmined. Granting it the instant it rolls means there's never anything
// sitting around to get overwritten - and you no longer have to go mine it
// separately either.
function rollAndPlace(player, dim, inst, tier, multiplier, x, y, z) {
    const roll = rollPalette(tier, multiplier);
    try {
        dim.getBlock({ x, y, z })?.setPermutation(tier.basePerm);
    } catch (e) {}
    if (roll !== tier.basePerm) {
        const ore = tier.orePerms.find(o => o.perm === roll);
        if (ore) giveOreDrop(player, ore.typeId, 1);
    }
}

function topOffRoom(player, inst) {
    const dim = world.getDimension(DIMENSION_ID);
    const shell = BlockPermutation.resolve(SHELL_MATERIAL);
    const light = BlockPermutation.resolve("minecraft:glowstone");
    const tier = effectiveTier(player);
    const multiplier = isMineRushActive() ? mineRushMultiplier : 1;
    const ceilingLights = ceilingLightPositions(inst);

    for (let x = inst.min.x - 1; x <= inst.max.x + 1; x++) {
        const onWallX = x === inst.min.x - 1 || x === inst.max.x + 1;
        for (let y = inst.min.y - 1; y <= inst.max.y + 1; y++) {
            const onWallY = y === inst.min.y - 1 || y === inst.max.y + 1;
            for (let z = inst.min.z - 1; z <= inst.max.z + 1; z++) {
                const onWallZ = z === inst.min.z - 1 || z === inst.max.z + 1;
                const onShell = (onWallX || onWallY || onWallZ) && !isDoorwayCell(inst, x, y, z) && !isFarWallFace(inst, x, y, z);
                if (onShell) {
                    const want = ceilingLights.some(p => p.x === x && p.y === y && p.z === z) ? light : shell;
                    try {
                        dim.getBlock({ x, y, z })?.setPermutation(want);
                    } catch (e) {
                        // chunk not ready yet - the scanner will pick it up once the player's inside
                    }
                    continue;
                }
                if (onWallX || onWallY || onWallZ) {
                    // doorway opening, or the now-open far wall face - leave as air
                    try {
                        const block = dim.getBlock({ x, y, z });
                        if (block && block.typeId !== "minecraft:air") block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                    } catch (e) {}
                    continue;
                }
                if (isPlayerOccupying(player, x, y, z)) continue; // never fill the cell the player is standing in
                rollAndPlace(player, dim, inst, tier, multiplier, x, y, z);
            }
        }
    }

    // Landing platform just outside the doorway, floor + railing, so you
    // can never step off the back or sides by accident.
    const railing = BlockPermutation.resolve(RAILING_MATERIAL);
    const padY = BASE_Y + DOORWAY_Y[0] - 1;
    const padNearX = inst.min.x - 2; // touches the shell, right outside the doorway
    const padFarX = padNearX - (PAD_DEPTH - 1);
    const padMinZ = doorwayZAbs() - PAD_HALF_WIDTH;
    const padMaxZ = doorwayZAbs() + PAD_HALF_WIDTH;

    for (let x = padFarX; x <= padNearX; x++) {
        for (let z = padMinZ; z <= padMaxZ; z++) {
            try {
                dim.getBlock({ x, y: padY, z })?.setPermutation(shell);
            } catch (e) {}
            // Railing around the far edge and both sides - not the near
            // edge, which is the doorway threshold you walk in through.
            const onFarEdge = x === padFarX;
            const onSideEdge = z === padMinZ || z === padMaxZ;
            if (onFarEdge || onSideEdge) {
                try {
                    dim.getBlock({ x, y: padY + 1, z })?.setPermutation(railing);
                } catch (e) {}
            }
        }
    }
    // Lamp posts on top of the two far corner railing posts, out of the
    // walking path entirely.
    for (const z of [padMinZ, padMaxZ]) {
        try {
            dim.getBlock({ x: padFarX, y: padY + 2, z })?.setPermutation(light);
        } catch (e) {}
    }
}

function getOrCreateInstance(player) {
    let inst = instanceCache.get(player.id);
    if (inst) return inst;
    const slot = getOrAssignSlot(player);
    inst = makeInstance(slot);
    instanceCache.set(player.id, inst);
    return inst;
}

/* ================= DROP CAPTURE ================= */

const STASH_KEY = "zc_mine_stash";

// Off by default (drops fill your inventory first, same as always, only
// overflowing to the stash once you're full). Turning this on sends
// everything straight to the Mine Stash instead, so your inventory never
// fills up with ore while you're mining and you can claim/sell it all in
// one go whenever you want.
const STASH_DIRECT_KEY = "zc_mine_stash_direct";

function isStashDirectOn(player) {
    return !!player.getDynamicProperty(STASH_DIRECT_KEY);
}

function setStashDirectOn(player, on) {
    try {
        player.setDynamicProperty(STASH_DIRECT_KEY, !!on);
    } catch (e) {
        console.warn("[Shop] failed to save stash-direct preference for " + player.name + ": " + e);
    }
}

function loadStash(player) {
    try {
        const raw = player.getDynamicProperty(STASH_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function saveStash(player, stash) {
    try {
        player.setDynamicProperty(STASH_KEY, JSON.stringify(stash));
    } catch (e) {
        console.warn("[Shop] failed to save mine stash for " + player.name + ": " + e);
    }
}

function addToStash(player, itemId, amount) {
    if (amount <= 0) return;
    const stash = loadStash(player);
    stash[itemId] = (stash[itemId] || 0) + amount;
    saveStash(player, stash);
}

// Handles a single dropped item the instant it spawns inside a mine, for
// the owning player, when Straight-to-Stash is on. This is the actual fix
// for "straight to stash doesn't work": the old design only swept drops
// once a tick via tickPersonalMines, but a player standing right next to
// the block they just broke gets it vacuumed into their real inventory by
// Minecraft's own pickup the instant it spawns - almost always faster than
// our next tick. Straight-to-Stash was losing that race nearly every time,
// so it looked like it simply didn't work. Grabbing the item synchronously
// on entitySpawn, before vanilla pickup gets a chance to run, wins the
// race instead of hoping to.
function captureDirectDrop(entity) {
    let stack;
    try {
        const itemComp = entity.getComponent("minecraft:item");
        if (!itemComp || !itemComp.itemStack) return false;
        stack = itemComp.itemStack;
    } catch (e) {
        return false;
    }
    for (const player of world.getAllPlayers()) {
        const inst = instanceCache.get(player.id);
        if (!inst || !inst.ready) continue;
        if (!isStashDirectOn(player)) continue;
        if (!isInsideInstance(entity.dimension.id, entity.location, inst)) continue;
        if (!isInsideInstance(player.dimension.id, player.location, inst)) continue;
        try {
            addToStash(player, stack.typeId, stack.amount);
            entity.remove();
        } catch (e) {
            return false;
        }
        return true;
    }
    return false;
}

try {
    world.afterEvents.entitySpawn.subscribe(e => {
        if (e.entity.typeId !== "minecraft:item") return;
        if (!isInsideAnyMine(e.entity.dimension.id, e.entity.location)) return;
        captureDirectDrop(e.entity);
    });
} catch (err) {
    console.warn("[Shop] mine entitySpawn hook failed to register: " + err);
}

function sweepDrops(player, inst) {
    const dim = world.getDimension(DIMENSION_ID);
    const center = {
        x: (inst.min.x + inst.max.x) / 2,
        y: (inst.min.y + inst.max.y) / 2,
        z: (inst.min.z + inst.max.z) / 2,
    };
    let entities;
    try {
        entities = dim.getEntities({ type: "minecraft:item", location: center, maxDistance: ROOM + 4 });
    } catch (e) {
        return;
    }
    const direct = isStashDirectOn(player);
    let sentToStash = 0;
    for (const entity of entities) {
        try {
            if (!isInsideInstance(entity.dimension.id, entity.location, inst)) continue;
            const itemComp = entity.getComponent("minecraft:item");
            if (!itemComp || !itemComp.itemStack) continue;
            const stack = itemComp.itemStack;
            if (direct) {
                addToStash(player, stack.typeId, stack.amount);
                sentToStash += stack.amount;
            } else {
                const leftover = giveItem(player, stack.typeId, stack.amount);
                if (leftover > 0) {
                    addToStash(player, stack.typeId, leftover);
                    sentToStash += leftover;
                }
            }
            entity.remove();
        } catch (e) {
            // one bad entity shouldn't stop the sweep
        }
    }
    if (sentToStash > 0 && !direct) {
        try {
            player.onScreenDisplay.setActionBar(`§eInventory full - §f${sentToStash} §esent to your Mine Stash.`);
        } catch (e) {}
    }
}

/* ================= REGEN ================= */

let globalTick = 0;

function queueRespawn(inst, x, y, z, nowTick) {
    const key = `${x},${y},${z}`;
    if (inst.respawnQueue.has(key)) return;
    inst.respawnQueue.set(key, { x, y, z, dueTick: nowTick + RESPAWN_DELAY_TICKS });
}

function scanInstanceStep(inst) {
    const dim = world.getDimension(DIMENSION_ID);
    const total = ROOM * ROOM * ROOM;
    for (let i = 0; i < SCAN_CELLS_PER_TICK; i++) {
        const idx = inst.scanCursor;
        inst.scanCursor = (inst.scanCursor + 1) % total;
        const x = inst.min.x + (idx % ROOM);
        const y = inst.min.y + Math.floor(idx / ROOM) % ROOM;
        const z = inst.min.z + Math.floor(idx / (ROOM * ROOM));
        const key = `${x},${y},${z}`;
        if (inst.respawnQueue.has(key)) continue;
        try {
            const block = dim.getBlock({ x, y, z });
            if (block && block.typeId === "minecraft:air") {
                queueRespawn(inst, x, y, z, globalTick);
            }
        } catch (e) {
            // unloaded - comes back around next lap
        }
    }
}

function processRespawns(player, inst) {
    if (inst.respawnQueue.size === 0) return;
    const dim = world.getDimension(DIMENSION_ID);
    const tier = effectiveTier(player);
    const multiplier = isMineRushActive() ? mineRushMultiplier : 1;
    for (const [key, entry] of inst.respawnQueue) {
        if (entry.dueTick > globalTick) continue;
        if (isPlayerNear(player, entry.x, entry.y, entry.z)) {
            // still working this area - push it back a bit and try again later
            entry.dueTick = globalTick + RESPAWN_DELAY_TICKS;
            continue;
        }
        try {
            const block = dim.getBlock(entry);
            if (block) rollAndPlace(player, dim, inst, tier, multiplier, entry.x, entry.y, entry.z);
        } catch (e) {
            // unloaded, drop it - scanner will pick it back up if still air
        }
        inst.respawnQueue.delete(key);
    }
}

// Belt-and-suspenders: even with the occupancy checks above, actively clear
// anything solid at the player's own feet/head every tick they're inside.
// This is the actual guarantee against suffocation, not just the regen
// timer being polite about it.
function antiSuffocate(player) {
    const loc = player.location;
    const dim = player.dimension;
    for (const dy of [0, 1]) {
        try {
            const block = dim.getBlock({ x: Math.floor(loc.x), y: Math.floor(loc.y) + dy, z: Math.floor(loc.z) });
            if (block && block.typeId !== "minecraft:air") {
                block.setPermutation(BlockPermutation.resolve("minecraft:air"));
            }
        } catch (e) {
            // skip
        }
    }
}

function tickPersonalMines() {
    globalTick++;
    for (const player of world.getAllPlayers()) {
        try {
            const inst = instanceCache.get(player.id);
            if (!inst || !inst.ready) continue;
            if (!isInsideInstance(player.dimension.id, player.location, inst)) continue;
            antiSuffocate(player);
            sweepDrops(player, inst);
            scanInstanceStep(inst);
            processRespawns(player, inst);
        } catch (e) {
            // one player's bad state shouldn't stop the sweep
        }
    }
}

/* ================= PROTECTION ================= */

try {
    world.beforeEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideAnyMine(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't place blocks inside your mine.");
        }
    });
} catch (err) {
    console.warn("[Shop] mine playerPlaceBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerBreakBlock.subscribe(e => {
        const slot = slotFromX(e.block.location.x);
        if (slot === null) return;
        const inst = makeInstance(slot); // pure bounds math, cheap, no chunk access
        if (!isInsideInstance(e.dimension.id, e.block.location, inst)) return;
        if (isOnShell(e.dimension.id, e.block.location, inst)) {
            e.cancel = true;
            e.player.sendMessage("§cThe mine walls can't be broken.");
            return;
        }
        // Real interior block - let the break go through normally (so every
        // existing XP/money hook fires exactly like anywhere else in the
        // world), and queue the cell for regen immediately.
        const cachedInst = instanceCache.get(e.player.id);
        if (cachedInst) queueRespawn(cachedInst, e.block.location.x, e.block.location.y, e.block.location.z, globalTick);
    });
} catch (err) {
    console.warn("[Shop] mine playerBreakBlock hook failed to register: " + err);
}

try {
    world.afterEvents.playerLeave.subscribe(e => {
        instanceCache.delete(e.playerId);
    });
} catch (err) {
    console.warn("[Shop] mine playerLeave cleanup failed to register: " + err);
}

/* ================= MINE STASH (private overflow chest) ================= */

function displayName(itemId) {
    const known = itemMap.get(itemId);
    if (known) return known.name;
    return itemId.replace("minecraft:", "").replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function displayIcon(itemId) {
    const known = itemMap.get(itemId);
    return known ? known.icon : "textures/items/raw_iron.png";
}

function stashEntries(player) {
    const stash = loadStash(player);
    return Object.entries(stash).filter(([, amount]) => amount > 0);
}

export function showMineStashMenu(player, onBack) {
    const entries = stashEntries(player);
    const sellableTotal = entries.reduce((sum, [itemId, amount]) => {
        const item = itemMap.get(itemId);
        return item && item.sellPrice > 0 ? sum + item.sellPrice * amount : sum;
    }, 0);
    const form = new ActionFormData()
        .title("§l§6Mine Stash")
        .body(
            entries.length === 0
                ? "§7Empty. Anything that couldn't fit in your inventory while mining lands here instead - nothing is ever lost."
                : `§7Ore your inventory didn't have room for. Tap an item to claim it, claim everything at once, or sell it all straight from the stash for ZMC.${isAutoSellOn(player) && getLevel(player) >= getAutoSellRequiredLevel() ? "\n§aAuto-Sell is on - eligible ore here sells automatically." : ""}`
        );

    let buttonCount = 0;
    if (entries.length > 0) {
        form.button("§a§lClaim All To Inventory", "textures/ui/confirm");
        buttonCount++;
        if (sellableTotal > 0) {
            form.button(`§6§lSell All §7(§f+${sellableTotal} ZMC§7)`, "textures/ui/icon_trade");
            buttonCount++;
        }
    }
    entries.forEach(([itemId, amount]) => {
        form.button(`${displayName(itemId)}\n§7x${amount}`, displayIcon(itemId));
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        const backIndex = buttonCount + entries.length;
        if (r.selection === backIndex) return onBack ? onBack(player) : undefined;

        if (r.selection < buttonCount) {
            if (r.selection === 0) claimAllFromStash(player);
            else sellAllFromStash(player);
            return showMineStashMenu(player, onBack);
        }

        const idx = r.selection - buttonCount;
        const [itemId, amount] = entries[idx];
        claimFromStash(player, itemId, amount);
        showMineStashMenu(player, onBack);
    }).catch(e => console.warn("[Shop] mine stash menu error: " + e));
}

function claimFromStash(player, itemId, amount) {
    const leftover = giveItem(player, itemId, amount);
    const delivered = amount - leftover;
    if (delivered <= 0) {
        player.sendMessage("§cYour inventory is still full - make some room first.");
        return;
    }
    const stash = loadStash(player);
    stash[itemId] = Math.max(0, (stash[itemId] || 0) - delivered);
    if (stash[itemId] === 0) delete stash[itemId];
    saveStash(player, stash);
    player.sendMessage(`§aClaimed ${delivered}x ${displayName(itemId)}.`);
}

function claimAllFromStash(player) {
    const stash = loadStash(player);
    let claimedTypes = 0;
    for (const [itemId, amount] of Object.entries(stash)) {
        if (amount <= 0) continue;
        const leftover = giveItem(player, itemId, amount);
        const delivered = amount - leftover;
        if (delivered <= 0) continue;
        stash[itemId] = amount - delivered;
        if (stash[itemId] === 0) delete stash[itemId];
        claimedTypes++;
    }
    saveStash(player, stash);
    player.sendMessage(claimedTypes > 0 ? "§aClaimed everything that fit into your inventory." : "§cYour inventory is full - make some room first.");
}

// Manual "Sell All" - anyone can use this regardless of whether they've
// unlocked Auto-Sell, unlike the passive stash auto-sell below which is
// gated behind level 100. Same pricing/logging path as every other sell in
// the shop so trends, quest progress, and transaction logs all stay
// consistent no matter where a sale happens.
function sellAllFromStash(player) {
    const stash = loadStash(player);
    let totalEarned = 0;
    let typesSold = 0;

    for (const [itemId, amount] of Object.entries(stash)) {
        if (amount <= 0) continue;
        const item = itemMap.get(itemId);
        if (!item || item.sellPrice <= 0) continue;

        const allowed = checkJunkSellCap(player, item, amount);
        if (allowed <= 0) continue;

        const earnings = computeTotal(item, "resources", "sell", allowed, player);
        if (earnings <= 0) continue;

        stash[itemId] = amount - allowed;
        if (stash[itemId] === 0) delete stash[itemId];
        addMoney(player, earnings);
        incrementQuestProgress(player, "sell", allowed);
        incrementQuestProgress(player, "earn", earnings);
        logTransaction("sell", player.name, `sold ${allowed}x ${item.name} (Mine Stash)`, earnings);

        totalEarned += earnings;
        typesSold++;
    }

    if (totalEarned > 0) {
        saveStash(player, stash);
        recordSaleAndFlagIfSuspicious(player, "Mine Stash Sell All", totalEarned);
        player.sendMessage(`§aSold ${typesSold} item type${typesSold === 1 ? "" : "s"} from your Mine Stash for §f+${totalEarned} ZMC§a.`);
    } else {
        player.sendMessage("§cNothing in your stash is sellable right now.");
    }
}

// Auto-sell for the stash specifically - reuses the exact same Auto-Sell
// toggle and level-100 gate as autoSell.js, but is separate from it: the
// general Auto-Sell system deliberately never touches ores/gems in your
// main inventory, but ore sitting in the Mine Stash is overflow you
// couldn't carry anyway, so it's fair game once you've unlocked Auto-Sell.
const STASH_AUTOSELL_INTERVAL = 200; // ~10s, same cadence as autoSell.js

function runStashAutoSellForPlayer(player) {
    if (!isAutoSellOn(player)) return;
    if (getLevel(player) < getAutoSellRequiredLevel()) return;

    const stash = loadStash(player);
    let totalEarned = 0;
    let typesSold = 0;

    for (const [itemId, amount] of Object.entries(stash)) {
        if (amount <= 0) continue;
        const item = itemMap.get(itemId);
        if (!item || item.sellPrice <= 0) continue;

        const allowed = checkJunkSellCap(player, item, amount);
        if (allowed <= 0) continue;

        const earnings = computeTotal(item, "resources", "sell", allowed, player);
        if (earnings <= 0) continue;

        stash[itemId] = amount - allowed;
        if (stash[itemId] === 0) delete stash[itemId];
        addMoney(player, earnings);
        incrementQuestProgress(player, "sell", allowed);
        incrementQuestProgress(player, "earn", earnings);
        logTransaction("sell", player.name, `auto-sold ${allowed}x ${item.name} (Mine Stash)`, earnings);

        totalEarned += earnings;
        typesSold++;
    }

    if (totalEarned > 0) {
        saveStash(player, stash);
        recordSaleAndFlagIfSuspicious(player, "Mine Stash Auto-Sell", totalEarned);
        try {
            player.onScreenDisplay.setActionBar(`§aMine Stash Auto-Sell: §f+${totalEarned} ZMC §7(${typesSold} item type${typesSold === 1 ? "" : "s"})`);
        } catch (e) {}
    }
}

function startStashAutoSell() {
    system.runInterval(() => {
        for (const player of world.getAllPlayers()) {
            try {
                runStashAutoSellForPlayer(player);
            } catch (e) {
                console.warn("[Shop] mine stash auto-sell failed for " + player.name + ": " + e);
            }
        }
    }, STASH_AUTOSELL_INTERVAL);
}

/* ================= MENU / ENTRY ================= */

export function showMineMenu(player, onBack) {
    const level = getLevel(player);
    const tier = effectiveTier(player);
    const maxIdx = maxTierIndexForLevel(level);
    const rushTag = isMineRushActive() ? "\n§l§b⚡ MINE RUSH is active - boosted ore odds right now!§r" : "";
    const stashCount = stashEntries(player).length;
    const stashLabel = stashCount > 0 ? `§l§6Mine Stash §c(${stashCount})` : "§l§6Mine Stash";
    const tierPickerLabel = maxIdx > 0 ? `§lOre Type: §f${tier.label}` : "§lOre Type";
    const direct = isStashDirectOn(player);
    const dropsLabel = `§lSort Drops: §f${direct ? "Straight to Stash" : "Inventory First"}`;
    const dropsBody = direct
        ? "§7Drops go straight to your Mine Stash - your inventory stays untouched while you mine."
        : "§7Break ore for ZMC same as anywhere else. Drops go straight to your inventory - if it's full, they land in your Mine Stash instead.";

    const form = new ActionFormData()
        .title("§l§2Your Private Mine")
        .body(
            "§7Your own 5x5 mine - nobody else can enter it. Mine anywhere in the room - any ore that spawns is given to you automatically, no need to track it down. Blocks regrow fast, so it never runs dry. Nothing indestructible left standing once you clear it.\n" +
            dropsBody + "\n" +
            "§7Fully lit inside, day or night, so you can always see what you're mining.\n" +
            `§7Currently mining: §f${tier.label} §7(Level ${level})` + rushTag
        )
        .button("§a§lEnter My Mine", "textures/items/iron_pickaxe")
        .button(tierPickerLabel, "textures/items/compass_item.png")
        .button(dropsLabel, "textures/items/raw_iron.png")
        .button(stashLabel, "textures/items/raw_iron.png")
        .button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) {
            const inst = getOrCreateInstance(player);
            try {
                topOffRoom(player, inst);
                inst.ready = true;
                player.teleport(inst.entrance, { dimension: world.getDimension(DIMENSION_ID) });
                player.sendMessage("§aWelcome to your private mine!");
            } catch (e) {
                player.sendMessage("§cCouldn't set up your mine - let an admin know.");
                console.warn("[Shop] mine entry failed for " + player.name + ": " + e);
            }
            return;
        }
        if (r.selection === 1) return showMineTierMenu(player, () => showMineMenu(player, onBack));
        if (r.selection === 2) {
            setStashDirectOn(player, !direct);
            player.sendMessage(
                !direct
                    ? "§aDrops will now go straight to your Mine Stash."
                    : "§aDrops will fill your inventory first, same as before."
            );
            return showMineMenu(player, onBack);
        }
        if (r.selection === 3) return showMineStashMenu(player, () => showMineMenu(player, onBack));
        if (r.selection === 4) return onBack ? onBack(player) : undefined;
    }).catch(e => console.warn("[Shop] mine menu error: " + e));
}

// Lets a player pick which unlocked tier their room rolls, instead of it
// always being whatever their level maxes out at - so a high-level player
// can deliberately go back to the Copper tier for coal/stone, for example.
// Locked (not-yet-reached) tiers are shown but can't be selected.
function showMineTierMenu(player, onBack) {
    const level = getLevel(player);
    const maxIdx = maxTierIndexForLevel(level);
    const current = effectiveTier(player);

    const form = new ActionFormData()
        .title("§l§2Choose What You're Mining")
        .body("§7Pick which ore tier your mine rolls. You can freely switch between any tier you've already unlocked - handy if you just need plain coal or stone instead of deepslate ore.");

    PALETTE_TIERS.forEach((t, i) => {
        const unlocked = i <= maxIdx;
        const isCurrent = t === current;
        let label = unlocked ? `§a${t.label}` : `§7${t.label} §c(Level ${t.minLevel}+)`;
        if (isCurrent) label += "\n§e✓ Currently Selected";
        else if (unlocked) label += "\n§7Tap to select";
        form.button(label, unlocked ? "textures/items/iron_pickaxe" : "textures/ui/icon_lock");
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === PALETTE_TIERS.length) return onBack ? onBack(player) : undefined;
        const idx = r.selection;
        if (idx > maxIdx) {
            player.sendMessage(`§cYou need to reach Level ${PALETTE_TIERS[idx].minLevel} to mine the ${PALETTE_TIERS[idx].label} tier.`);
            return showMineTierMenu(player, onBack);
        }
        setTierPreference(player, idx);
        player.sendMessage(`§aYour mine will now roll the §f${PALETTE_TIERS[idx].label}§a tier.`);
        // If they're currently standing in their room, reroll it live so
        // the switch is immediate instead of waiting for the next visit.
        const inst = instanceCache.get(player.id);
        if (inst && inst.ready && isInsideInstance(player.dimension.id, player.location, inst)) {
            rerollRoom(player, inst, isMineRushActive() ? mineRushMultiplier : 1);
        }
        showMineTierMenu(player, onBack);
    }).catch(e => console.warn("[Shop] mine tier menu error: " + e));
}

/* ================= STARTUP ================= */

export function startMineSystem() {
    system.runInterval(tickPersonalMines, 1);
    startStashAutoSell();
}
