import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { shopCategories, allShopItems, itemCategoryMap, itemMap } from "./shopData";
import { giveItem, countItem, removeItem, canCreateItem, getEquippable, EQUIPMENT_SLOTS_TO_CHECK } from "./inventoryUtils";
import { getMoney, addMoney, removeMoney, hasMoney, getLeaderboard, getWeeklyLeaderboard, getKillStreakLeaderboard, getPlaytimeLeaderboard, getDeathsLeaderboard } from "./money";
import { computeTotal, getDisplayUnitPrice, getTrendArrow, isRareItem, rareDailyLimit, getRarePurchasesToday, addRarePurchase, CONFIRM_THRESHOLD } from "./market";
import { isOnSale, isDoubleCashActive, isBossActive, getBossRaidStatus, joinBossFight, leaveBossRaid, isPlayerInBossRaid } from "./randomEvents";
import { formatResetCountdown } from "./dailyReset";
import { showCombatRewards } from "./killRewards";
import { checkRareSellCap, recordRareSale, recordSaleAndFlagIfSuspicious, checkJunkSellCap, recordJunkSale } from "./cheatWatch";
import { showPlayerMarket } from "./playerShops";
import { showTpaMenu } from "./tpa";
import { showAdminMenu, isAdmin, showTeleportMenu } from "./admin";
import { logTransaction } from "./transactionLog";
import { showGiftMenu } from "./gift";
import { showProfile } from "./profile";
import { showAchievementsMenu } from "./achievements";
import { showCrateMenu } from "./gacha";
import { showLevelMenu, getLevel, getLevelLeaderboard } from "./leveling";
import { showClaimsMenu } from "./landClaims";
import { pickPlayer } from "./playerPicker";
import { showParkourMenu } from "./parkour";
import { showPvpArenaMenu } from "./pvpArena";
import { showDungeonMenu } from "./dungeon";
import { showSpawnerMenu } from "./spawners";
import { giveItemOrMail, showMailboxUI, getMailboxBadgeCount } from "./mailbox";
import { showDailyQuestsMenu, getUnclaimedQuestCount, incrementQuestProgress } from "./dailyQuests";
import { showSabotageMenu, getSabotageTokens } from "./sabotage";
import { showMineMenu } from "./mine";
import { showAutoSellMenu, getAutoSellRequiredLevel } from "./autoSell";
import { showMerchantLicenseMenu } from "./merchantLicense";
import { showEnchantShopMenu } from "./enchantShop";
import { showMythicalCodex } from "./mythicalRegistry";

/* ================= INVENTORY HELPERS ================= */
// giveItem/countItem/removeItem/canCreateItem now live in ./inventoryUtils,
// shared with playerShops.js, gift.js, and gacha.js.

function playSound(player, sound) {
    try {
        player.playSound(sound);
    } catch (e) {
        // sound feedback is a nicety, never worth breaking a transaction over
    }
}

/* ================= MAIN MENU ================= */

function showMainMenu(player) {
    const admin = isAdmin(player);
    const mailCount = getMailboxBadgeCount(player);
    const questCount = getUnclaimedQuestCount(player);
    const bossLive = isBossActive();
    const inRaid = bossLive && isPlayerInBossRaid(player);
    const sabotageTokens = getSabotageTokens(player);

    const socialLabel = mailCount > 0 ? `§l§dSocial §c(${mailCount})` : "§l§dSocial";

    const activitiesBadge = questCount + sabotageTokens;
    let activitiesLabel = "§l§3Activities";
    if (inRaid) activitiesLabel += " §c(in raid!)";
    else if (bossLive) activitiesLabel += " §c(BOSS LIVE)";
    else if (activitiesBadge > 0) activitiesLabel += ` §c(${activitiesBadge})`;

    const form = new ActionFormData()
        .title("§l§6F21's Shop")
        .body(`§7§m                                  §r\n§eBalance: §f§l${getMoney(player)} ZMC§r  §7|  §bLevel ${getLevel(player)}§r\n§7§m                                  §r`)
        .button("§l§aShop", "textures/items/emerald.png")
        .button(socialLabel, "textures/items/paper.png")
        .button(activitiesLabel, "textures/items/feather.png")
        .button("§l§9Progress", "textures/blocks/beacon.png");

    if (admin) {
        form.button("§l§4Admin Tools", "textures/ui/icon_setting");
        // Teleport used to be buried inside Admin Tools; it's common enough
        // (moving to help someone, pulling a player for moderation) that it
        // gets its own one-tap button right on the main hub instead.
        form.button("§l§bQuick Teleport", "textures/items/ender_pearl.png");
    }

    form.show(player)
        .then(r => {
            if (r.canceled) return;
            if (r.selection === 0) return showShopMenu(player);
            if (r.selection === 1) return showSocialMenu(player);
            if (r.selection === 2) return showActivitiesMenu(player);
            if (r.selection === 3) return showProgressMenu(player);
            if (r.selection === 4 && admin) return showAdminMenu(player, showMainMenu);
            if (r.selection === 5 && admin) return showTeleportMenu(player, showMainMenu);
        })
        .catch(e => console.warn("[Shop] main menu error: " + e));
}

