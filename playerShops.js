// Simplified player market. Listings are stored world-side as a single JSON
// dynamic property (bounded in size by MAX_LISTINGS). Items are pulled into
// escrow (removed from the seller's inventory) the moment they're listed, so
// there's no way to list an item you don't actually have.

import { world } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { allShopItems, itemMap } from "./shopData";
import { getMoneyObjective, getMoney, removeMoney, findParticipantByName } from "./money";
import { logTransaction } from "./transactionLog";
import { countItem, removeItem } from "./inventoryUtils";
import { giveItemOrMail } from "./mailbox";
import { recordTransfer, MYTHICAL_CODEX } from "./mythicalRegistry";

const LISTINGS_KEY = "zc_player_shops";
const MAX_LISTINGS = 60;
const MAX_LISTINGS_PER_PLAYER = 5;
const MARKET_FEE_RATE = 0.05; // 5% fee on completed sales, sunk out of the economy

function loadListings() {
    try {
        const raw = world.getDynamicProperty(LISTINGS_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}
function saveListings(list) {
    try {
        world.setDynamicProperty(LISTINGS_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save player shop listings: " + e);
    }
}

/* ================= INVENTORY HELPERS ================= */
// giveItem/countItem/removeItem now live in ./inventoryUtils (shared with
// invshop.js, gift.js, gacha.js) so worn armor/offhand items are counted
// correctly here too, not just in the main shop's sell menu.

// Pays a player by name even if they're offline, using their ScoreboardIdentity directly.
function payByName(name, amount) {
    const obj = getMoneyObjective();
    const identity = findParticipantByName(obj, name);
    if (!identity) return false;
    const current = obj.getScore(identity) ?? 0;
    obj.setScore(identity, Math.max(0, current + amount));
    return true;
}

/* ================= MAIN MENU ================= */

export function showPlayerMarket(player) {
    new ActionFormData()
        .title("§l§bPlayer Market")
        .body(`§7Buy and sell directly with other players.\n§eBalance: §f${getMoney(player)} ZMC`)
        .button("§lBrowse Listings", "textures/ui/magnifyingGlass")
        .button("§lList an Item", "textures/ui/icon_recipe_item")
        .button("§lMy Listings", "textures/ui/icon_book_writable")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 3) return;
            if (r.selection === 0) return showBrowseListings(player);
            if (r.selection === 1) return showListItemSearch(player);
            if (r.selection === 2) return showMyListings(player);
        }).catch(e => console.warn("[Shop] player market error: " + e));
}

/* ================= BROWSE / BUY ================= */

function showBrowseListings(player) {
    const listings = loadListings();
    if (listings.length === 0) {
        player.sendMessage("§7No player listings right now. Be the first to list something!");
        return showPlayerMarket(player);
    }

    const form = new ActionFormData().title("§lBrowse Listings").body("§7Select a listing to buy it.");
    listings.forEach(l => {
        form.button(`${l.amount}x ${l.itemName}\n§6${l.price} ZMC §7(seller: ${l.sellerName})`, l.icon);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === listings.length) return showPlayerMarket(player);
        confirmBuyListing(player, listings[r.selection].id);
    }).catch(e => console.warn("[Shop] browse listings error: " + e));
}

function confirmBuyListing(player, listingId) {
    const listings = loadListings();
    const listing = listings.find(l => l.id === listingId);
    if (!listing) {
        player.sendMessage("§cThat listing is no longer available.");
        return showBrowseListings(player);
    }

    new ActionFormData()
        .title("§lConfirm Purchase")
        .body(`Buy §f${listing.amount}x ${listing.itemName}§r from §f${listing.sellerName}§r for §6${listing.price} ZMC§r?`)
        .button("§l§aConfirm")
        .button("§lCancel")
        .show(player).then(r => {
            if (r.canceled || r.selection === 1) return showBrowseListings(player);
            executeBuy(player, listingId);
        }).catch(e => console.warn("[Shop] confirm buy error: " + e));
}

function executeBuy(player, listingId) {
    const listings = loadListings();
    const idx = listings.findIndex(l => l.id === listingId);
    if (idx === -1) {
        player.sendMessage("§cThat listing is no longer available.");
        return showBrowseListings(player);
    }
    const listing = listings[idx];

    if (listing.sellerName === player.name) {
        player.sendMessage("§cYou can't buy your own listing - cancel it from My Listings instead.");
        return showBrowseListings(player);
    }
    if (getMoney(player) < listing.price) {
        player.sendMessage(`§cNot enough ZMC. You need ${listing.price} ZMC.`);
        return showBrowseListings(player);
    }

    // Deduct from buyer, remove listing, give item, pay seller minus market fee.
    removeMoney(player, listing.price);

    listings.splice(idx, 1);
    saveListings(listings);

    // Inventory-full purchases are automatically mailed instead of lost - see
    // giveItemOrMail in mailbox.js.
    giveItemOrMail(player, listing.itemId, listing.amount, `Player Market purchase from ${listing.sellerName}`);

    if (MYTHICAL_CODEX.some(m => m.id === listing.itemId)) {
        recordTransfer(listing.itemId, listing.sellerName, player.name);
    }

    const earnings = Math.max(1, Math.round(listing.price * (1 - MARKET_FEE_RATE)));
    payByName(listing.sellerName, earnings);
    logTransaction("market", listing.sellerName, `sold ${listing.amount}x ${listing.itemName} to ${player.name}`, listing.price);

    player.sendMessage(`§aBought ${listing.amount}x ${listing.itemName} for §6${listing.price} ZMC§a!`);
    showPlayerMarket(player);
}

