// Lightweight anti-exploit safety net for the shop economy. Three independent
// protections, neither of which can be used to falsely punish a player -
// they only ever slow down or flag, never ban/delete anything automatically:
//
//  1. Rare-item daily SELL cap - mirrors the existing buy-side cap in
//     market.js. Without this, a single duped/farmed elytra, totem, nether
//     star, etc. could be cashed out for a huge one-time ZMC payday with no
//     friction at all. Selling is still allowed, just capped per day.
//
//  2. Sell-rate flagging - if a player's total ZMC earned from selling
//     within a short rolling window blows past what's realistically
//     achievable through normal solo play, it's logged to the Transaction
//     Log and online admins get a chat ping so they can go look. This never
//     blocks the sale itself - it's a visibility tool, not an accusation.
//
//  3. Gift-laundering flagging - the sell-rate watch alone can't catch a
//     player who dupes/farms illegitimately then funnels the proceeds to a
//     second (alt) account via repeated Gift Money transfers instead of
//     selling it all on one account. If a large total ends up gifted to the
//     *same* recipient in a short window, that's logged and flagged the same
//     way - it never blocks the gift, since plenty of legitimate reasons
//     exist to send a friend a lot of ZMC.

import { world } from "@minecraft/server";
import { isRareItem } from "./market";
import { logTransaction } from "./transactionLog";
import { ADMIN_TAG } from "./admin";
import { dayNumber } from "./dailyReset";
import { itemCategoryMap } from "./shopData";

/* ================= RARE ITEM DAILY SELL CAP ================= */

// Slightly more generous than the buy-side cap (3/day) since rare items can
// be legitimately found/farmed over a play session, not just bought outright.
const RARE_SELL_DAILY_LIMIT = 5;

export function getRareSalesToday(player, itemId) {
    try {
        const raw = player.getDynamicProperty(`zc_raresell_${itemId}`);
        if (!raw) return 0;
        const [day, count] = String(raw).split(":");
        if (parseInt(day) !== dayNumber()) return 0;
        return parseInt(count) || 0;
    } catch (e) {
        return 0;
    }
}

function addRareSale(player, itemId, amount) {
    try {
        const count = getRareSalesToday(player, itemId) + amount;
        player.setDynamicProperty(`zc_raresell_${itemId}`, `${dayNumber()}:${count}`);
    } catch (e) {
        // non-fatal, worst case the cap just doesn't stick this one time
    }
}

// Call BEFORE a sale goes through. Returns how much of `amount` is actually
// allowed to sell right now - may be less than requested, or 0 if the daily
// cap for this specific rare item is already used up.
export function checkRareSellCap(player, item, amount) {
    if (!isRareItem(item)) return amount;
    const remaining = RARE_SELL_DAILY_LIMIT - getRareSalesToday(player, item.id);
    if (remaining <= 0) return 0;
    return Math.min(amount, remaining);
}

export function rareSellDailyLimit() {
    return RARE_SELL_DAILY_LIMIT;
}

// Call AFTER a sale of a rare item completes, to count it against the cap.
export function recordRareSale(player, item, amount) {
    if (!isRareItem(item)) return;
    addRareSale(player, item.id, amount);
}

/* ================= BLOCK DAILY SELL CAP ================= */
// Plain, naturally-obtainable blocks - stone, dirt, wood, flowers, basic
// utility/decoration blocks, etc. - are infinitely available with zero
// luck or skill (just strip-mine or chop anywhere), unlike ore/gems/mob
// drops. Without a cap here, mining/chopping junk and Quick Selling it
// wildly outearns every "intended" income system in the addon (ore
// hunting, kill streaks, quests, dungeon).
//
// Ores/gems (diamond, gold, iron, emerald, etc. - the "resources" shop
// category) are deliberately NOT part of this cap. Those already require
// real luck/skill to find and are the income system this cap protects,
// not competes with.
//
// Two-tier by design, to close the "just switch items" loophole: the
// FIRST block-category item a player sells each day can earn up to
// BLOCK_CAP_PRIMARY_LIMIT ZMC. Every OTHER distinct block-category item
// sold that same day - i.e. someone who hits their first item's cap and
// then switches to a second, third, etc. block type to keep farming - is
// capped much lower, at BLOCK_CAP_SECONDARY_LIMIT ZMC each. This still
// lets someone sell a genuine mixed haul (a bit of stone, a bit of wood,
// some flowers) without being punished, but stops "cycle through 20 block
// types for 20x the daily cap."
const BLOCK_CAP_PRIMARY_LIMIT = 30_000;   // first block-category item sold today
const BLOCK_CAP_SECONDARY_LIMIT = 5_000;  // every other block-category item sold today

