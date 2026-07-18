// Server-wide random event scheduler. Every CHECK_INTERVAL_TICKS (~10 min),
// rolls a single START_CHANCE (50%) check - and only if at least
// MIN_PLAYERS_FOR_EVENTS players are online, so a lone player never gets an
// event (or the announcement spam) all to themselves. If that roll hits,
// ONE random event type is picked from EVENT_STARTERS and started. Only one
// event of any kind runs at a time; isAnyEventActive() gates every start
// attempt, so the event types never overlap.
//
// Event types:
//  - Flash Sale: one shop category goes on a temporary buy-price discount.
//  - Lucky Hour: every crate's odds get temporarily shifted toward Rare+.
//  - Kill Bounty: a random "exciting" mob is marked as a bounty - first
//    player to kill it gets a cash reward + a free crate voucher.
//  - Mine Rush: every mine tier force-restarts with boosted ore odds for a
//    few minutes, then restarts again back to normal.
//  - Double Cash Hour: every sell payout is multiplied for a bit.
//
// Safety rules shared by all of these, on purpose:
//  - One event at a time, always bounded and temporary - none of these run
//    forever or stack with each other.
//  - Announced in chat and recorded to the transaction log AND the dedicated
//    event history (eventTracking.js), so there's always a visible record of
//    when/why something changed (prices, odds, or the mine layout) and who
//    triggered it (the scheduler, or an admin by name).
//  - Every "is this active" getter is a lazy-expiry check: reading it is
//    what clears it once its time is up (and broadcasts the end), so nothing
//    downstream has to separately track endsAt itself.
//
// Admin control: durations and strength values below are DEFAULTS only.
// admin.js's Event Control panel can override them live via
// getEventConfig()/saveEventConfigValue() - every startXEvent() function
// reads its numbers through getEventConfig() instead of the raw constants,
// so an admin edit takes effect the next time that event starts. Admins can
// also force-start/force-end any event on demand, and pause the automatic
// scheduler entirely, via the exported forceStartEvent/forceEndActiveEvent/
// setAutoEventsEnabled functions at the bottom of this file.

import { world, system, Difficulty, BlockPermutation } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { shopCategories } from "./shopData";
import { logTransaction } from "./transactionLog";
import { addMoney } from "./money";
import { grantFreeCrateOpen } from "./crateVouchers";
import { queueMoney } from "./mailbox";
import { startMineRush, isMineRushActive, getMineRushEndsAt, forceEndMineRush } from "./mine";
import { startParkourRush, isParkourRushActive, getParkourRushEndsAt, forceEndParkourRush } from "./parkour";
import { recordEvent } from "./eventTracking";
import { grantSabotageTokens } from "./sabotage";

const CHECK_INTERVAL_TICKS = 12000; // ~10 minutes between rolls
const START_CHANCE = 0.5; // chance to start a new event each roll, only if none is currently active
const MIN_PLAYERS_FOR_EVENTS = 2; // no event rolls unless at least this many players are online

function formatMobName(typeId) {
    return typeId
        .replace("minecraft:", "")
        .split("_")
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
}

/* ======================================================================= *
 *  LIVE-EDITABLE CONFIG - defaults below, overridable from the admin panel
 * ======================================================================= */
// A single dynamic property holds every editable number so admin.js only
// needs one load/save pair. Defaults are merged in on load so old worlds
// (or a corrupted/missing property) always get a complete, valid config
// instead of undefined fields breaking math elsewhere in this file.

const CONFIG_KEY = "zc_event_config";

const DEFAULT_CONFIG = {
    sale: { durationMin: 10, discountPct: 30 },
    lucky: { durationMin: 10, shiftPct: 35 },
    bounty: { durationMin: 8, reward: 1000 },
    // Was 3min/4x - with the old end-of-rush wipe removed, this now stays
    // worth chasing: a longer window plus a stronger multiplier actually
    // shows up in how much ore you walk past while tunneling, instead of
    // being lost in the noise of a huge mine's total block count.
    mine: { durationMin: 8, multiplier: 8 },
    cash: { durationMin: 10, multiplierPct: 200 }, // 200% = 2x sell payouts
    parkour: { durationMin: 10 },
    // amplifier values (0 = level I, 1 = level II) applied to the boss for
    // its whole fight - not a raw max-health increase, since the scripting
    // API doesn't expose changing a vanilla mob's max HP. Resistance covers
    // the "tanky" half of feeling like a boss, Strength covers the "actually
    // threatening" half.
    boss: { durationMin: 15, reward: 6000, resistanceLevel: 2, strengthLevel: 1 },
};

function loadConfig() {
    let cfg;
    try {
        const raw = world.getDynamicProperty(CONFIG_KEY);
        cfg = raw ? JSON.parse(raw) : {};
    } catch (e) {
        cfg = {};
    }
    const merged = {};
    for (const key of Object.keys(DEFAULT_CONFIG)) {
        merged[key] = { ...DEFAULT_CONFIG[key], ...(cfg[key] || {}) };
    }
    return merged;
}

export function getEventConfig() {
    return loadConfig();
}

const CLAMP = {
    durationMin: [1, 60],
    discountPct: [5, 90],
    shiftPct: [5, 90],
    reward: [50, 100000],
    multiplier: [2, 20],
    multiplierPct: [110, 1000],
    resistanceLevel: [0, 3],
    strengthLevel: [0, 3],
};

export function saveEventConfigValue(typeKey, field, value) {
    const cfg = loadConfig();
    if (!cfg[typeKey] || !(field in cfg[typeKey])) return false;
    let num = Number(value);
    if (!Number.isFinite(num)) return false;
    const range = CLAMP[field];
    if (range) num = Math.max(range[0], Math.min(range[1], num));
    cfg[typeKey][field] = Math.round(num);
    try {
        world.setDynamicProperty(CONFIG_KEY, JSON.stringify(cfg));
        return true;
    } catch (e) {
        console.warn("[Shop] failed to save event config: " + e);
        return false;
    }
}

/* ======================================================================= *
 *  AUTO-EVENTS TOGGLE - admin on/off switch for the whole scheduler
 * ======================================================================= */

const AUTO_ENABLED_KEY = "zc_auto_events_enabled";

export function isAutoEventsEnabled() {
    try {
        const raw = world.getDynamicProperty(AUTO_ENABLED_KEY);
        return raw === undefined ? true : !!raw;
    } catch (e) {
        return true;
    }
}

export function setAutoEventsEnabled(enabled, adminName) {
    try {
        world.setDynamicProperty(AUTO_ENABLED_KEY, !!enabled);
    } catch (e) {
        console.warn("[Shop] failed to save auto-events toggle: " + e);
        return;
    }
    logTransaction("admin", adminName, `${enabled ? "enabled" : "disabled"} automatic events`, 0);
    world.sendMessage(enabled
        ? "§a[Events] Automatic server events have been re-enabled by an admin."
        : "§7[Events] Automatic server events have been paused by an admin.");
}

/* ======================================================================= *
 *  FLASH SALE - one shop category on a temporary buy-price discount.
 * ======================================================================= */

const SALE_KEY = "zc_sale_event";

