// invshop.js registers the shop item's use handler - keep it importing first
// and never let a later, less-critical feature's failure stop it from loading.
import "./shopData";
import "./money";
import "./achievements";
import "./leveling";
import "./invshop";
import "./killRewards";
import "./playerShops";
import "./mailbox";
import "./homes";
import "./tpa";
import "./gift";
import "./passiveIncome";
import "./admin";
import "./gacha";
import "./landClaims";
import "./mine";
import "./parkour";
import "./spawners";
import "./dailyQuests";
import "./pvpArena";
import "./moderation";
import "./sabotage";
import "./autoSell";
import "./dungeon";
import "./endlessDungeon";
import "./enchantShop";
import "./mythicalGear";
import "./mythicalRegistry";
import { world } from "@minecraft/server";

import { startMarketTicker } from "./market";
import { startWeeklyTicker } from "./weekly";
import { startPlaytimeTracker } from "./money";
import { startAchievementSweep } from "./achievements";
import { startClaimBouncer } from "./landClaims";
import { startMineSystem } from "./mine";
import { startParkourSystem } from "./parkour";
import { startSpawnerGuards } from "./spawners";
import { startRandomEvents } from "./randomEvents";
import { startPvpArenaSystem } from "./pvpArena";
import { startModerationSystem } from "./moderation";
import { startAutoSellSystem } from "./autoSell";
import { startDungeonSystem } from "./dungeon";
import { startMythicalGearHooks } from "./mythicalGear";
import { startMythicalRegistryHooks } from "./mythicalRegistry";

try {
    startMarketTicker();
} catch (e) {
    console.warn("[Shop] market ticker failed to start: " + e);
}

try {
    startWeeklyTicker();
} catch (e) {
    console.warn("[Shop] weekly ticker failed to start: " + e);
}

try {
    startPlaytimeTracker();
} catch (e) {
    console.warn("[Shop] playtime tracker failed to start: " + e);
}

try {
    startAchievementSweep();
} catch (e) {
    console.warn("[Shop] achievement sweep failed to start: " + e);
}

try {
    startClaimBouncer();
} catch (e) {
    console.warn("[Shop] claim bouncer failed to start: " + e);
}

try {
    startMineSystem();
} catch (e) {
    console.warn("[Shop] mine system failed to start: " + e);
}

try {
    startParkourSystem();
} catch (e) {
    console.warn("[Shop] parkour system failed to start: " + e);
}

try {
    startSpawnerGuards();
} catch (e) {
    console.warn("[Shop] spawner guards failed to start: " + e);
}

try {
    startRandomEvents();
} catch (e) {
    console.warn("[Shop] random events failed to start: " + e);
}

try {
    startPvpArenaSystem();
} catch (e) {
    console.warn("[Shop] pvp arena system failed to start: " + e);
}

try {
    startModerationSystem();
} catch (e) {
    console.warn("[Shop] moderation system failed to start: " + e);
}

try {
    startAutoSellSystem();
} catch (e) {
    console.warn("[Shop] auto-sell system failed to start: " + e);
}

try {
    startDungeonSystem();
} catch (e) {
    console.warn("[Shop] dungeon system failed to start: " + e);
}

try {
    startMythicalGearHooks();
} catch (e) {
    console.warn("[Shop] mythical gear hooks failed to start: " + e);
}

try {
    startMythicalRegistryHooks();
} catch (e) {
    console.warn("[Shop] mythical registry hooks failed to start: " + e);
}

// One-time cleanup: worlds that ran an older version of this pack had a
// "Most Wanted" sidebar backed by a zc_hud scoreboard objective. That
// feature is gone now, so remove any leftover objective instead of leaving
// a dead scoreboard sitting on the world.
try {
    const leftoverHud = world.scoreboard.getObjective("zc_hud");
    if (leftoverHud) world.scoreboard.removeObjective(leftoverHud);
} catch (e) {
    // non-fatal - nothing to clean up
}