// Shop categories (see shopData.js's shopCategories/itemCategoryMap) that
// count as "regular blocks" for this cap - building materials, wood,
// plants/flowers, dyed/colored blocks, and basic utility/decoration
// blocks. Ores & Resources, Special & Rare (has its own cap above), Food
// & Farming, Weapons/Tools/Armor, Redstone & Mechanisms, Potions, Mob
// Drops, and Music Discs are all intentionally excluded.
const BLOCK_CAP_CATEGORIES = new Set([
    "building", "nature", "colored", "wood_build", "stone_build",
    "nature_extra", "utility", "aquatic_nether",
]);

export function isJunkItem(item) {
    return BLOCK_CAP_CATEGORIES.has(itemCategoryMap.get(item.id));
}

function loadBlockCapState(player) {
    try {
        const raw = player.getDynamicProperty("zc_blockcap");
        const state = raw ? JSON.parse(raw) : null;
        if (state && state.day === dayNumber()) return state;
    } catch (e) {
        // fall through to a fresh state
    }
    return { day: dayNumber(), firstItem: null, items: {} };
}

function saveBlockCapState(player, state) {
    try {
        player.setDynamicProperty("zc_blockcap", JSON.stringify(state));
    } catch (e) {
        // non-fatal, worst case the cap just doesn't stick this one time
    }
}

// The first block-category item sold today (or any item, before one's
// been locked in yet) gets the generous primary limit. Everything else
// gets the much smaller secondary limit.
function blockCapLimitFor(state, itemId) {
    if (state.firstItem === null || state.firstItem === itemId) return BLOCK_CAP_PRIMARY_LIMIT;
    return BLOCK_CAP_SECONDARY_LIMIT;
}

// Call BEFORE a sale goes through, same contract as checkRareSellCap -
// returns how many of `amount` are actually allowed to sell right now,
// which may be less than requested (or 0) once this item's daily ZMC cap
// is used up.
export function checkJunkSellCap(player, item, amount) {
    if (!isJunkItem(item)) return amount;
    const state = loadBlockCapState(player);
    const limit = blockCapLimitFor(state, item.id);
    const earned = state.items[item.id] || 0;
    const remaining = limit - earned;
    if (remaining <= 0) return 0;
    const maxUnits = Math.floor(remaining / Math.max(1, item.sellPrice));
    return Math.min(amount, maxUnits);
}

export function junkSellDailyLimit() {
    return { primary: BLOCK_CAP_PRIMARY_LIMIT, secondary: BLOCK_CAP_SECONDARY_LIMIT };
}

// Call AFTER a sale of a block-category item completes, to count it
// against the cap. Locks in "firstItem" the first time this is called
// each day, if it hasn't been set yet.
export function recordJunkSale(player, item, amount) {
    if (!isJunkItem(item)) return;
    const state = loadBlockCapState(player);
    if (state.firstItem === null) state.firstItem = item.id;
    state.items[item.id] = (state.items[item.id] || 0) + amount * item.sellPrice;
    saveBlockCapState(player, state);
}

/* ================= SELL-RATE ANOMALY WATCH ================= */

const SELL_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const SELL_FLAG_THRESHOLD = 6000; // ZMC earned from selling within the window
const FLAG_COOLDOWN_MS = 10 * 60 * 1000; // don't spam-flag the same player repeatedly