/* ================= CATEGORY MENUS ================= */
// Everything used to live as one flat 17-button main menu. It's now split
// into four themed submenus (Shop / Social / Activities / Progress) so the
// main menu stays short and each screen has one clear purpose. Badges that
// used to sit on individual main-menu buttons now bubble up onto the
// category button itself, so nothing important gets buried.

function showShopMenu(player) {
    const autoSellLabel = getLevel(player) < getAutoSellRequiredLevel()
        ? `§l§2Auto-Sell §7🔒 Lv.${getAutoSellRequiredLevel()}`
        : "§l§2Auto-Sell";

    const form = new ActionFormData()
        .title("§l§6Shop")
        .body(`§eBalance: §f§l${getMoney(player)} ZMC§r`)
        .button("§l§aBuy Items", "textures/items/emerald.png")
        .button("§l§6Sell Items", "textures/items/gold_ingot.png")
        .button("§l§dPlayer Market", "textures/items/diamond.png")
        .button(autoSellLabel, "textures/items/hopper.png")
        .button("§l§6Merchant's License", "textures/items/paper.png")
        .button("§l§5Enchant Shop", "textures/items/book_enchanted.png")
        .button("§l§6Mystery Crates", "textures/items/trial_key.png")
        .button("§d§l✦ Mythical Items", "textures/items/nether_star.png")
        .button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) return showCategoryMenu(player, "buy");
        if (r.selection === 1) return showSellInventoryUI(player);
        if (r.selection === 2) return showPlayerMarket(player);
        if (r.selection === 3) return showAutoSellMenu(player, showShopMenu);
        if (r.selection === 4) return showMerchantLicenseMenu(player, showShopMenu);
        if (r.selection === 5) return showEnchantShopMenu(player, showShopMenu);
        if (r.selection === 6) return showCrateMenu(player, showShopMenu);
        if (r.selection === 7) return showMythicalCodex(player, showShopMenu);
        if (r.selection === 8) return showMainMenu(player);
    }).catch(e => console.warn("[Shop] shop menu error: " + e));
}

function showSocialMenu(player) {
    const mailCount = getMailboxBadgeCount(player);
    const mailLabel = mailCount > 0 ? `§l§eMailbox §c(${mailCount})` : "§l§eMailbox";

    const form = new ActionFormData()
        .title("§l§dSocial")
        .button("§l§3Teleport", "textures/items/ender_pearl.png")
        .button(mailLabel, "textures/items/paper.png")
        .button("§l§dGift", "textures/items/paper.png")
        .button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) return showTpaMenu(player, showSocialMenu);
        if (r.selection === 1) return showMailboxUI(player, showSocialMenu);
        if (r.selection === 2) return showGiftMenu(player, showSocialMenu);
        if (r.selection === 3) return showMainMenu(player);
    }).catch(e => console.warn("[Shop] social menu error: " + e));
}

function showActivitiesMenu(player) {
    const questCount = getUnclaimedQuestCount(player);
    const questLabel = questCount > 0 ? `§l§bDaily Quests §c(${questCount})` : "§l§bDaily Quests";
    const bossLive = isBossActive();
    const inRaid = bossLive && isPlayerInBossRaid(player);
    const bossLabel = inRaid
        ? "§l§4☠ World Boss Raid §c(you're in!)"
        : bossLive
            ? "§l§4☠ World Boss Raid §c(LIVE)"
            : "§l§4☠ World Boss Raid";
    const sabotageTokens = getSabotageTokens(player);
    const sabotageLabel = sabotageTokens > 0 ? `§l§5Sabotage §c(${sabotageTokens})` : "§l§5Sabotage";

    const form = new ActionFormData()
        .title("§l§3Activities")
        .button("§l§2Mine", "textures/items/iron_pickaxe")
        .button(questLabel, "textures/items/totem.png")
        .button("§l§3Parkour", "textures/items/feather.png")
        .button("§l§4PvP Wager Arena", "textures/items/diamond_sword")
        .button(bossLabel, "textures/items/netherite_sword")
        .button("§l§4Dungeon", "textures/items/diamond_axe")
        .button(sabotageLabel, "textures/items/ender_eye.png")
        .button("§l§2Land Claims", "textures/items/compass_item.png")
        .button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) return showMineMenu(player, showActivitiesMenu);
        if (r.selection === 1) return showDailyQuestsMenu(player, showActivitiesMenu);
        if (r.selection === 2) return showParkourMenu(player, showActivitiesMenu);
        if (r.selection === 3) return showPvpArenaMenu(player, showActivitiesMenu);
        if (r.selection === 4) return handleBossRaidMenuChoice(player);
        if (r.selection === 5) return showDungeonMenu(player, showActivitiesMenu);
        if (r.selection === 6) return showSabotageMenu(player, showActivitiesMenu);
        if (r.selection === 7) return showClaimsMenu(player, showActivitiesMenu);
        if (r.selection === 8) return showMainMenu(player);
    }).catch(e => console.warn("[Shop] activities menu error: " + e));
}

