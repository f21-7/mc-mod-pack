// Auto-Sell - lets a player opt in to automatically selling junk items
// (raw terrain filler, plain wood, and common low-value mob drops) straight
// out of their inventory every few seconds, without having to open the shop.
//
// Safety rules, by design:
//  - OFF by default for every player. Nothing sells unless they turn it on.
//  - The on/off state is a dynamic property, so it's remembered across
//    logout/relog and server restarts - turn it on once and forget about it.
//  - Only categories that are naturally-occurring "junk" are ever eligible:
//    building blocks, stone building parts, nature/wood, wood building parts,
//    and common mob drops/special items. Ores & gems (resources), food &
//    farming, and weapons/tools/armor (combat) are NEVER auto-sold, no
//    matter what - there's no toggle that can turn those on.
//  - Anything worth 40+ ZMC a unit is excluded too, same "valuable" line
//    Quick Sell uses, as a second safety net on top of the category list.
//  - Within that eligible pool, players can open "Choose What Sells" and
//    turn individual items off (e.g. keep cobblestone but auto-sell
//    everything else) - their choices persist the same way.
//  - Runs through the same daily junk-sell cap and cheat-flagging as every
//    other sell path, so it can't be used to bypass those protections.

import { world, system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { shopCategories, allShopItems, itemCategoryMap } from "./shopData";
import { countItem, removeItem } from "./inventoryUtils";
import { addMoney } from "./money";
import { computeTotal } from "./market";
import { checkJunkSellCap, recordJunkSale, recordSaleAndFlagIfSuspicious } from "./cheatWatch";
import { logTransaction } from "./transactionLog";
import { incrementQuestProgress } from "./dailyQuests";
import { getLevel } from "./leveling";

const AUTOSELL_ON_KEY = "zc_autosell_on";
const AUTOSELL_EXCLUDED_KEY = "zc_autosell_excluded";
const INTERVAL_TICKS = 200; // ~10 seconds - frequent enough to feel automatic, not so frequent it spams the action bar

// Auto-Sell is a high-level unlock, not something every new player gets for
// free. The full level curve past today's cap isn't built yet - this just
// reserves the requirement so it's ready the moment it is.
const AUTOSELL_REQUIRED_LEVEL = 100;
export function getAutoSellRequiredLevel() {
    return AUTOSELL_REQUIRED_LEVEL;
}

// The only categories Auto-Sell is ever allowed to touch. Deliberately
// excludes resources (ores/gems), food/food_extra, and combat (weapons,
// tools, armor) - those never appear here no matter what the player toggles.
const JUNK_CATEGORIES = ["building", "stone_build", "nature", "wood_build", "special", "mob_drops"];
const AUTOSELL_VALUE_CAP = 40;

function isEligibleForAutoSell(item) {
    if (item.sellPrice <= 0 || item.sellPrice >= AUTOSELL_VALUE_CAP) return false;
    const cat = itemCategoryMap.get(item.id);
    return JUNK_CATEGORIES.includes(cat);
}

// All items that could ever be auto-sold, before any player's personal
// exclusions are applied.
export function getAutoSellEligibleItems() {
    return allShopItems.filter(isEligibleForAutoSell);
}

export function isAutoSellOn(player) {
    return !!player.getDynamicProperty(AUTOSELL_ON_KEY);
}

export function setAutoSellOn(player, on) {
    try {
        player.setDynamicProperty(AUTOSELL_ON_KEY, !!on);
    } catch (e) {
        console.warn("[Shop] failed to save auto-sell toggle for " + player.name + ": " + e);
    }
}

function loadExcluded(player) {
    try {
        const raw = player.getDynamicProperty(AUTOSELL_EXCLUDED_KEY);
        return raw ? new Set(JSON.parse(raw)) : new Set();
    } catch (e) {
        return new Set();
    }
}

function saveExcluded(player, excludedSet) {
    try {
        player.setDynamicProperty(AUTOSELL_EXCLUDED_KEY, JSON.stringify([...excludedSet]));
    } catch (e) {
        console.warn("[Shop] failed to save auto-sell exclusions for " + player.name + ": " + e);
    }
}

function setCategoryExcluded(player, items, excludedValue) {
    const excluded = loadExcluded(player);
    for (const item of items) {
        if (excludedValue) excluded.add(item.id);
        else excluded.delete(item.id);
    }
    saveExcluded(player, excluded);
}

/* ================= BACKGROUND TICKER ================= */

function runAutoSellForPlayer(player) {
    if (!isAutoSellOn(player)) return;
    if (getLevel(player) < AUTOSELL_REQUIRED_LEVEL) return; // belt-and-suspenders: menu already blocks turning it on early

    const excluded = loadExcluded(player);
    const eligible = getAutoSellEligibleItems().filter(i => !excluded.has(i.id));
    if (eligible.length === 0) return;

    let totalEarned = 0;
    let typesSold = 0;

    for (const item of eligible) {
        const owned = countItem(player, item.id);
        if (owned <= 0) continue;

        const allowed = checkJunkSellCap(player, item, owned);
        if (allowed <= 0) continue;

        const categoryKey = itemCategoryMap.get(item.id);
        const earnings = computeTotal(item, categoryKey, "sell", allowed, player);
        if (earnings <= 0) continue;

        removeItem(player, item.id, allowed);
        addMoney(player, earnings);
        incrementQuestProgress(player, "sell", allowed);
        incrementQuestProgress(player, "earn", earnings);
        recordJunkSale(player, item, allowed);
        logTransaction("sell", player.name, `auto-sold ${allowed}x ${item.name}`, earnings);

        totalEarned += earnings;
        typesSold++;
    }

    if (totalEarned > 0) {
        recordSaleAndFlagIfSuspicious(player, "Auto-Sell", totalEarned);
        try {
            player.onScreenDisplay.setActionBar(`§aAuto-Sell: §f+${totalEarned} ZMC §7(${typesSold} item type${typesSold === 1 ? "" : "s"})`);
        } catch (e) {
            // action bar is a nicety, never worth breaking anything over
        }
    }
}

export function startAutoSellSystem() {
    system.runInterval(() => {
        for (const player of world.getAllPlayers()) {
            try {
                runAutoSellForPlayer(player);
            } catch (e) {
                console.warn("[Shop] auto-sell failed for " + player.name + ": " + e);
            }
        }
    }, INTERVAL_TICKS);
}

/* ================= SETTINGS MENU ================= */

export function showAutoSellMenu(player, onBack) {
    const level = getLevel(player);
    if (level < AUTOSELL_REQUIRED_LEVEL) {
        new ActionFormData()
            .title("§l§2Auto-Sell")
            .body(`§c🔒 Requires Level ${AUTOSELL_REQUIRED_LEVEL}§r\n§7You're currently level ${level}. Keep earning XP to unlock automatic junk selling.`)
            .button("§lBack")
            .show(player).then(r => {
                if (onBack) onBack(player);
            }).catch(e => console.warn("[Shop] auto-sell locked menu error: " + e));
        return;
    }

    const on = isAutoSellOn(player);
    const form = new ActionFormData()
        .title("§l§2Auto-Sell")
        .body(
            "§7Automatically sells junk - rocks, wood, and common mob drops - out of your inventory every few seconds. §7Ores, gems, food, and weapons/tools/armor are §lnever§r§7 touched.\n\n" +
            `§eStatus: ${on ? "§a§lON" : "§c§lOFF"}`
        )
        .button(on ? "§c§lTurn Off" : "§a§lTurn On", on ? "textures/ui/cancel" : "textures/ui/confirm")
        .button("§l§9Choose What Sells", "textures/ui/magnifyingGlass")
        .button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) {
            setAutoSellOn(player, !on);
            player.sendMessage(!on ? "§aAuto-Sell turned on - eligible junk will sell automatically from now on." : "§cAuto-Sell turned off.");
            return showAutoSellMenu(player, onBack);
        }
        if (r.selection === 1) return showAutoSellCategoryMenu(player, onBack);
        if (r.selection === 2) return onBack ? onBack(player) : undefined;
    }).catch(e => console.warn("[Shop] auto-sell menu error: " + e));
}