function loadSellHistory(player) {
    try {
        const raw = player.getDynamicProperty("zc_sellwatch");
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveSellHistory(player, history) {
    try {
        player.setDynamicProperty("zc_sellwatch", JSON.stringify(history));
    } catch (e) {
        // non-fatal
    }
}

function alertOnlineAdmins(message) {
    for (const p of world.getAllPlayers()) {
        try {
            // Hardcoded admins get ADMIN_TAG auto-granted on spawn (admin.js),
            // so checking the tag alone covers both admin types.
            if (p.hasTag(ADMIN_TAG)) p.sendMessage(message);
        } catch (e) {}
    }
}

// Call this AFTER a sale completes. Never blocks or reverses the sale - if
// this fires it just means "an admin should take a look", nothing more.
export function recordSaleAndFlagIfSuspicious(player, itemName, earnings) {
    const now = Date.now();
    let history = loadSellHistory(player).filter(e => now - e.t < SELL_WINDOW_MS);
    history.push({ t: now, a: earnings });
    if (history.length > 200) history = history.slice(-200); // hard cap regardless of window
    saveSellHistory(player, history);

    const windowTotal = history.reduce((sum, e) => sum + e.a, 0);
    if (windowTotal < SELL_FLAG_THRESHOLD) return;

    let lastFlag = 0;
    try {
        const raw = player.getDynamicProperty("zc_lastflag");
        lastFlag = typeof raw === "number" ? raw : 0;
    } catch (e) {}
    if (now - lastFlag < FLAG_COOLDOWN_MS) return;

    try { player.setDynamicProperty("zc_lastflag", now); } catch (e) {}

    const msg = `${player.name} earned ${windowTotal} ZMC selling in the last ~5 min (latest: ${itemName})`;
    logTransaction("flag", player.name, msg, windowTotal);
    alertOnlineAdmins(`§c[Cheat Watch] §f${msg} §7- check Transaction Log.`);
}

/* ================= GIFT LAUNDERING WATCH ================= */

// Wider window and higher threshold than the sell watch - gifting a friend a
// large amount is normal, everyday behavior. What's not normal is a large
// total landing on the *same* recipient repeatedly in a short span, which is
// the pattern an alt-account cashout would produce.
const GIFT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const GIFT_FLAG_THRESHOLD = 8000; // ZMC gifted to the same recipient within the window
const GIFT_FLAG_COOLDOWN_MS = 10 * 60 * 1000;

function loadGiftHistory(player) {
    try {
        const raw = player.getDynamicProperty("zc_giftwatch");
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveGiftHistory(player, history) {
    try {
        player.setDynamicProperty("zc_giftwatch", JSON.stringify(history));
    } catch (e) {
        // non-fatal
    }
}

// Call this AFTER a money gift is sent (escrowed), whether the recipient is
// online or offline via mailbox. Never blocks or delays the gift.
export function recordGiftAndFlagIfSuspicious(sender, recipientName, amount) {
    const now = Date.now();
    let history = loadGiftHistory(sender).filter(e => now - e.t < GIFT_WINDOW_MS);
    history.push({ t: now, to: recipientName, a: amount });
    if (history.length > 200) history = history.slice(-200); // hard cap regardless of window
    saveGiftHistory(sender, history);

    const toSameRecipient = history
        .filter(e => e.to.toLowerCase() === recipientName.toLowerCase())
        .reduce((sum, e) => sum + e.a, 0);
    if (toSameRecipient < GIFT_FLAG_THRESHOLD) return;

    let lastFlag = 0;
    try {
        const raw = sender.getDynamicProperty("zc_giftlastflag");
        lastFlag = typeof raw === "number" ? raw : 0;
    } catch (e) {}
    if (now - lastFlag < GIFT_FLAG_COOLDOWN_MS) return;

    try { sender.setDynamicProperty("zc_giftlastflag", now); } catch (e) {}

    const msg = `${sender.name} gifted ${toSameRecipient} ZMC to the same player (${recipientName}) in the last ~10 min`;
    logTransaction("flag", sender.name, msg, toSameRecipient);
    alertOnlineAdmins(`§c[Cheat Watch] §f${msg} §7- check Transaction Log.`);
}