function showProgressMenu(player) {
    const form = new ActionFormData()
        .title("§l§9Progress")
        .body(`§bLevel ${getLevel(player)}§r`)
        .button("§l§bLeaderboard", "textures/blocks/gold_block.png")
        .button("§l§6Achievements", "textures/items/totem.png")
        .button("§l§9Level & Perks", "textures/blocks/beacon.png")
        .button("§l§4Combat Rewards", "textures/items/diamond_sword")
        .button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) return showLeaderboard(player);
        if (r.selection === 1) return showAchievementsMenu(player, showProgressMenu);
        if (r.selection === 2) return showLevelMenu(player, showProgressMenu);
        if (r.selection === 3) return showCombatRewards(player, showProgressMenu);
        if (r.selection === 4) return showMainMenu(player);
    }).catch(e => console.warn("[Shop] progress menu error: " + e));
}

// Standing entry point for the World Boss Raid - this is the "another way
// in" for anyone who dismissed the initial join popup, or who wants to
// rejoin/leave mid-fight.
function handleBossRaidMenuChoice(player) {
    if (!isBossActive()) {
        player.sendMessage("§7There's no World Boss raid live right now - keep an eye out, it's a random event.");
        return showActivitiesMenu(player);
    }
    if (isPlayerInBossRaid(player)) {
        const status = getBossRaidStatus();
        const form = new ActionFormData()
            .title("§4§lWorld Boss Raid")
            .body(status ? `§fYou're already in the Raid Arena. Pot is §a${status.reward} ZMC§f split by damage contribution.` : "§fYou're already in the Raid Arena.")
            .button("§7Leave the Raid Arena")
            .button("§lBack");
        form.show(player).then(r => {
            if (r.canceled || r.selection === 1) return showActivitiesMenu(player);
            leaveBossRaid(player);
            showActivitiesMenu(player);
        }).catch(e => console.warn("[Shop] boss raid menu error: " + e));
        return;
    }
    joinBossFight(player);
}

/* ================= BUY / SELL ================= */

// Per-category icons using real vanilla item/block textures (guaranteed to
// exist on every client/server - no bundled custom files required).
const CATEGORY_ICONS = {
    building: "textures/blocks/brick.png",
    nature: "textures/blocks/sapling_oak.png",
    resources: "textures/items/diamond.png",
    food: "textures/items/apple.png",
    combat: "textures/items/diamond_sword.png",
    special: "textures/items/nether_star.png",
    colored: "textures/items/dye_powder_red.png",
    wood_build: "textures/blocks/planks_oak.png",
    stone_build: "textures/blocks/stone.png",
    food_extra: "textures/items/cake.png",
    nature_extra: "textures/blocks/sapling_birch.png",
    redstone: "textures/items/redstone_dust.png",
    utility: "textures/items/hopper.png",
    potions: "textures/items/potion_bottle_drinkable.png",
    mob_drops: "textures/items/bone.png",
    music: "textures/items/record_cat.png",
    aquatic_nether: "textures/items/netherbrick.png",
    spawners: "textures/items/egg_zombie.png"
};

function showCategoryMenu(player, action) {
    const actionColor = action === "buy" ? "§a" : "§6";
    const form = new ActionFormData()
        .title(`§l${action === "buy" ? "§aBuy" : "§6Sell"} Menu`)
        .body(`${actionColor}Balance: §f§l${getMoney(player)} ZMC§r\n§7Pick a category below §8(§a▲§8 prices up, §c▼§8 down, §7–§8 flat)`);

    form.button("§lSearch Items", "textures/ui/magnifyingGlass");

    const keys = Object.keys(shopCategories);
    keys.forEach(k => {
        const saleTag = action === "buy" && isOnSale(k) ? " §6§l[SALE]" : "";
        const cashTag = action === "sell" && isDoubleCashActive() ? " §a§l[2X]" : "";
        form.button(`${shopCategories[k].name}${saleTag}${cashTag}\n${getTrendArrow(k)}`, CATEGORY_ICONS[k] || "textures/items/diamond");
    });

    // Mob Spawners is a capped, bundle-style purchase (spawner block + spawn
    // egg, max 3 owned) rather than a normal stackable buy/sell item, so it
    // keeps its own dedicated menu - but it now lives inside Buy Items
    // instead of being a separate top-level main-menu button.
    if (action === "buy") form.button(`§l§4Mob Spawners`, CATEGORY_ICONS.spawners);

    form.button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;

        if (r.selection === 0) return showSearchUI(player, action);

        const spawnerButtonIndex = action === "buy" ? keys.length + 1 : -1;
        if (r.selection === spawnerButtonIndex) return showSpawnerMenu(player, () => showCategoryMenu(player, action));

        const backIndex = action === "buy" ? keys.length + 2 : keys.length + 1;
        if (r.selection === backIndex) return showShopMenu(player);

        const key = keys[r.selection - 1];
        const categoryItems = action === "sell"
            ? shopCategories[key].items.filter(i => i.sellPrice > 0)
            : shopCategories[key].items;
        if (action === "sell" && categoryItems.length === 0) {
            player.sendMessage("§cNothing in this category can be sold.");
            return showCategoryMenu(player, action);
        }
        showItemsUI(player, action, categoryItems, shopCategories[key].name);
    }).catch(e => console.warn("[Shop] category menu error: " + e));
}