function showAutoSellCategoryMenu(player, onBack) {
    const excluded = loadExcluded(player);
    const form = new ActionFormData()
        .title("§l§9Auto-Sell - Choose What Sells")
        .body("§7Pick a category to turn specific items on or off. Anything left on will be auto-sold once Auto-Sell is on.");

    JUNK_CATEGORIES.forEach(key => {
        const items = shopCategories[key].items.filter(isEligibleForAutoSell);
        const enabledCount = items.filter(i => !excluded.has(i.id)).length;
        form.button(`${shopCategories[key].name}\n§7${enabledCount}/${items.length} enabled`);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === JUNK_CATEGORIES.length) return showAutoSellMenu(player, onBack);
        showAutoSellItemsMenu(player, JUNK_CATEGORIES[r.selection], onBack);
    }).catch(e => console.warn("[Shop] auto-sell category menu error: " + e));
}

function showAutoSellItemsMenu(player, categoryKey, onBack) {
    const items = shopCategories[categoryKey].items.filter(isEligibleForAutoSell);
    const excluded = loadExcluded(player);

    const form = new ActionFormData()
        .title(`§l${shopCategories[categoryKey].name}`)
        .body("§7Tap an item to turn it on or off for Auto-Sell.");

    form.button("§a§lEnable All Here");
    form.button("§c§lDisable All Here");
    items.forEach(item => {
        const isExcluded = excluded.has(item.id);
        form.button(`${isExcluded ? "§c✗" : "§a✓"} ${item.name}`, item.icon);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) {
            setCategoryExcluded(player, items, false);
            return showAutoSellItemsMenu(player, categoryKey, onBack);
        }
        if (r.selection === 1) {
            setCategoryExcluded(player, items, true);
            return showAutoSellItemsMenu(player, categoryKey, onBack);
        }
        if (r.selection === items.length + 2) return showAutoSellCategoryMenu(player, onBack);

        const item = items[r.selection - 2];
        const currentlyExcluded = excluded.has(item.id);
        setCategoryExcluded(player, [item], !currentlyExcluded);
        showAutoSellItemsMenu(player, categoryKey, onBack);
    }).catch(e => console.warn("[Shop] auto-sell items menu error: " + e));
}