/* ================= LISTING AN ITEM ================= */

function showListItemSearch(player) {
    const myListings = loadListings().filter(l => l.sellerName === player.name);
    if (myListings.length >= MAX_LISTINGS_PER_PLAYER) {
        player.sendMessage(`§cYou can only have ${MAX_LISTINGS_PER_PLAYER} active listings at once.`);
        return showPlayerMarket(player);
    }
    if (loadListings().length >= MAX_LISTINGS) {
        player.sendMessage("§cThe player market is full right now, try again later.");
        return showPlayerMarket(player);
    }

    new ModalFormData().title("List an Item").textField("Item name to search for", "e.g. Diamond")
        .show(player).then(r => {
            if (r.canceled) return showPlayerMarket(player);
            const q = (r.formValues[0] || "").toLowerCase().trim();
            const results = allShopItems.filter(i => i.name.toLowerCase().includes(q) && countItem(player, i.id) > 0);
            if (results.length === 0) {
                player.sendMessage("§cNo matching items found in your inventory.");
                return showPlayerMarket(player);
            }
            showListItemPicker(player, results);
        }).catch(e => console.warn("[Shop] list search error: " + e));
}

function showListItemPicker(player, results) {
    const form = new ActionFormData().title("Select Item to List").body("§7You can only list items you're carrying.");
    results.forEach(i => form.button(`${i.name}\n§7(have ${countItem(player, i.id)})`, i.icon));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === results.length) return showPlayerMarket(player);
        showListItemDetails(player, results[r.selection]);
    }).catch(e => console.warn("[Shop] list picker error: " + e));
}

function showListItemDetails(player, item) {
    const owned = countItem(player, item.id);
    new ModalFormData()
        .title(`List ${item.name}`)
        .textField(`Amount §7(you have ${owned})`, "1")
        .textField("Total price in ZMC", String(item.sellPrice))
        .show(player).then(r => {
            if (r.canceled) return showPlayerMarket(player);
            const amount = Math.max(1, Math.min(owned, parseInt(r.formValues[0]) || 1));
            const price = Math.max(1, Math.min(1000000, parseInt(r.formValues[1]) || 1));

            if (countItem(player, item.id) < amount) {
                player.sendMessage("§cYou don't have that many anymore.");
                return showPlayerMarket(player);
            }

            removeItem(player, item.id, amount);
            const listings = loadListings();
            listings.push({
                id: `${player.id}_${Date.now()}`,
                sellerName: player.name,
                itemId: item.id,
                itemName: item.name,
                icon: item.icon,
                amount,
                price
            });
            saveListings(listings);
            player.sendMessage(`§aListed ${amount}x ${item.name} for §6${price} ZMC§a. Other players can now buy it from the Player Market.`);
            showPlayerMarket(player);
        }).catch(e => console.warn("[Shop] list details error: " + e));
}

/* ================= MY LISTINGS ================= */

function showMyListings(player) {
    const mine = loadListings().filter(l => l.sellerName === player.name);
    if (mine.length === 0) {
        player.sendMessage("§7You don't have any active listings.");
        return showPlayerMarket(player);
    }

    const form = new ActionFormData().title("§lMy Listings").body("§7Select a listing to cancel and get your items back.");
    mine.forEach(l => form.button(`${l.amount}x ${l.itemName}\n§6${l.price} ZMC`, l.icon));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === mine.length) return showPlayerMarket(player);
        cancelListing(player, mine[r.selection].id);
    }).catch(e => console.warn("[Shop] my listings error: " + e));
}

function cancelListing(player, listingId) {
    const listings = loadListings();
    const idx = listings.findIndex(l => l.id === listingId);
    if (idx === -1) return showMyListings(player);
    const listing = listings[idx];
    listings.splice(idx, 1);
    saveListings(listings);
    const { leftover } = giveItemOrMail(player, listing.itemId, listing.amount, "Cancelled Player Market listing");
    if (leftover === 0) {
        player.sendMessage(`§7Listing cancelled, ${listing.amount}x ${listing.itemName} returned to your inventory.`);
    } else {
        player.sendMessage(`§7Listing cancelled, ${listing.amount}x ${listing.itemName} - your Mailbox has it since your inventory was full.`);
    }
    showPlayerMarket(player);
}