function showItemsUI(player, action, items, title) {
    const actionColor = action === "buy" ? "§a" : "§6";
    const form = new ActionFormData()
        .title(`§l${title}`)
        .body(`§7Select an item to ${action}:`);

    form.button("§lSearch Again", "textures/ui/magnifyingGlass");

    items.forEach(i => {
        const categoryKey = itemCategoryMap.get(i.id);
        const price = getDisplayUnitPrice(i, categoryKey, action, player);
        const trend = getTrendArrow(categoryKey);
        const ownedSuffix = action === "sell" ? ` §7(have ${countItem(player, i.id)})` : "";
        const rareCount = isRareItem(i) ? getRarePurchasesToday(player, i.id) : 0;
        const rareSuffix = action === "buy" && isRareItem(i)
            ? (rareCount >= rareDailyLimit()
                ? ` §c[maxed - resets in ${formatResetCountdown()}]`
                : ` §c[${rareCount}/${rareDailyLimit()} today]`)
            : "";
        const saleSuffix = action === "buy" && !isRareItem(i) && isOnSale(categoryKey) ? " §6§l[SALE]" : "";
        const cashSuffix = action === "sell" && !isRareItem(i) && isDoubleCashActive() ? " §a§l[2X]" : "";
        form.button(`${i.name}\n${actionColor}${price} ZMC ${trend}${ownedSuffix}${rareSuffix}${saleSuffix}${cashSuffix}`, i.icon);
    });

    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;

        if (r.selection === 0) return showSearchUI(player, action);
        if (r.selection === items.length + 1) return showCategoryMenu(player, action);

        showAmountUI(player, action, items[r.selection - 1]);
    }).catch(e => console.warn("[Shop] items menu error: " + e));
}

// Sell menu that skips categories entirely and lists only the sellable items
// the player is currently carrying, with live-owned counts on each button.
function showSellInventoryUI(player) {
    const inv = player.getComponent("minecraft:inventory").container;
    const counts = new Map();
    for (let i = 0; i < inv.size; i++) {
        const it = inv.getItem(i);
        if (!it || !itemMap.has(it.typeId)) continue;
        counts.set(it.typeId, (counts.get(it.typeId) || 0) + it.amount);
    }
    const equippable = getEquippable(player);
    if (equippable) {
        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
            const it = equippable.getEquipment(slot);
            if (!it || !itemMap.has(it.typeId)) continue;
            counts.set(it.typeId, (counts.get(it.typeId) || 0) + it.amount);
        }
    }

    const items = allShopItems.filter(i => counts.has(i.id) && i.sellPrice > 0);

    if (items.length === 0) {
        player.sendMessage("§cYou don't have any sellable items in your inventory.");
        return showShopMenu(player);
    }

    const form = new ActionFormData()
        .title("§l§6Sell Items")
        .body(`§eBalance: §f§l${getMoney(player)} ZMC§r\n§7Only items in your inventory are shown below.`);

    form.button("§l§a⚡ Quick Sell All", "textures/items/gold_ingot.png");

    items.forEach(i => {
        const categoryKey = itemCategoryMap.get(i.id);
        const price = getDisplayUnitPrice(i, categoryKey, "sell", player);
        const trend = getTrendArrow(categoryKey);
        form.button(`${i.name}\n§6${price} ZMC ${trend} §7(have ${counts.get(i.id)})`, i.icon);
    });

    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === 0) return showQuickSellPrompt(player);
        if (r.selection === items.length + 1) return showShopMenu(player);
        showAmountUI(player, "sell", items[r.selection - 1]);
    }).catch(e => console.warn("[Shop] sell inventory menu error: " + e));
}

/* ================= QUICK SELL ================= */

// Anything at or above this sell price is treated as a "valuable" (ores,
// gems, netherite, etc.) and held back from Quick Sell by default, same as
// the combat category - both are things a player is far more likely to want
// to keep than dump in bulk while clearing out cobblestone/dirt/wood.
const QUICK_SELL_VALUABLE_THRESHOLD = 40;

// Food & Farming categories are held back from Quick Sell by default too -
// nobody wants to open Quick Sell after a farming run and accidentally sell
// every piece of bread/steak they meant to eat. Rotten Flesh, Spider Eye,
// etc. live in the "special" category (mob drops), not "food"/"food_extra",
// so they're unaffected and always quick-sellable like before.
const QUICK_SELL_FOOD_CATEGORIES = new Set(["food", "food_extra"]);