function loadSale() {
    try {
        const raw = world.getDynamicProperty(SALE_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveSale(ev) {
    try {
        world.setDynamicProperty(SALE_KEY, ev ? JSON.stringify(ev) : undefined);
    } catch (e) {
        console.warn("[Shop] failed to save sale event: " + e);
    }
}

function categoryName(categoryKey) {
    return (shopCategories[categoryKey] && shopCategories[categoryKey].name) || categoryKey;
}

function broadcastSaleStart(categoryKey, discountPct, durationMin) {
    world.sendMessage(`§l§6[SALE]§r §f${categoryName(categoryKey)} §7is §a${discountPct}% off§7 to buy for the next ${durationMin} minutes! §8(rare items excluded)`);
}

function broadcastSaleEnd(categoryKey) {
    world.sendMessage(`§7[SALE] The ${categoryName(categoryKey)} sale has ended.`);
}

function getActiveSale() {
    const ev = loadSale();
    if (!ev) return null;
    if (Date.now() >= ev.endsAt) {
        saveSale(null);
        broadcastSaleEnd(ev.categoryKey);
        return null;
    }
    return ev;
}

export function getBuyDiscount(categoryKey) {
    const ev = getActiveSale();
    return ev && ev.categoryKey === categoryKey ? ev.discountPct / 100 : 0;
}

export function isOnSale(categoryKey) {
    const ev = getActiveSale();
    return !!(ev && ev.categoryKey === categoryKey);
}

export function getActiveSaleCategory() {
    const ev = getActiveSale();
    return ev ? ev.categoryKey : null;
}

function startSaleEvent(source) {
    const keys = Object.keys(shopCategories);
    if (keys.length === 0) return;
    const { durationMin, discountPct } = getEventConfig().sale;
    const durationMs = durationMin * 60 * 1000;
    const categoryKey = keys[Math.floor(Math.random() * keys.length)];
    const endsAt = Date.now() + durationMs;
    saveSale({ categoryKey, endsAt, discountPct });
    logTransaction("event", "SYSTEM", `Flash sale started: ${categoryName(categoryKey)} (-${discountPct}% buy on non-rare items, ${durationMin}min)`, 0);
    recordEvent("sale", "started", source, `${categoryName(categoryKey)} -${discountPct}%, ${durationMin}min`);
    broadcastSaleStart(categoryKey, discountPct, durationMin);
}

/* ======================================================================= *
 *  LUCKY HOUR - temporary crate odds boost.
 * ======================================================================= */

const LUCKY_HOUR_KEY = "zc_lucky_hour_event";

function loadLuckyHour() {
    try {
        const raw = world.getDynamicProperty(LUCKY_HOUR_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveLuckyHour(ev) {
    try {
        world.setDynamicProperty(LUCKY_HOUR_KEY, ev ? JSON.stringify(ev) : undefined);
    } catch (e) {
        console.warn("[Shop] failed to save lucky hour event: " + e);
    }
}

function broadcastLuckyHourStart(durationMin) {
    world.sendMessage(`§l§d[LUCKY HOUR]§r §fCrate odds are boosted for the next ${durationMin} minutes - better shots at Rare+ on every crate!`);
}

function broadcastLuckyHourEnd() {
    world.sendMessage("§7[LUCKY HOUR] The odds boost has ended - crates are back to normal.");
}

function getActiveLuckyHour() {
    const ev = loadLuckyHour();
    if (!ev) return null;
    if (Date.now() >= ev.endsAt) {
        saveLuckyHour(null);
        broadcastLuckyHourEnd();
        return null;
    }
    return ev;
}

export function isLuckyHourActive() {
    return !!getActiveLuckyHour();
}

export function applyLuckyHourBoost(weights) {
    const ev = getActiveLuckyHour();
    if (!ev) return weights;
    const common = weights.common || 0;
    if (common <= 0) return weights;

    const others = Object.keys(weights).filter(k => k !== "common" && k !== "mythical" && (weights[k] || 0) > 0);
    const othersTotal = others.reduce((sum, k) => sum + weights[k], 0);
    if (othersTotal <= 0) return weights;

    const shiftAmount = common * (ev.shiftPct / 100);
    const boosted = { ...weights, common: common - shiftAmount };
    for (const k of others) {
        boosted[k] = weights[k] + shiftAmount * (weights[k] / othersTotal);
    }
    return boosted;
}

function startLuckyHourEvent(source) {
    const { durationMin, shiftPct } = getEventConfig().lucky;
    const durationMs = durationMin * 60 * 1000;
    const endsAt = Date.now() + durationMs;
    saveLuckyHour({ endsAt, shiftPct });
    logTransaction("event", "SYSTEM", `Lucky Hour started (crate odds boosted, ${durationMin}min)`, 0);
    recordEvent("lucky", "started", source, `+${shiftPct}% shift, ${durationMin}min`);
    broadcastLuckyHourStart(durationMin);
}

/* ======================================================================= *
 *  KILL BOUNTY - first kill on a random mob wins cash + a crate voucher.
 * ======================================================================= */

const BOUNTY_KEY = "zc_bounty_event";
const BOUNTY_MOB_POOL = [
    "minecraft:enderman",
    "minecraft:witch",
    "minecraft:pillager",
    "minecraft:vindicator",
    "minecraft:evoker",
    "minecraft:ravager",
    "minecraft:guardian",
    "minecraft:shulker",
    "minecraft:blaze",
    "minecraft:ghast",
    "minecraft:hoglin",
    "minecraft:zoglin",
    "minecraft:piglin_brute",
    "minecraft:wither_skeleton",
    "minecraft:breeze",
    "minecraft:creaking",
];

function loadBounty() {
    try {
        const raw = world.getDynamicProperty(BOUNTY_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveBounty(ev) {
    try {
        world.setDynamicProperty(BOUNTY_KEY, ev ? JSON.stringify(ev) : undefined);
    } catch (e) {
        console.warn("[Shop] failed to save bounty event: " + e);
    }
}

function broadcastBountyStart(mobId, reward, durationMin) {
    world.sendMessage(`§l§c[BOUNTY]§r §fFirst to kill a §e${formatMobName(mobId)}§f wins §a${reward} ZMC§f + a §bCrate Key§f! §7(next ${durationMin} min)`);
}

function broadcastBountyExpire(mobId) {
    world.sendMessage(`§7[BOUNTY] Nobody killed the ${formatMobName(mobId)} in time - the bounty has expired.`);
}

function broadcastBountyClaim(player, mobId, reward) {
    world.sendMessage(`§l§a[BOUNTY]§r §f${player.name} §7slew the §e${formatMobName(mobId)}§7 and claimed §a${reward} ZMC§7 + a §bCrate Key§7!`);
}

function getActiveBounty() {
    const ev = loadBounty();
    if (!ev) return null;
    if (Date.now() >= ev.endsAt) {
        saveBounty(null);
        broadcastBountyExpire(ev.mobId);
        return null;
    }
    return ev;
}

export function isBountyActive() {
    return !!getActiveBounty();
}

function startBountyEvent(source) {
    const { durationMin, reward } = getEventConfig().bounty;
    const durationMs = durationMin * 60 * 1000;
    const mobId = BOUNTY_MOB_POOL[Math.floor(Math.random() * BOUNTY_MOB_POOL.length)];
    const endsAt = Date.now() + durationMs;
    saveBounty({ mobId, endsAt, reward });
    logTransaction("event", "SYSTEM", `Kill Bounty started: ${formatMobName(mobId)} (+${reward} ZMC + crate key, ${durationMin}min)`, 0);
    recordEvent("bounty", "started", source, `${formatMobName(mobId)}, +${reward} ZMC, ${durationMin}min`);
    broadcastBountyStart(mobId, reward, durationMin);
}

world.afterEvents.entityDie.subscribe(event => {
    try {
        const ev = getActiveBounty();
        if (!ev) return;

        const { deadEntity, damageSource } = event;
        if (deadEntity.typeId !== ev.mobId) return;

        const killer = damageSource && damageSource.damagingEntity;
        if (!killer || killer.typeId !== "minecraft:player") return;

        saveBounty(null);

        addMoney(killer, ev.reward);
        grantFreeCrateOpen(killer);
        logTransaction("event", killer.name, `claimed Kill Bounty (${formatMobName(ev.mobId)}) -> +${ev.reward} ZMC + crate key`, 0);
        recordEvent("bounty", "claimed", "auto", `${killer.name} killed ${formatMobName(ev.mobId)}`);
        broadcastBountyClaim(killer, ev.mobId, ev.reward);
        killer.sendMessage("§bYour Crate Key is waiting - open the Mystery Crates menu to use it.");
    } catch (e) {
        console.warn("[Shop] bounty kill handling error: " + e);
    }
});

/* ======================================================================= *
 *  MINE RUSH - force-restart every mine tier with boosted ore for a bit.
 * ======================================================================= */

function startMineRushEvent(source) {
    const { durationMin, multiplier } = getEventConfig().mine;
    const durationMs = durationMin * 60 * 1000;
    logTransaction("event", "SYSTEM", `Mine Rush started (${multiplier}x ore odds, ${durationMin}min)`, 0);
    recordEvent("mine", "started", source, `${multiplier}x ore, ${durationMin}min`);
    startMineRush(durationMs, multiplier);
}

/* ======================================================================= *
 *  DOUBLE CASH HOUR - temporary multiplier on every sell payout.
 * ======================================================================= */
// Sell-side only, mirrors Flash Sale's buy-side-only rule in reverse - a
// discount AND a payout boost running at once would be a free arbitrage
// loop, but since only one event runs at a time that's already impossible.
// Also mirrors Flash Sale's rare-item exclusion (isRareItem(), sellPrice
// tied to buyCost >= 4000): a stockpiled rare-item dump timed to the event
// window would inject a lot of currency in one shot with nothing pulling it
// back out, so those are excluded from the boost - see market.js/
// computeTotal() where getSellMultiplier() is actually applied. This module
// only tracks whether the event is active and how strong it is; it doesn't
// know about individual items.

const CASH_KEY = "zc_double_cash_event";

function loadDoubleCash() {
    try {
        const raw = world.getDynamicProperty(CASH_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveDoubleCash(ev) {
    try {
        world.setDynamicProperty(CASH_KEY, ev ? JSON.stringify(ev) : undefined);
    } catch (e) {
        console.warn("[Shop] failed to save double cash event: " + e);
    }
}

function broadcastCashStart(multiplierPct, durationMin) {
    const factor = (multiplierPct / 100).toFixed(2).replace(/\.?0+$/, "");
    world.sendMessage(`§l§a[DOUBLE CASH]§r §fAll item sell payouts are §a${factor}x§f for the next ${durationMin} minutes - sell now!`);
}

function broadcastCashEnd() {
    world.sendMessage("§7[DOUBLE CASH] The payout boost has ended - sell prices are back to normal.");
}

function getActiveDoubleCash() {
    const ev = loadDoubleCash();
    if (!ev) return null;
    if (Date.now() >= ev.endsAt) {
        saveDoubleCash(null);
        broadcastCashEnd();
        return null;
    }
    return ev;
}

export function isDoubleCashActive() {
    return !!getActiveDoubleCash();
}

export function getSellMultiplier() {
    const ev = getActiveDoubleCash();
    return ev ? ev.multiplierPct / 100 : 1;
}

function startDoubleCashEvent(source) {
    const { durationMin, multiplierPct } = getEventConfig().cash;
    const durationMs = durationMin * 60 * 1000;
    const endsAt = Date.now() + durationMs;
    saveDoubleCash({ endsAt, multiplierPct });
    logTransaction("event", "SYSTEM", `Double Cash Hour started (${multiplierPct}% sell payouts, ${durationMin}min)`, 0);
    recordEvent("cash", "started", source, `${multiplierPct}% payouts, ${durationMin}min`);
    broadcastCashStart(multiplierPct, durationMin);
}

function startParkourRushEvent(source) {
    const { durationMin } = getEventConfig().parkour;
    const durationMs = durationMin * 60 * 1000;
    const course = startParkourRush(durationMs);
    logTransaction("event", "SYSTEM", `Parkour Rush started: ${course.name} (+${course.reward} ZMC to first finisher, ${durationMin}min)`, 0);
    recordEvent("parkour", "started", source, `${course.name}, +${course.reward} ZMC, ${durationMin}min`);
    world.sendMessage(`§b§l🏁 PARKOUR RUSH!§r §bFirst to finish "${course.name}" §r§b(${course.difficulty}§r§b) wins §a${course.reward} ZMC§r§b! Open the shop menu > Parkour to join. Ends in ${durationMin} minutes.`);
}

/* ======================================================================= *
 *  WORLD BOSS - a tough mob spawns in a dedicated Raid Arena (never in
 *  anyone's base, land claim, the mine, a parkour course, or the PvP
 *  arena - those had no spawn-location filtering before, so this sidesteps
 *  the problem entirely instead of trying to filter every possible player
 *  context). Everyone online gets a Join/Not Now popup the moment it
 *  starts; declining just closes the popup, since invshop.js's main menu
 *  carries a standing "World Boss Raid" button for as long as the fight is
 *  live, so there's always a second way in (or a way to leave early).
 *
 *  Unlike Kill Bounty (winner-take-all on a normal mob), everyone who lands
 *  hits on it gets paid a cut of the pot proportional to their share of
 *  total damage, plus a Crate Key each - and whoever did the most damage
 *  gets a bonus Key. It's the one event type here that's better with more
 *  people fighting together instead of racing each other.
 *
 *  State lives in memory only (not a dynamic property), same tradeoff
 *  pvpArena.js's activeMatches Map makes: a live Entity reference can't be
 *  serialized anyway, and losing an in-progress boss on a server restart is
 *  an acceptable edge case for a bounded, temporary event. bossRaidJoined
 *  (who's in the arena, and where to send them back) has the same tradeoff.
 *
 *  Known simplification: Crate Key payouts need a live Player object
 *  (crateVouchers.js writes a dynamic property on the player), so only
 *  contributors still online when the boss dies get one. ZMC payouts use
 *  mailbox.js's queueMoney() instead, which works by name whether the
 *  player is online or not, so nobody misses out on the cash share.
 * ======================================================================= */

const BOSS_MOB_ID = "minecraft:ravager";
const BOSS_NAME_TAG = "§4§l☠ World Boss ☠";

// Dedicated Raid Arena. Originally at x=22000, moved to x=21300 on suspicion
// that was past this world's border (if a world border is set below a given
// coordinate, that area becomes permanently unloadable, which looks exactly
// like "couldn't load in time" no matter how long you retry - that's still
// worth checking directly via world settings/‌worldborder if this keeps
// happening). x=21300 then failed the same way even after 100s of retries
// and preload, so it's now at x=21150 - inside the same strip as pvpArena.js
// (x=21000-21089) and parkour.js (x=20000+), both of which build/load fine,
// clear of the 3 PvP arenas.
const BOSS_ARENA_DIM_ID = "minecraft:overworld";
const BOSS_ARENA_X = 21150;
const BOSS_ARENA_Z = 20000;
const BOSS_ARENA_Y = 180;
const BOSS_ARENA_RADIUS = 20; // 41x41 floor - room for a group fight, bigger than the 1v1 duel arena
const BOSS_ARENA_WALL_HEIGHT = 5;
const BOSS_FLOOR_BLOCK = "minecraft:smooth_quartz";
const BOSS_WALL_BLOCK = "minecraft:glass";

const BOSS_ARENA_BOUNDS = {
    minX: BOSS_ARENA_X - BOSS_ARENA_RADIUS - 2, maxX: BOSS_ARENA_X + BOSS_ARENA_RADIUS + 2,
    minY: BOSS_ARENA_Y - 10, maxY: BOSS_ARENA_Y + BOSS_ARENA_WALL_HEIGHT + 10,
    minZ: BOSS_ARENA_Z - BOSS_ARENA_RADIUS - 2, maxZ: BOSS_ARENA_Z + BOSS_ARENA_RADIUS + 2,
};

let bossFight = null; // { entity, endsAt, reward, dimensionId, damage: Map<playerName, totalDamage> }
const bossRaidJoined = new Map(); // playerName -> { location, dimensionId } to restore on leave/fight end

function findOnlinePlayerByName(name) {
    return world.getAllPlayers().find(p => p.name === name) || null;
}

let lastBossArenaError = null; // surfaced in the final give-up message so it's visible in chat, not just the content log
let lastBossDamageInfo = null; // most recent hit on the boss - surfaced if it dies unexpectedly fast, instead of just a mystery

function ensureBossArenaLoaded() {
    const dim = world.getDimension(BOSS_ARENA_DIM_ID);
    try {
        dim.runCommand("tickingarea remove boss_raid");
    } catch (e) {
        // fine - didn't exist yet
    }
    try {
        const b = BOSS_ARENA_BOUNDS;
        dim.runCommand(`tickingarea add ${b.minX} ${b.minY} ${b.minZ} ${b.maxX} ${b.maxY} ${b.maxZ} boss_raid true`);
    } catch (e) {
        lastBossArenaError = "tickingarea add threw: " + e;
        console.warn("[Shop] boss raid arena failed to create ticking area: " + e);
    }
}

// /fill kept returning successCount 0 even right next to the (working)
// PvP arenas, while parkour.js and pvpArena.js - the only other systems
// that build remote arenas - both use direct per-block getBlock()/
// setPermutation() and build fine. /fill and setPermutation() apparently
// have different chunk-readiness requirements under the hood in this
// environment, and /fill was consistently losing that comparison. This
// switches to the exact same per-block method that already works
// elsewhere in this addon instead of continuing to fight /fill.
function setBossBlock(dim, x, y, z, permutation) {
    try {
        const block = dim.getBlock({ x, y, z });
        if (block) {
            block.setPermutation(permutation);
            return true;
        }
    } catch (e) {
        // chunk not loaded yet - non-fatal, the retry loop above tries again
    }
    return false;
}

function placeBossArenaBlocks() {
    const dim = world.getDimension(BOSS_ARENA_DIM_ID);
    const cx = BOSS_ARENA_X, cz = BOSS_ARENA_Z, r = BOSS_ARENA_RADIUS;
    const wallTop = BOSS_ARENA_Y + BOSS_ARENA_WALL_HEIGHT;
    const floorPerm = BlockPermutation.resolve(BOSS_FLOOR_BLOCK);
    const wallPerm = BlockPermutation.resolve(BOSS_WALL_BLOCK);

    let floorPlaced = 0;
    const floorExpected = (2 * r + 1) * (2 * r + 1);
    for (let x = cx - r; x <= cx + r; x++) {
        for (let z = cz - r; z <= cz + r; z++) {
            if (setBossBlock(dim, x, BOSS_ARENA_Y, z, floorPerm)) floorPlaced++;
        }
    }
    if (floorPlaced === 0) {
        lastBossArenaError = "getBlock/setPermutation placed 0 floor blocks - chunk likely still loading/generating";
        return { floorPlaced, floorExpected };
    }

    // Walls (4 sides) - non-fatal if these fail, the floor is what matters
    // for spawning/fall safety.
    for (let x = cx - r; x <= cx + r; x++) {
        for (let y = BOSS_ARENA_Y + 1; y <= wallTop; y++) {
            setBossBlock(dim, x, y, cz - r, wallPerm);
            setBossBlock(dim, x, y, cz + r, wallPerm);
        }
    }
    for (let z = cz - r; z <= cz + r; z++) {
        for (let y = BOSS_ARENA_Y + 1; y <= wallTop; y++) {
            setBossBlock(dim, cx - r, y, z, wallPerm);
            setBossBlock(dim, cx + r, y, z, wallPerm);
        }
    }

    return { floorPlaced, floorExpected };
}

// bossArenaFloorComplete only flips true once every single floor tile has
// been confirmed placed - see the note on ensureBossArenaBuilt() below for
// why that matters. Once true, bossArenaLooksBuilt() falls back to a cheap
// single-tile spot check instead of re-scanning the whole floor every call.
let bossArenaFloorComplete = false;

function bossArenaLooksBuilt() {
    if (!bossArenaFloorComplete) return false;
    try {
        const dim = world.getDimension(BOSS_ARENA_DIM_ID);
        const block = dim.getBlock({ x: BOSS_ARENA_X, y: BOSS_ARENA_Y, z: BOSS_ARENA_Z });
        return !!block && block.typeId === BOSS_FLOOR_BLOCK;
    } catch (e) {
        return false;
    }
}

// Clears the interior air space back to empty air (leaves the floor at
// BOSS_ARENA_Y and the wall shell alone - only the space strictly between
// them gets wiped). Run before every fight starts so any junk that got
// built in there before the after-event backup existed (or slipped past
// it some other way) doesn't carry over fight to fight.
function clearBossArenaInterior() {
    const dim = world.getDimension(BOSS_ARENA_DIM_ID);
    const cx = BOSS_ARENA_X, cz = BOSS_ARENA_Z, r = BOSS_ARENA_RADIUS;
    const wallTop = BOSS_ARENA_Y + BOSS_ARENA_WALL_HEIGHT;
    const airPerm = BlockPermutation.resolve("minecraft:air");
    for (let x = cx - r + 1; x <= cx + r - 1; x++) {
        for (let z = cz - r + 1; z <= cz + r - 1; z++) {
            for (let y = BOSS_ARENA_Y + 1; y <= wallTop; y++) {
                setBossBlock(dim, x, y, z, airPerm);
            }
        }
    }
}

// Returns true if the arena is (now) actually there. Trusts /fill's own
// successCount first since that's a direct report from the command that
// did the placing - falls back to the getBlock probe only if that count
// was missing for some reason (older API without successCount, etc).
//
// bossTickingAreaRequested used to guard against EVER re-adding the ticking
// area again after the first attempt, on the theory that removing/re-adding
// it on every single retry was resetting in-progress chunk generation. That
// protected against one problem but caused a worse one: if that very first
// request silently failed or landed in a bad moment (e.g. right at world
// start, before the dimension was fully ready), the flag stayed permanently
// true and nothing ever asked for the ticking area again - so the arena
// could be dead for the rest of that server session, which is exactly the
// "sometimes the arena doesn't spawn" symptom. Now it's re-requested every
// BOSS_TICKING_REREQUEST_ATTEMPTS attempts instead of exactly once ever -
// still spaced out enough to give a load in progress room to finish, but
// no longer able to get permanently stuck on a single bad request.
let bossTickingAreaRequested = false;
let bossTickingAreaAttempts = 0;
const BOSS_TICKING_REREQUEST_ATTEMPTS = 20; // ~10s apart at the 10-tick retry cadence

function ensureBossArenaBuilt() {
    if (bossArenaLooksBuilt()) return true;
    lastBossArenaError = null;
    if (!bossTickingAreaRequested || bossTickingAreaAttempts % BOSS_TICKING_REREQUEST_ATTEMPTS === 0) {
        ensureBossArenaLoaded();
        bossTickingAreaRequested = true;
    }
    bossTickingAreaAttempts++;
    const { floorPlaced, floorExpected } = placeBossArenaBlocks();
    if (floorPlaced === 0) {
        return false;
    }
    if (floorPlaced < floorExpected) {
        // Used to accept this as "built" the moment a single center tile
        // landed, even if plenty of other tiles silently failed (chunk
        // edges still loading). Any unfilled floor tile is just open air at
        // y=180 out here, and the boss (or a player) wandering onto one
        // falls straight through and out of sight - which is exactly what
        // "boss ain't here even though it confirmed it was alive" looks
        // like. Keep retrying until every tile is actually down.
        lastBossArenaError = `floor only ${floorPlaced}/${floorExpected} tiles placed - still waiting on remaining chunks`;
        return false;
    }
    bossArenaFloorComplete = true;
    return true;
}

// Tighter than BOSS_ARENA_BOUNDS (which pads out for the fall-catch check) -
// this is just the actual floor/wall footprint, same distinction parkour.js
// draws between a course's full bounds and its "no build" zone.
function isInsideBossArena(dimensionId, location) {
    if (dimensionId !== BOSS_ARENA_DIM_ID) return false;
    return location.x >= BOSS_ARENA_X - BOSS_ARENA_RADIUS - 1 && location.x <= BOSS_ARENA_X + BOSS_ARENA_RADIUS + 1
        && location.z >= BOSS_ARENA_Z - BOSS_ARENA_RADIUS - 1 && location.z <= BOSS_ARENA_Z + BOSS_ARENA_RADIUS + 1
        && location.y >= BOSS_ARENA_Y - 1 && location.y <= BOSS_ARENA_Y + BOSS_ARENA_WALL_HEIGHT + 1;
}

// Keep the arena an arena, not a build site - same rules as pvpArena.js.
try {
    world.beforeEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideBossArena(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't place blocks in the Raid Arena.");
        }
    });
} catch (err) {
    console.warn("[Shop] boss raid playerPlaceBlock hook failed to register: " + err);
}

// Backup for the placeBlock cancel above, same reasoning as parkour.js's
// backup: beforeEvents.playerPlaceBlock cancellation isn't a guaranteed
// catch-all (multi-block items, or the event not firing for some placement
// method), so this after-event rips out anything that actually landed
// instead of letting it sit there.
try {
    world.afterEvents.playerPlaceBlock.subscribe(e => {
        if (isInsideBossArena(e.dimension.id, e.block.location)) {
            try {
                e.block.setPermutation(BlockPermutation.resolve("minecraft:air"));
                e.player.sendMessage("§cThat block was removed - the Raid Arena can't be built on.");
            } catch (err) {
                // non-fatal
            }
        }
    });
} catch (err) {
    console.warn("[Shop] boss raid playerPlaceBlock after-event backup failed to register: " + err);
}

try {
    world.beforeEvents.playerBreakBlock.subscribe(e => {
        if (isInsideBossArena(e.dimension.id, e.block.location)) {
            e.cancel = true;
            e.player.sendMessage("§cYou can't break blocks in the Raid Arena.");
        }
    });
} catch (err) {
    console.warn("[Shop] boss raid playerBreakBlock hook failed to register: " + err);
}

// Bucket placement doesn't fire playerPlaceBlock on Bedrock - same gap
// pvpArena.js and parkour.js both work around. Cancel the bucket use
// itself instead, based on where the player is standing.
const BOSS_ARENA_LIQUID_BUCKETS = new Set([
    "minecraft:water_bucket",
    "minecraft:lava_bucket",
    "minecraft:powder_snow_bucket",
]);

try {
    world.beforeEvents.itemUse.subscribe(e => {
        if (!BOSS_ARENA_LIQUID_BUCKETS.has(e.itemStack?.typeId)) return;
        if (isInsideBossArena(e.source.dimension.id, e.source.location)) {
            e.cancel = true;
            e.source.sendMessage("§cNo buckets in the Raid Arena.");
        }
    });
} catch (err) {
    console.warn("[Shop] boss raid itemUse (bucket) hook failed to register: " + err);
}

// No player-vs-player fighting in the arena - this is a co-op raid on the
// boss, not a free-for-all. There's no cancelable "before" version of
// entityHurt in the scripting API (moderation.js and parkour.js run into
// the same limit), so instead of stopping the hit, heal the victim back by
// the exact damage dealt - same trick both of those use elsewhere.
try {
    world.afterEvents.entityHurt.subscribe(event => {
        const { hurtEntity, damage, damageSource } = event;
        if (hurtEntity.typeId !== "minecraft:player") return;
        const attacker = damageSource && damageSource.damagingEntity;
        if (!attacker || attacker.typeId !== "minecraft:player") return;
        if (!isInsideBossArena(hurtEntity.dimension.id, hurtEntity.location)) return;
        try {
            const health = hurtEntity.getComponent("minecraft:health");
            if (health) health.setCurrentValue(Math.min(health.currentValue + damage, health.effectiveMax));
            attacker.sendMessage("§cNo PvP in the Raid Arena - save it for the boss.");
        } catch (e) {
            // non-fatal
        }
    });
} catch (err) {
    console.warn("[Shop] boss raid PvP-block entityHurt hook failed to register: " + err);
}

// Spread joiners out a little instead of stacking everyone on one block.
// Based on the boss's actual current position (not just the arena's
// static center) - if it's moved at all since spawning, teleporting to a
// random point in the room isn't good enough, this guarantees landing
// within a few blocks of wherever it really is right now.
function bossArenaJoinSpot() {
    const base = (bossFight && bossFight.entity && bossFight.entity.isValid())
        ? bossFight.entity.location
        : { x: BOSS_ARENA_X, y: BOSS_ARENA_Y + 1, z: BOSS_ARENA_Z };
    const angle = Math.random() * Math.PI * 2;
    const dist = 2 + Math.random() * 3; // 2-5 blocks out, close enough to see it immediately
    return {
        x: base.x + Math.cos(angle) * dist,
        y: BOSS_ARENA_Y + 1,
        z: base.z + Math.sin(angle) * dist,
    };
}

// Teleports everyone who joined the raid back to wherever they were when
// they joined - called once the fight is over one way or another (kill,
// flee, or an admin force-end), same "always restore, no matter how it
// ends" rule pvpArena.js follows for stashed gear.
function returnAllRaidPlayers() {
    for (const [name, saved] of bossRaidJoined) {
        const player = findOnlinePlayerByName(name);
        if (!player) continue; // they'll just stay wherever they respawn - acceptable edge case
        try {
            const dim = world.getDimension(saved.dimensionId);
            player.teleport(saved.location, { dimension: dim });
            player.sendMessage("§7The World Boss fight is over - you've been returned to where you were.");
        } catch (e) {
            console.warn(`[Shop] boss raid failed to return ${name}: ` + e);
        }
    }
    bossRaidJoined.clear();
}

// Rescues anyone who falls out of the arena, same cadence/reasoning as
// pvpArena.js's checkArenaFalls. Also catches the boss entity itself -
// previously only players got teleported back, so if the boss ever fell
// through (e.g. a floor gap from a partial build, now fixed above, or
// simple knockback near an edge) it could silently vanish out of sight
// with nothing bringing it back.
function checkBossArenaFalls() {
    if (!bossFight) return;

    // Self-heal: if the boss entity has gone invalid WITHOUT going through
    // the normal entityDie handler (which nulls out bossFight the instant
    // it fires), it didn't die in a fight - it silently vanished. The most
    // likely cause: the arena is far out at x=21150, so if the only nearby
    // player died and got respawned back at normal world spawn, the boss
    // was left with nobody within normal mob-despawn range and the game's
    // own distance-based despawn rule took it, regardless of our ticking
    // area (that keeps the chunk simulating, but doesn't override that
    // rule). Rather than let the fight silently die with it, respawn a
    // fresh boss at the same spot and keep the same timer/damage-shares so
    // contributions aren't lost and the fight just continues.
    if (!bossFight.entity.isValid()) {
        respawnVanishedBoss();
        return;
    }

    for (const name of bossRaidJoined.keys()) {
        const player = findOnlinePlayerByName(name);
        if (!player) continue;
        if (player.dimension.id !== BOSS_ARENA_DIM_ID) continue;
        if (player.location.y >= BOSS_ARENA_Y - 5) continue;
        ensureBossArenaBuilt();
        player.teleport(bossArenaJoinSpot(), { dimension: world.getDimension(BOSS_ARENA_DIM_ID) });
        player.sendMessage("§7You fell out of the Raid Arena - back you go.");
    }
    try {
        const entity = bossFight.entity;
        if (entity && entity.isValid() && entity.location.y < BOSS_ARENA_Y - 5) {
            entity.teleport(
                { x: BOSS_ARENA_X, y: BOSS_ARENA_Y + 1, z: BOSS_ARENA_Z },
                { dimension: world.getDimension(BOSS_ARENA_DIM_ID) }
            );
        }
    } catch (e) {
        // non-fatal - worst case it stays lost until the fight times out
    }
}

function respawnVanishedBoss() {
    if (!bossFight) return;
    const { resistanceLevel, strengthLevel } = bossFight;
    const dim = world.getDimension(BOSS_ARENA_DIM_ID);
    const spawnLoc = { x: BOSS_ARENA_X, y: BOSS_ARENA_Y + 1, z: BOSS_ARENA_Z };

    let entity = null;
    try {
        const candidate = dim.spawnEntity(BOSS_MOB_ID, spawnLoc);
        if (candidate && candidate.isValid()) entity = candidate;
    } catch (e) {
        // will retry on the next 0.25s tick since bossFight.entity stays invalid
    }
    if (!entity) return;

    bossFight.entity = entity;
    try {
        entity.nameTag = BOSS_NAME_TAG;
        entity.addEffect("resistance", 999999, { amplifier: resistanceLevel, showParticles: false });
        entity.addEffect("strength", 999999, { amplifier: strengthLevel, showParticles: false });
        entity.addEffect("glowing", 999999, { showParticles: false });
    } catch (e) {
        // non-fatal - the entity itself is still valid, just missing buffs briefly
    }
    world.sendMessage(`${BOSS_NAME_TAG}§r §7flickered out and reappeared - the fight's still on, get back in there!`);
}

function despawnBoss() {
    try {
        if (bossFight && bossFight.entity && bossFight.entity.isValid()) bossFight.entity.remove();
    } catch (e) {
        // already gone - fine
    }
    returnAllRaidPlayers();
}

// Shows every online player a Yes/No prompt to join the raid the moment it
// starts. Declining just closes the popup - isBossActive() being exported
// lets invshop.js surface a standing "World Boss Raid" menu button for as
// long as the fight is live, so a "No" now isn't a "no forever".
function promptJoinBoss(player, reward, durationMin) {
    new ActionFormData()
        .title("§4§lWorld Boss Raid")
        .body(`§fA World Boss just spawned in the Raid Arena! Everyone who damages it splits §a${reward} ZMC§f by contribution, plus a §bCrate Key§f each - top damage gets a bonus Key. §7(${durationMin} min, or it flees)\n\n§eJoin now?`)
        .button("§a§lJoin the Raid")
        .button("§7Not now")
        .show(player)
        .then(r => {
            if (r.canceled || r.selection !== 0) {
                player.sendMessage("§7No worries - open the shop menu > World Boss Raid to join anytime while it's live.");
                return;
            }
            joinBossFight(player);
        })
        .catch(e => console.warn("[Shop] boss raid join prompt error: " + e));
}

function broadcastBossStart(reward, durationMin) {
    world.sendMessage(`${BOSS_NAME_TAG}§r §fsomething huge just spawned in the §bRaid Arena§f! Everyone who damages it splits §a${reward} ZMC§f by contribution, plus a §bCrate Key§f each - top damage gets a bonus Key. §7(${durationMin} min, or it flees)`);
    world.getAllPlayers().forEach(p => promptJoinBoss(p, reward, durationMin));
}

function broadcastBossEscape() {
    world.sendMessage(`§7[World Boss] Nobody finished it off in time - it fled. No rewards this time.`);
}

function broadcastBossDeath(damageEntries, reward) {
    const totalDamage = damageEntries.reduce((sum, [, d]) => sum + d, 0) || 1;
    const sorted = [...damageEntries].sort((a, b) => b[1] - a[1]);
    const lines = sorted.map(([name, dmg], i) => {
        const share = Math.max(1, Math.round(reward * (dmg / totalDamage)));
        return `§7${i + 1}. §f${name} §7- ${Math.round((dmg / totalDamage) * 100)}% dmg -> §a${share} ZMC${i === 0 ? " §7+ §bbonus Crate Key" : ""}`;
    });
    world.sendMessage(`${BOSS_NAME_TAG}§r §fis down! ${sorted.length} player${sorted.length === 1 ? "" : "s"} shared the bounty:\n${lines.join("\n")}`);
}

export function isBossActive() {
    if (!bossFight) return false;
    if (Date.now() >= bossFight.endsAt) {
        despawnBoss();
        bossFight = null;
        broadcastBossEscape();
        return false;
    }
    return true;
}

// Lets invshop.js show reward/time-left on the standing menu button without
// reaching into this module's private state directly.
export function getBossRaidStatus() {
    if (!isBossActive()) return null;
    return { reward: bossFight.reward, endsAt: bossFight.endsAt };
}

const BOSS_ARENA_BUILD_RETRY_TICKS = 10; // ~0.5s between attempts
const BOSS_ARENA_BUILD_MAX_ATTEMPTS = 200; // ~100s total before giving up - loading has been intermittent, give it a lot of headroom

function startBossEvent(source) {
    if (world.getAllPlayers().length === 0) return;
    const config = getEventConfig().boss;
    trySpawnBoss(source, config, 0);
}

// The chunk out at x=21150 may not be fully loaded the instant this fires
// (right after the world starts, or the very first time the arena is ever
// needed) - instead of giving up after one failed attempt, retry a handful
// of times with a short delay before actually reporting a failure.
// ensureBossArenaBuilt() re-adds the ticking area and re-runs /fill on
// every retry, which keeps nudging the chunk to load.
function trySpawnBoss(source, config, attempt) {
    const built = ensureBossArenaBuilt();
    if (!built) {
        if (attempt >= BOSS_ARENA_BUILD_MAX_ATTEMPTS) {
            console.warn(`[Shop] world boss: raid arena never finished loading after ${BOSS_ARENA_BUILD_MAX_ATTEMPTS} attempts, giving up`);
            notifyBossTrigger(source, `§cThe Raid Arena couldn't load in time (x=21150, z=20000, overworld). Last error: ${lastBossArenaError || "unknown"}`);
            return;
        }
        system.runTimeout(() => trySpawnBoss(source, config, attempt + 1), BOSS_ARENA_BUILD_RETRY_TICKS);
        return;
    }
    spawnBossNow(source, config);
}

function spawnBossNow(source, config) {
    // Hostile mobs (Ravager included) get auto-removed on Peaceful
    // difficulty in Bedrock, even when spawned via script/command and
    // even with a name tag - there's no way around this, so fail fast
    // with a clear reason instead of silently spawning-then-vanishing.
    if (world.getDifficulty() === Difficulty.Peaceful) {
        notifyBossTrigger(source, "§cThe World Boss can't spawn on Peaceful difficulty - hostile mobs get auto-removed there. Switch to Easy/Normal/Hard and try again.");
        return;
    }

    const { durationMin, reward, resistanceLevel, strengthLevel } = config;
    const spawnLoc = { x: BOSS_ARENA_X, y: BOSS_ARENA_Y + 1, z: BOSS_ARENA_Z };
    const dim = world.getDimension(BOSS_ARENA_DIM_ID);

    clearBossArenaInterior();

    // Belt-and-suspenders: explicitly punch out a clear pocket of air right
    // at the spawn point before spawning into it, in case anything (a
    // leftover block, a corner of the wall fill, anything) is sitting
    // there. Ravagers are tall, so clear a few blocks up.
    const airPerm = BlockPermutation.resolve("minecraft:air");
    for (let x = spawnLoc.x - 1; x <= spawnLoc.x + 1; x++) {
        for (let z = spawnLoc.z - 1; z <= spawnLoc.z + 1; z++) {
            for (let y = spawnLoc.y; y <= spawnLoc.y + 3; y++) {
                setBossBlock(dim, x, y, z, airPerm);
            }
        }
    }

    // Retry the spawn itself up to 3 times - covers spawnEntity throwing,
    // returning nothing, or returning a reference that's already dead
    // (isValid() false) for whatever reason, without giving up on the
    // very first hiccup.
    let entity = null;
    let spawnAttemptError = null;
    for (let i = 0; i < 3 && !entity; i++) {
        try {
            const candidate = dim.spawnEntity(BOSS_MOB_ID, spawnLoc);
            if (candidate && candidate.isValid()) {
                entity = candidate;
            } else {
                spawnAttemptError = "spawnEntity returned " + (candidate ? "an invalid entity" : "nothing");
            }
        } catch (e) {
            spawnAttemptError = "spawnEntity threw: " + e;
        }
    }
    if (!entity) {
        console.warn("[Shop] world boss entity spawn failed after 3 attempts: " + spawnAttemptError);
        notifyBossTrigger(source, `§cWorld Boss failed to spawn after 3 attempts - ${spawnAttemptError}`);
        return;
    }

    bossFight = {
        entity,
        endsAt: Date.now() + durationMin * 60 * 1000,
        spawnedAt: Date.now(),
        reward,
        dimensionId: BOSS_ARENA_DIM_ID,
        damage: new Map(),
        resistanceLevel,
        strengthLevel,
    };
    lastBossDamageInfo = null;

    logTransaction("event", "SYSTEM", `World Boss started in the Raid Arena (+${reward} ZMC pot, ${durationMin}min)`, 0);
    recordEvent("boss", "started", source, `Raid Arena, +${reward} ZMC, ${durationMin}min`);
    broadcastBossStart(reward, durationMin);

    // Apply resistance/strength/nameTag right away, best-effort, instead of
    // waiting a full tick. The tick-later defer below was there to dodge a
    // Bedrock quirk where mutating an entity the instant it spawns can
    // silently misbehave - but it also meant the boss had ZERO damage
    // resistance for that first tick. A single strong hit landed in that
    // window (very possible with this server's end-game gear) could kill a
    // freshly-spawned 100 HP boss before its buffs ever applied, which is
    // exactly what "died within one tick" looks like. Try immediately, then
    // the deferred block below re-applies/confirms a tick later regardless,
    // so a same-tick mutation failure doesn't lose the buffs entirely.
    try {
        entity.nameTag = BOSS_NAME_TAG;
        entity.addEffect("resistance", 999999, { amplifier: resistanceLevel, showParticles: false });
        entity.addEffect("strength", 999999, { amplifier: strengthLevel, showParticles: false });
        entity.addEffect("glowing", 999999, { showParticles: false });
    } catch (e) {
        // non-fatal - the deferred block below will retry a tick later
    }

    // nameTag/effects re-applied a tick later too, in case the immediate
    // same-tick application above silently failed to stick.
    system.run(() => {
        if (!entity.isValid()) {
            notifyBossTrigger(source, `§cWorld Boss died within the first tick after spawning at x=21150 y=181 z=20000. Last hit recorded: ${lastBossDamageInfo || "none - likely environmental (suffocation/void) rather than a player hit"}.`);
            return;
        }
        try {
            entity.nameTag = BOSS_NAME_TAG;
        } catch (e) {
            console.warn("[Shop] world boss nameTag failed: " + e);
        }
        try {
            entity.addEffect("resistance", 999999, { amplifier: resistanceLevel, showParticles: false });
            entity.addEffect("strength", 999999, { amplifier: strengthLevel, showParticles: false });
            entity.addEffect("glowing", 999999, { showParticles: false });
        } catch (e) {
            console.warn("[Shop] world boss addEffect failed: " + e);
        }
        console.warn(`[Shop] world boss (${source}): confirmed alive one tick after spawn at x=${Math.round(entity.location.x)} y=${Math.round(entity.location.y)} z=${Math.round(entity.location.z)}`);
    });
}

// source is either "auto", or "admin:<name>" from forceStartEvent. Used to
// broadcast to everyone rather than just the triggering admin - this stuff
// needs to be visible during testing regardless of how the event started.
function notifyBossTrigger(source, message) {
    for (const p of world.getAllPlayers()) {
        p.sendMessage(message);
    }
    console.warn("[Shop] world boss (" + source + "): " + message);
}

// Exported so invshop.js's standing "World Boss Raid" menu button can join
// (or rejoin, e.g. after dying and respawning elsewhere) anyone who either
// declined the initial popup or wandered off mid-fight.
export function joinBossFight(player) {
    if (!isBossActive()) {
        player.sendMessage("§7There's no World Boss raid live right now.");
        return;
    }
    if (!bossRaidJoined.has(player.name)) {
        bossRaidJoined.set(player.name, {
            location: { x: player.location.x, y: player.location.y, z: player.location.z },
            dimensionId: player.dimension.id,
        });
    }
    ensureBossArenaBuilt();
    try {
        player.teleport(bossArenaJoinSpot(), { dimension: world.getDimension(BOSS_ARENA_DIM_ID) });
        player.sendMessage("§bTeleported to the Raid Arena - go get some hits on the World Boss!");
    } catch (e) {
        console.warn(`[Shop] boss raid join teleport failed for ${player.name}: ` + e);
    }
}

// Lets a joined player bail out early without waiting for the fight to end.
export function leaveBossRaid(player) {
    const saved = bossRaidJoined.get(player.name);
    if (!saved) {
        player.sendMessage("§7You're not in the Raid Arena.");
        return;
    }
    bossRaidJoined.delete(player.name);
    try {
        player.teleport(saved.location, { dimension: world.getDimension(saved.dimensionId) });
        player.sendMessage("§7You left the Raid Arena.");
    } catch (e) {
        console.warn(`[Shop] boss raid leave teleport failed for ${player.name}: ` + e);
    }
}

export function isPlayerInBossRaid(player) {
    return bossRaidJoined.has(player.name);
}

// However it's happening - one massive hit from an overpowered weapon,
// suffocation, void, or some interaction we haven't tracked down - the boss
// should never be able to die within moments of spawning. Rather than keep
// chasing individual causes one at a time, this closes off all of them at
// once: for BOSS_SPAWN_GRACE_MS after spawn, any damage is still recorded
// for reward-sharing (so players get credit for their hits), but the boss's
// health is topped back up immediately after, so it's physically unable to
// reach 0 during that window.
const BOSS_SPAWN_GRACE_MS = 5000;

world.afterEvents.entityHurt.subscribe(event => {
    if (!bossFight) return;
    try {
        const { hurtEntity, damage, damageSource } = event;
        if (hurtEntity.id !== bossFight.entity.id) return;
        lastBossDamageInfo = `${damage} dmg from ${damageSource ? damageSource.cause : "unknown cause"}` +
            (damageSource && damageSource.damagingEntity ? ` (${damageSource.damagingEntity.typeId})` : "");
        if (Date.now() - bossFight.spawnedAt < BOSS_SPAWN_GRACE_MS) {
            try {
                const health = hurtEntity.getComponent("minecraft:health");
                if (health) health.setCurrentValue(health.effectiveMax);
            } catch (e) {
                // non-fatal
            }
        }
        const attacker = damageSource && damageSource.damagingEntity;
        if (!attacker || attacker.typeId !== "minecraft:player") return;
        bossFight.damage.set(attacker.name, (bossFight.damage.get(attacker.name) || 0) + damage);
    } catch (e) {
        // non-fatal
    }
});

world.afterEvents.entityDie.subscribe(event => {
    if (!bossFight) return;
    try {
        const { deadEntity } = event;
        if (deadEntity.id !== bossFight.entity.id) return;

        const damageEntries = [...bossFight.damage.entries()];
        const reward = bossFight.reward;
        bossFight = null;
        returnAllRaidPlayers();

        if (damageEntries.length === 0) {
            broadcastBossEscape();
            return;
        }

        const totalDamage = damageEntries.reduce((sum, [, d]) => sum + d, 0) || 1;
        const sorted = damageEntries.sort((a, b) => b[1] - a[1]);
        const topName = sorted[0][0];

        sorted.forEach(([name, dmg]) => {
            const share = Math.max(1, Math.round(reward * (dmg / totalDamage)));
            queueMoney(name, share, "World Boss bounty share");
            const online = findOnlinePlayerByName(name);
            if (online) {
                grantFreeCrateOpen(online, name === topName ? 2 : 1);
                online.sendMessage(name === topName
                    ? "§b2 Crate Keys are waiting (bonus for top damage) - open the Mystery Crates menu to use them."
                    : "§bYour Crate Key is waiting - open the Mystery Crates menu to use it.");
                if (name === topName) {
                    grantSabotageTokens(online, 1);
                    online.sendMessage("§d👁 You also earned a Sabotage Token for top damage - check the Sabotage menu!");
                }
            }
        });

        logTransaction("event", topName, `World Boss defeated - ${sorted.length} contributor(s) split ${reward} ZMC`, 0);
        recordEvent("boss", "claimed", "auto", `${sorted.length} contributors, top: ${topName}`);
        broadcastBossDeath(sorted, reward);
    } catch (e) {
        console.warn("[Shop] world boss death handling error: " + e);
    }
});



/* ======================================================================= *
 *  SCHEDULER - one roll at a time, one event type at a time.
 * ======================================================================= */

const EVENT_TYPES = {
    sale: { label: "Flash Sale", start: startSaleEvent, isActive: () => !!getActiveSale(), endsAt: () => (getActiveSale() || {}).endsAt || 0 },
    lucky: { label: "Lucky Hour", start: startLuckyHourEvent, isActive: () => !!getActiveLuckyHour(), endsAt: () => (getActiveLuckyHour() || {}).endsAt || 0 },
    bounty: { label: "Kill Bounty", start: startBountyEvent, isActive: () => !!getActiveBounty(), endsAt: () => (getActiveBounty() || {}).endsAt || 0 },
    mine: { label: "Mine Rush", start: startMineRushEvent, isActive: () => isMineRushActive(), endsAt: () => getMineRushEndsAt() },
    cash: { label: "Double Cash Hour", start: startDoubleCashEvent, isActive: () => !!getActiveDoubleCash(), endsAt: () => (getActiveDoubleCash() || {}).endsAt || 0 },
    parkour: { label: "Parkour Rush", start: startParkourRushEvent, isActive: () => isParkourRushActive(), endsAt: () => getParkourRushEndsAt() },
    boss: { label: "World Boss", start: startBossEvent, isActive: () => isBossActive(), endsAt: () => (bossFight && bossFight.endsAt) || 0 },
};

function isAnyEventActive() {
    return Object.values(EVENT_TYPES).some(t => t.isActive());
}

function getActiveEventTypeKey() {
    for (const key of Object.keys(EVENT_TYPES)) {
        if (EVENT_TYPES[key].isActive()) return key;
    }
    return null;
}

function tryStartAnyEvent() {
    if (!isAutoEventsEnabled()) return;
    if (isAnyEventActive()) return;
    if (world.getAllPlayers().length < MIN_PLAYERS_FOR_EVENTS) return;
    if (Math.random() > START_CHANCE) return;

    const keys = Object.keys(EVENT_TYPES);
    const key = keys[Math.floor(Math.random() * keys.length)];
    EVENT_TYPES[key].start("auto");
}

// Same retry idea as trySpawnBoss, but silent (no admin to notify) and
// doesn't spawn anything - just gets the arena built well ahead of time
// in the background, so by the time anyone actually triggers a fight
// (auto roll is 4+ min out, or an admin manually forces it) the chunk
// has had as much of a head start as possible.
function warmBossArena(attempt) {
    if (ensureBossArenaBuilt()) return;
    if (attempt >= BOSS_ARENA_BUILD_MAX_ATTEMPTS) {
        console.warn("[Shop] world boss: background arena warm-up gave up - last error: " + lastBossArenaError);
        return;
    }
    system.runTimeout(() => warmBossArena(attempt + 1), BOSS_ARENA_BUILD_RETRY_TICKS);
}

export function startRandomEvents() {
    // Build the Raid Arena up front, same "give the world time to load
    // before placing blocks" timing as pvpArena.js's generateArenas() and
    // parkour.js's course builds. Building it lazily on first boss trigger
    // risked placing blocks in a chunk that hadn't finished loading yet.
    system.run(() => warmBossArena(0));
    system.runTimeout(() => tryStartAnyEvent(), 4800);
    system.runInterval(() => tryStartAnyEvent(), CHECK_INTERVAL_TICKS);
    system.runInterval(checkBossArenaFalls, 5); // every ~0.25s, same cadence as pvpArena.js's checkArenaFalls

    // Dying in the Raid Arena respawns a player at normal world spawn like
    // any other death - which, out at x=21150, can leave the boss with
    // nobody nearby at all. Pull them straight back in in that case (fight
    // still needs to be live; a fight that ended while they were dead just
    // leaves them at spawn like normal).
    try {
        world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
            if (initialSpawn) return;
            if (!bossRaidJoined.has(player.name)) return;
            if (!isBossActive()) return;
            joinBossFight(player);
        });
    } catch (err) {
        console.warn("[Shop] world boss playerSpawn rejoin hook failed to register: " + err);
    }
}

/* ======================================================================= *
 *  ADMIN CONTROL API - used by admin.js's Event Control panel
 * ======================================================================= */

export const EVENT_TYPE_LIST = Object.keys(EVENT_TYPES).map(key => ({ key, label: EVENT_TYPES[key].label }));

export function getActiveEventSummary() {
    const key = getActiveEventTypeKey();
    if (!key) return null;
    const endsAt = EVENT_TYPES[key].endsAt();
    return { key, label: EVENT_TYPES[key].label, endsAt, remainingMs: Math.max(0, endsAt - Date.now()) };
}

export function forceStartEvent(typeKey, adminName) {
    const type = EVENT_TYPES[typeKey];
    if (!type) return false;
    const activeKey = getActiveEventTypeKey();
    if (activeKey) forceEndActiveEvent(adminName, true);
    type.start(`admin:${adminName}`);
    return true;
}

export function forceEndActiveEvent(adminName, silent) {
    const key = getActiveEventTypeKey();
    if (!key) return false;

    if (key === "mine") {
        forceEndMineRush();
    } else if (key === "sale") {
        const ev = loadSale();
        saveSale(null);
        if (ev) broadcastSaleEnd(ev.categoryKey);
    } else if (key === "lucky") {
        saveLuckyHour(null);
        broadcastLuckyHourEnd();
    } else if (key === "bounty") {
        const ev = loadBounty();
        saveBounty(null);
        if (ev) broadcastBountyExpire(ev.mobId);
    } else if (key === "cash") {
        saveDoubleCash(null);
        broadcastCashEnd();
    } else if (key === "parkour") {
        forceEndParkourRush();
    } else if (key === "boss") {
        despawnBoss();
        bossFight = null;
    }

    logTransaction("admin", adminName, `force-ended active event: ${EVENT_TYPES[key].label}`, 0);
    recordEvent(key, "force-ended", `admin:${adminName}`, "");
    if (!silent) {
        world.sendMessage(`§7[Events] ${EVENT_TYPES[key].label} was ended early by an admin.`);
    }
    return true;
}
