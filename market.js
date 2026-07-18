// Live market behavior layered on top of the base prices in shopData.js.
// Nothing here can be exploited for free money: fluctuation is bounded, and
// bulk modifiers apply the same percentage to both sides of a trade.

import { world, system } from "@minecraft/server";
import { shopCategories } from "./shopData";
import { dayNumber } from "./dailyReset";
import { getBuyDiscount, getSellMultiplier } from "./randomEvents";
import { getLevelSellBonus } from "./leveling";
import { getLicenseSellBonus } from "./merchantLicense";

const FLUCT_KEY = "zc_market_mult";
const FLUCT_MIN = 0.85;
const FLUCT_MAX = 1.15;
const FLUCT_STEP = 0.05;
const FLUCT_INTERVAL_TICKS = 6000; // ~5 minutes

function loadMultipliers() {
    try {
        const raw = world.getDynamicProperty(FLUCT_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function saveMultipliers(m) {
    try {
        world.setDynamicProperty(FLUCT_KEY, JSON.stringify(m));
    } catch (e) {
        console.warn("[Shop] failed to save market multipliers: " + e);
    }
}

export function getMultiplier(categoryKey) {
    const m = loadMultipliers();
    return typeof m[categoryKey] === "number" ? m[categoryKey] : 1;
}

// Trend since the last tick, per category: "up" | "down" | "flat". Purely
// cosmetic (the ▲/▼ shown next to prices in the shop menus) - doesn't affect
// pricing math at all, just makes the existing fluctuation system visible to
// players instead of running silently in the background.
const PREV_KEY = "zc_market_prev";

function loadPrevMultipliers() {
    try {
        const raw = world.getDynamicProperty(PREV_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function savePrevMultipliers(m) {
    try {
        world.setDynamicProperty(PREV_KEY, JSON.stringify(m));
    } catch (e) {
        console.warn("[Shop] failed to save previous market multipliers: " + e);
    }
}

export function getTrend(categoryKey) {
    const prev = loadPrevMultipliers();
    const cur = getMultiplier(categoryKey);
    const before = typeof prev[categoryKey] === "number" ? prev[categoryKey] : cur;
    if (cur > before) return "up";
    if (cur < before) return "down";
    return "flat";
}

// Small arrow + color to drop straight into a button label next to a price.
// Uses the standard "green = up, red = down" convention for price direction
// (not whether it's good/bad for buying vs selling - that flips depending on
// which menu you're in, so a fixed direction color is clearer than trying to
// be "smart" about it).
export function getTrendArrow(categoryKey) {
    const trend = getTrend(categoryKey);
    if (trend === "up") return "§a▲";
    if (trend === "down") return "§c▼";
    return "§7–";
}

function tickMarket() {
    const m = loadMultipliers();
    savePrevMultipliers(m); // snapshot before this tick's drift, for the trend arrows
    for (const key of Object.keys(shopCategories)) {
        const cur = typeof m[key] === "number" ? m[key] : 1;
        const drift = (Math.random() * 2 - 1) * FLUCT_STEP;
        let next = cur + drift;
        next = Math.max(FLUCT_MIN, Math.min(FLUCT_MAX, next));
        m[key] = Math.round(next * 100) / 100;
    }
    saveMultipliers(m);
}

export function startMarketTicker() {
    // Run once shortly after world start so prices aren't all stuck at 1.0 forever,
    // then keep drifting on the normal interval.
    system.runTimeout(() => tickMarket(), 200);
    system.runInterval(() => tickMarket(), FLUCT_INTERVAL_TICKS);
}

const BULK_THRESHOLD = 64;
const BULK_RATE = 0.05; // 5% discount on bulk buys, 5% tax on bulk sells

// Returns the total ZMC cost/earnings for buying or selling `amount` of `item`,
// after applying this category's live market multiplier, any active flash-sale
// discount, and any bulk modifier.
// Personal sell bonus from Merchant's Touch (free level perk) + Merchant's
// License (paid shop upgrade) - the two stack additively. Excluded from
// rare/high-value items, same as Double Cash Hour, for the same reason:
// otherwise a stockpiled rare-item dump could inject a lot of currency at
// once with nothing pulling it back out.
function getPersonalSellBonus(player) {
    if (!player) return 0;
    return getLevelSellBonus(player) + getLicenseSellBonus(player);
}

export function computeTotal(item, categoryKey, action, amount, player) {
    const base = action === "buy" ? item.buyCost : item.sellPrice;
    const mult = getMultiplier(categoryKey);
    // Flash-sale discounts are buy-side only and never apply to rare/high-value
    // items - see randomEvents.js for why.
    const saleDiscount = (action === "buy" && !isRareItem(item)) ? (getBuyDiscount(categoryKey)) : 0;
    // Double Cash Hour is sell-side only, and - same as Flash Sale - excludes
    // rare/high-value items. Otherwise a stockpiled rare-item dump timed to
    // the event window would inject a lot of currency in one shot with
    // nothing pulling it back out. Ordinary items still get the full boost.
    const cashMult = (action === "sell" && !isRareItem(item)) ? getSellMultiplier() : 1;
    const personalBonus = (action === "sell" && !isRareItem(item)) ? getPersonalSellBonus(player) : 0;
    let total = base * mult * (1 - saleDiscount) * cashMult * (1 + personalBonus) * amount;
    if (amount >= BULK_THRESHOLD) {
        total *= (1 - BULK_RATE); // cheaper to buy in bulk, taxed to sell in bulk
    }
    return Math.max(1, Math.round(total));
}

// Unit price shown in menus (before bulk modifier, since that only applies at checkout).
export function getDisplayUnitPrice(item, categoryKey, action, player) {
    const base = action === "buy" ? item.buyCost : item.sellPrice;
    const mult = getMultiplier(categoryKey);
    const saleDiscount = (action === "buy" && !isRareItem(item)) ? (getBuyDiscount(categoryKey)) : 0;
    const cashMult = (action === "sell" && !isRareItem(item)) ? getSellMultiplier() : 1;
    const personalBonus = (action === "sell" && !isRareItem(item)) ? getPersonalSellBonus(player) : 0;
    return Math.max(1, Math.round(base * mult * (1 - saleDiscount) * cashMult * (1 + personalBonus)));
}

/* ================= RARE ITEM DAILY LIMITS ================= */
// High value items are capped per player per day so a lucky/grindy session
// can't be used to instantly buy out the most expensive items in bulk.

const RARE_THRESHOLD = 4000;
const RARE_DAILY_LIMIT = 3;

export function isRareItem(item) {
    return item.buyCost >= RARE_THRESHOLD;
}

export function rareDailyLimit() {
    return RARE_DAILY_LIMIT;
}

export function getRarePurchasesToday(player, itemId) {
    try {
        const raw = player.getDynamicProperty(`zc_rare_${itemId}`);
        if (!raw) return 0;
        const [day, count] = String(raw).split(":");
        if (parseInt(day) !== dayNumber()) return 0;
        return parseInt(count) || 0;
    } catch (e) {
        return 0;
    }
}

export function addRarePurchase(player, itemId, amount) {
    try {
        const count = getRarePurchasesToday(player, itemId) + amount;
        player.setDynamicProperty(`zc_rare_${itemId}`, `${dayNumber()}:${count}`);
    } catch (e) {
        // non-fatal
    }
}

/* ================= TRADE CONFIRMATION THRESHOLD ================= */
export const CONFIRM_THRESHOLD = 1000; // ZMC - purchases at/above this ask for confirmation first