function collectQuickSellItems(player, includeGear, includeValuables, includeFood) {
    const inv = player.getComponent("minecraft:inventory").container;
    const counts = new Map();
    for (let i = 0; i < inv.size; i++) {
        const it = inv.getItem(i);
        if (!it || !itemMap.has(it.typeId)) continue;
        counts.set(it.typeId, (counts.get(it.typeId) || 0) + it.amount);
    }
    const equippable = getEquippable(player);
    if (equippable) {
        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
            const it = equippable.getEquipment(slot);
            if (!it || !itemMap.has(it.typeId)) continue;
            counts.set(it.typeId, (counts.get(it.typeId) || 0) + it.amount);
        }
    }

    const items = [];
    let skippedGear = 0;
    let skippedValuable = 0;
    let skippedFood = 0;

    for (const item of allShopItems) {
        if (!counts.has(item.id) || item.sellPrice <= 0) continue;
        const categoryKey = itemCategoryMap.get(item.id);
        if (categoryKey === "combat" && !includeGear) {
            skippedGear++;
            continue;
        }
        if (QUICK_SELL_FOOD_CATEGORIES.has(categoryKey) && !includeFood) {
            skippedFood++;
            continue;
        }
        if (item.sellPrice >= QUICK_SELL_VALUABLE_THRESHOLD && !includeValuables) {
            skippedValuable++;
            continue;
        }
        items.push({ item, owned: counts.get(item.id), categoryKey });
    }

    return { items, skippedGear, skippedValuable, skippedFood };
}

// Entry point from the Sell menu - lets the player opt in to including gear
// and/or valuables before anything is scanned, so the confirm screen only
// ever shows what they actually agreed to sell.
function showQuickSellPrompt(player) {
    new ModalFormData()
        .title("Quick Sell")
        .toggle("§lInclude weapons, tools & armor", false)
        .toggle("§lInclude valuables §7(ores, gems, netherite, etc)", false)
        .toggle("§lInclude food & farming §7(won't affect Rotten Flesh, Spider Eye, etc)", false)
        .show(player).then(r => {
            if (r.canceled) return showSellInventoryUI(player);
            const includeGear = !!r.formValues[0];
            const includeValuables = !!r.formValues[1];
            const includeFood = !!r.formValues[2];
            showQuickSellConfirm(player, includeGear, includeValuables, includeFood);
        }).catch(e => console.warn("[Shop] quick sell prompt error: " + e));
}

function showQuickSellConfirm(player, includeGear, includeValuables, includeFood) {
    const { items, skippedGear, skippedValuable, skippedFood } = collectQuickSellItems(player, includeGear, includeValuables, includeFood);

    if (items.length === 0) {
        const hint = (skippedGear > 0 || skippedValuable > 0 || skippedFood > 0)
            ? " §7(some items were skipped - reopen Quick Sell and toggle them on to include them)"
            : "";
        player.sendMessage(`§cNothing to quick sell right now.${hint}`);
        return showSellInventoryUI(player);
    }

    let total = 0;
    const lines = [];
    const sellPlan = [];

    for (const { item, owned } of items) {
        const rareAllowed = checkRareSellCap(player, item, owned);
        const allowed = checkJunkSellCap(player, item, rareAllowed);
        if (allowed <= 0) continue;
        const categoryKey = itemCategoryMap.get(item.id);
        const earnings = computeTotal(item, categoryKey, "sell", allowed, player);
        total += earnings;
        sellPlan.push({ item, amount: allowed });
        const cappedNote = allowed < owned ? ` §7(daily cap: ${allowed}/${owned})` : "";
        lines.push(`§7${allowed}x §f${item.name} §7- §6${earnings} ZMC${cappedNote}`);
    }

    if (sellPlan.length === 0) {
        player.sendMessage("§cYou've hit today's sell limit on all of these items. Try again after the reset.");
        return showSellInventoryUI(player);
    }

    let body = lines.join("\n");
    body += `\n\n§eTotal: §f§l${total} ZMC`;
    if (skippedGear > 0) body += `\n\n§8${skippedGear} weapon/tool/armor item(s) skipped.`;
    if (skippedValuable > 0) body += `\n§8${skippedValuable} valuable item(s) skipped.`;
    if (skippedFood > 0) body += `\n§8${skippedFood} food/farming item(s) skipped.`;

    new ActionFormData()
        .title("§l§6Quick Sell - Confirm")
        .body(body)
        .button("§l§aConfirm Sell All")
        .button("§lCancel")
        .show(player).then(r => {
            if (r.canceled || r.selection === 1) return showSellInventoryUI(player);
            executeQuickSell(player, sellPlan);
        }).catch(e => console.warn("[Shop] quick sell confirm error: " + e));
}

function executeQuickSell(player, sellPlan) {
    let totalEarned = 0;
    let itemsSold = 0;

    for (const { item, amount } of sellPlan) {
        const owned = countItem(player, item.id);
        const sellAmount = Math.min(owned, amount);
        if (sellAmount <= 0) continue;

        const categoryKey = itemCategoryMap.get(item.id);
        const earnings = computeTotal(item, categoryKey, "sell", sellAmount, player);

        removeItem(player, item.id, sellAmount);
        addMoney(player, earnings);
        incrementQuestProgress(player, "sell", sellAmount);
        incrementQuestProgress(player, "earn", earnings);
        recordRareSale(player, item, sellAmount);
        recordJunkSale(player, item, sellAmount);
        logTransaction("sell", player.name, `quick-sold ${sellAmount}x ${item.name}`, earnings);

        totalEarned += earnings;
        itemsSold++;
    }

    if (itemsSold === 0) {
        player.sendMessage("§cNothing was sold - your inventory changed before confirming.");
        return showSellInventoryUI(player);
    }

    recordSaleAndFlagIfSuspicious(player, "Quick Sell", totalEarned);
    playSound(player, "random.orb");
    player.sendMessage(`§aQuick Sell complete! Sold §f${itemsSold}§a item type(s) for §6${totalEarned} ZMC§a total.`);
    showSellInventoryUI(player);
}

function showSearchUI(player, action) {
    new ModalFormData()
        .title("Search")
        .textField("Item name", "")
        .show(player)
        .then(r => {
            if (r.canceled) return showCategoryMenu(player, action);

            const q = (r.formValues[0] || "").toLowerCase().trim();
            const results = allShopItems.filter(i =>
                (i.name.toLowerCase().includes(q) || (i.aliases && i.aliases.some(a => a.toLowerCase().includes(q))))
                && (action !== "sell" || i.sellPrice > 0)
            );

            if (results.length === 0) {
                player.sendMessage(action === "sell" ? "§cNo sellable items found." : "§cNo items found.");
                return showCategoryMenu(player, action);
            }
            showItemsUI(player, action, results, "Search Results");
        }).catch(e => console.warn("[Shop] search error: " + e));
}

function showAmountUI(player, action, item) {
    const isSell = action === "sell";
    const modal = new ModalFormData().title(`${action === "buy" ? "Buy" : "Sell"} ${item.name}`);

    if (isSell) {
        const owned = countItem(player, item.id);
        modal.toggle(`§lSell All §r(you have ${owned})`, false);
    }
    modal.textField("Amount §7(ignored if Sell All is on)", "1");

    modal.show(player).then(r => {
        if (r.canceled) return;

        if (isSell && r.formValues[0] === true) {
            const owned = countItem(player, item.id);
            if (owned <= 0) return player.sendMessage(`§cYou don't have any ${item.name} to sell.`);
            return startSell(player, item, owned);
        }

        const amountValue = r.formValues[isSell ? 1 : 0];
        const amount = Math.max(1, Math.min(6400, parseInt(amountValue) || 1));
        action === "buy" ? startBuy(player, item, amount) : startSell(player, item, amount);
    }).catch(e => console.warn("[Shop] amount menu error: " + e));
}

// Applies the rare-item daily cap, then either asks for confirmation on big
// purchases or goes straight to handleBuy for everyday amounts.
function startBuy(player, item, amount) {
    if (isRareItem(item)) {
        const remaining = rareDailyLimit() - getRarePurchasesToday(player, item.id);
        if (remaining <= 0) {
            return player.sendMessage(`§cYou've hit today's limit for ${item.name} (${rareDailyLimit()}/day). Resets in ${formatResetCountdown()}.`);
        }
        if (amount > remaining) {
            player.sendMessage(`§cYou can only buy ${remaining} more ${item.name} today. Buying ${remaining} instead.`);
            amount = remaining;
        }
    }

    const categoryKey = itemCategoryMap.get(item.id);
    const cost = computeTotal(item, categoryKey, "buy", amount, player);

    if (cost >= CONFIRM_THRESHOLD) {
        new ActionFormData()
            .title("§lConfirm Purchase")
            .body(`Buy §f${amount}x ${item.name}§r for §6${cost} ZMC§r?`)
            .button("§l§aConfirm")
            .button("§lCancel")
            .show(player).then(r => {
                if (r.canceled || r.selection === 1) return;
                handleBuy(player, item, amount, cost);
            }).catch(e => console.warn("[Shop] confirm purchase error: " + e));
        return;
    }

    handleBuy(player, item, amount, cost);
}

function handleBuy(player, item, amount, cost) {
    if (!hasMoney(player, cost)) return player.sendMessage(`§cNot enough ZMC. You need ${cost} ZMC.`);
    if (!canCreateItem(item.id)) {
        console.warn(`[Shop] Item id no longer valid, refusing purchase: ${item.id}`);
        return player.sendMessage("§cThis item is currently unavailable. No ZMC was charged.");
    }
    removeMoney(player, cost);
    if (item.potionData !== undefined) {
        // Potions go out via the command-based path in giveItem, which always
        // "succeeds" from the game's point of view (no inventory-full check
        // possible there), so there's no mailbox fallback needed for these.
        giveItem(player, item.id, amount, item.potionData);
    } else {
        // Inventory-full purchases are automatically mailed instead of lost -
        // see giveItemOrMail in mailbox.js.
        giveItemOrMail(player, item.id, amount, "Shop purchase");
    }
    if (isRareItem(item)) addRarePurchase(player, item.id, amount);
    playSound(player, "random.orb");
    logTransaction("buy", player.name, `bought ${amount}x ${item.name}`, cost);
    player.sendMessage(`§aBought ${amount}x ${item.name} for §6${cost} ZMC`);
}

function handleSell(player, item, amount) {
    const owned = countItem(player, item.id);
    if (owned < amount) return player.sendMessage(`§cYou only have ${owned}x ${item.name}.`);
    const categoryKey = itemCategoryMap.get(item.id);
    const earnings = computeTotal(item, categoryKey, "sell", amount, player);
    removeItem(player, item.id, amount);
    addMoney(player, earnings);
    incrementQuestProgress(player, "sell", amount);
    incrementQuestProgress(player, "earn", earnings);
    recordRareSale(player, item, amount);
    recordJunkSale(player, item, amount);
    recordSaleAndFlagIfSuspicious(player, item.name, earnings);
    playSound(player, "random.orb");
    logTransaction("sell", player.name, `sold ${amount}x ${item.name}`, earnings);
    player.sendMessage(`§aSold ${amount}x ${item.name} for §6${earnings} ZMC`);
}

// Applies the rare-item daily sell cap before handing off to handleSell -
// mirrors startBuy's rare-item cap so a duped/farmed rare item can't be
// cashed out for its full value in one sitting.
function startSell(player, item, amount) {
    const rareAllowed = checkRareSellCap(player, item, amount);
    const junkAllowed = checkJunkSellCap(player, item, rareAllowed);
    const allowed = Math.min(rareAllowed, junkAllowed);
    if (allowed <= 0) {
        const reason = junkAllowed <= 0 && rareAllowed > 0
            ? `§cYou've hit today's junk-block sell cap. Resets in ${formatResetCountdown()}.`
            : `§cYou've hit today's sell limit for ${item.name}. Resets in ${formatResetCountdown()}.`;
        return player.sendMessage(reason);
    }
    if (allowed < amount) {
        player.sendMessage(`§cYou can only sell ${allowed} more ${item.name} today. Selling ${allowed} instead.`);
    }
    handleSell(player, item, allowed);
}

/* ================= LEADERBOARD ================= */

const DIVIDER = "§8§m                                  §r";

// Rank labels use plain color codes + text instead of emoji medals - Minecraft's
// built-in font doesn't include medal glyphs, so they used to render as invisible/
// missing characters and swallowed the 1st place line entirely.
const RANK_LABELS = ["§6§l1st", "§7§l2nd", "§c§l3rd"];

function buildLeaderboardBody(rows, emptyMessage) {
    let body = "";
    if (rows.length === 0) {
        body += emptyMessage;
        return body;
    }
    rows.forEach((row, idx) => {
        const isTopThree = idx < 3;
        const label = isTopThree ? RANK_LABELS[idx] : `§7  ${idx + 1}.`;
        const nameColor = isTopThree ? "§f§l" : "§f";
        const line = `${label}  ${nameColor}${row.name}  §7- §6${row.score} ZMC`;
        body += line + (isTopThree ? "\n\n" : "\n");
    });
    return body;
}

function formatPlaytime(minutes) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    if (hours <= 0) return `${mins}m`;
    return `${hours}h ${mins}m`;
}

function showLeaderboard(player) {
    const top = getLeaderboard(10);
    const weeklyTop = getWeeklyLeaderboard(3);
    const streakTop = getKillStreakLeaderboard(5);
    const playtimeTop = getPlaytimeLeaderboard(5);
    const deathsTop = getDeathsLeaderboard(5);
    const levelTop = getLevelLeaderboard(5);

    let body = `${DIVIDER}\n§l§6      TOP BALANCES§r\n${DIVIDER}\n\n`;
    body += buildLeaderboardBody(top, "§7No one has any ZMC yet.\n§7Be the first to start earning!");

    if (top.length > 0) {
        const inTop = top.some(row => row.name === player.name);
        if (!inTop) {
            const full = getLeaderboard(9999);
            const myIndex = full.findIndex(row => row.name === player.name);
            body += `\n${DIVIDER}\n`;
            if (myIndex >= 0) {
                body += `§7  ${myIndex + 1}. §fYou  §7- §6${full[myIndex].score} ZMC`;
            } else {
                body += "§7You don't have any ZMC yet.";
            }
        }
    }

    if (levelTop.length > 0) {
        body += `\n\n${DIVIDER}\n§l§9   TOP LEVELS§r\n${DIVIDER}\n\n`;
        levelTop.forEach((row, idx) => {
            body += `§7  ${idx + 1}. §f${row.name} §7- §9Level ${row.level}\n`;
        });
        const inLevelTop = levelTop.some(row => row.name === player.name);
        if (!inLevelTop) {
            const fullLevel = getLevelLeaderboard(9999);
            const myLevelIndex = fullLevel.findIndex(row => row.name === player.name);
            if (myLevelIndex >= 0) {
                body += `§8  ${myLevelIndex + 1}. §7You  §7- §9Level ${fullLevel[myLevelIndex].level}\n`;
            }
        }
    }

    if (streakTop.length > 0) {
        body += `\n\n${DIVIDER}\n§l§b   BEST KILL STREAK (no death)§r\n${DIVIDER}\n\n`;
        streakTop.forEach((row, idx) => {
            body += `§7  ${idx + 1}. §f${row.name} §7- §b${row.score} kills\n`;
        });
        body += "§8(top streak of the week wins a ZMC bonus, then resets)";
    }

    if (weeklyTop.length > 0) {
        body += `\n\n${DIVIDER}\n§l§2   TOP EARNERS THIS WEEK§r\n${DIVIDER}\n\n`;
        weeklyTop.forEach((row, idx) => {
            body += `§7  ${idx + 1}. §f${row.name} §7- §a${row.score} ZMC earned\n`;
        });
        body += "§8(top 3 get a bonus payout when the week resets)";
    }

    if (playtimeTop.length > 0) {
        body += `\n\n${DIVIDER}\n§l§d   MOST TIME PLAYED§r\n${DIVIDER}\n\n`;
        playtimeTop.forEach((row, idx) => {
            body += `§7  ${idx + 1}. §f${row.name} §7- §d${formatPlaytime(row.score)}\n`;
        });
    }

    if (deathsTop.length > 0) {
        body += `\n\n${DIVIDER}\n§l§c   MOST DEATHS§r\n${DIVIDER}\n\n`;
        deathsTop.forEach((row, idx) => {
            body += `§7  ${idx + 1}. §f${row.name} §7- §c${row.score}\n`;
        });
    }

    body += `\n\n${DIVIDER}\n§7Tap a name below to view their full profile, or search for any player.`;

    const form = new ActionFormData()
        .title("§l§6Leaderboard")
        .body(body);
    top.forEach(row => form.button(`§l${row.name}`, "textures/items/name_tag.png"));
    form.button("§b§lSearch Player", "textures/ui/magnifyingGlass");
    form.button("§lBack");

    form.show(player)
        .then(r => {
            if (r.canceled) return;
            if (r.selection === top.length + 1) return showProgressMenu(player);
            if (r.selection === top.length) return promptProfileSearch(player);
            showProfile(player, top[r.selection].name, showProgressMenu);
        }).catch(e => console.warn("[Shop] leaderboard error: " + e));
}

function promptProfileSearch(player) {
    pickPlayer(player, () => showLeaderboard(player), "§lSearch Player", "§7Choose a player to view their profile.", (target, name) => {
        showProfile(player, name, showProgressMenu);
    }, { includeSelf: true });
}

/* ================= STARTER ITEM ================= */

// Gives every player a free zc:invshop whenever they don't already have one
// - covers first-ever join, but also anyone who lost/sold theirs, gave it
// away, or never received one because of a past bug. Checking actual
// inventory contents (via countItem, which also scans worn equipment)
// instead of a one-time "already given" flag means nobody can end up
// permanently stuck without a way to open the shop; crafting one (gold
// ingot + leather + book) is just a backup way to get a replacement in the
// meantime.
function giveStarterItemIfMissing(player) {
    try {
        if (countItem(player, "zc:invshop") > 0) return;
        giveItem(player, "zc:invshop", 1);
        player.sendMessage("§aYou've been given an §lInventory Shop§r§a - use it to open the shop anytime.");
    } catch (err) {
        console.warn("[Shop] starter item error: " + err);
    }
}

// Covers players who join (or rejoin) after the world is already running.
try {
    world.afterEvents.playerSpawn.subscribe(e => {
        if (!e.initialSpawn) return;
        giveStarterItemIfMissing(e.player);
    });
} catch (err) {
    console.warn("[Shop] starter item hook failed to register: " + err);
}

// Covers players who are already online when this script (re)loads - e.g.
// the world owner mid-session, or everyone on a server when the pack gets
// updated - since playerSpawn's initialSpawn only fires for an actual join,
// not for someone who was already connected. Runs once, one tick after
// load, so world.getAllPlayers() is guaranteed to be populated.
try {
    system.runTimeout(() => {
        try {
            for (const player of world.getAllPlayers()) {
                giveStarterItemIfMissing(player);
            }
        } catch (err) {
            console.warn("[Shop] starter item startup sweep error: " + err);
        }
    }, 1);
} catch (err) {
    console.warn("[Shop] starter item startup sweep failed to register: " + err);
}

/* ================= ITEM USE TRIGGER ================= */

try {
    world.afterEvents.itemUse.subscribe(e => {
        if (e.itemStack.typeId === "zc:invshop") showMainMenu(e.source);
    });
} catch (err) {
    console.warn("[Shop] itemUse hook failed to register: " + err);
}
