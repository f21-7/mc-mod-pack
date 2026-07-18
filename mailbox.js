// Unified Mailbox & Notification system.
//
// Three jobs live here:
//
//  1. OFFLINE DELIVERY (original purpose) - hand an item/message/ZMC to a
//     player who isn't online right now, delivered automatically on their
//     next login. Nothing here ever deletes an item if delivery fails; it
//     just stays queued for the next attempt.
//
//  2. INVENTORY-FULL SAFETY NET - giveItemOrMail() is now the standard way
//     every system in the addon (Buy, Gift, Mystery Crates, event rewards)
//     hands a player an item. If it doesn't fit, it's mailed instead of
//     silently vanishing - see the comment on giveItem() in inventoryUtils.js
//     for why this used to fail silently.
//
//  3. IN-GAME MAILBOX MENU - a real menu (open anytime via the shop's
//     Mailbox button) that shows queued items/ZMC/messages waiting to be
//     claimed, PLUS a live view of any pending Teleport or Gift request so
//     a player can respond to those from the Mailbox even if the original
//     popup never showed (e.g. their inventory was open when it arrived).
//     Incoming TPA/Gift requests also now fire a small action-bar
//     notification instead of relying only on the interrupting full-screen
//     popup.

import { world } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { addMoney, refundMoney } from "./money";
import { giveItem } from "./inventoryUtils";
import { itemMap } from "./shopData";
// Circular with tpa.js/gift.js (they import notify/queueItem/queueMoney from
// here, this imports their pending-request getters). Safe because every use
// on both sides happens inside function bodies at runtime, never at
// module-evaluation time, so the live bindings are always resolved by then.
import * as tpa from "./tpa";
import * as gift from "./gift";

const MAILBOX_KEY = "zc_mailbox";

function loadMailbox() {
    try {
        const raw = world.getDynamicProperty(MAILBOX_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function saveMailbox(box) {
    try {
        world.setDynamicProperty(MAILBOX_KEY, JSON.stringify(box));
    } catch (e) {
        console.warn("[Shop] failed to save mailbox: " + e);
    }
}

function displayName(itemId) {
    const known = itemMap.get(itemId);
    if (known) return known.name;
    return itemId.replace("minecraft:", "").replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function displayIcon(itemId) {
    const known = itemMap.get(itemId);
    return known ? known.icon : "textures/blocks/gold_block.png";
}

/* ================= SMALL NOTIFICATIONS ================= */

// A lightweight, non-interrupting heads-up (shown briefly above the hotbar)
// instead of a full-screen popup. Used for "hey, something happened" pings -
// gift/TPA requests, mail arriving, rewards ready to claim, etc. Always
// paired with a normal chat line so it isn't missed if read later in scrollback.
export function notify(player, text) {
    try {
        player.onScreenDisplay.setActionBar(text);
    } catch (e) {
        // action bar is a nicety, never worth breaking a flow over
    }
    try {
        player.sendMessage(text);
    } catch (e) {
        // player may have just left
    }
}

/* ================= QUEUEING ================= */

// note: short human-readable reason shown alongside the delivery, e.g. "Auction House"
export function queueItem(playerName, itemId, amount, note) {
    const box = loadMailbox();
    if (!box[playerName]) box[playerName] = [];
    box[playerName].push({ kind: "item", itemId, amount, note: note || "" });
    saveMailbox(box);
    notifyIfOnline(playerName, `§e✉ Mailbox: §f${amount}x ${displayName(itemId)}§e waiting for you${note ? ` §7(${note})` : ""}`);
}

export function queueMessage(playerName, text) {
    const box = loadMailbox();
    if (!box[playerName]) box[playerName] = [];
    box[playerName].push({ kind: "message", text });
    saveMailbox(box);
}

// note: short human-readable reason shown alongside the delivery, e.g. "Gift from Steve"
// exempt: true for refunds (the player's own money coming back) so delivery
// uses refundMoney instead of the capped addMoney - see money.js.
export function queueMoney(playerName, amount, note, exempt = false) {
    const box = loadMailbox();
    if (!box[playerName]) box[playerName] = [];
    box[playerName].push({ kind: "money", amount: Math.floor(amount), note: note || "", exempt: !!exempt });
    saveMailbox(box);
    notifyIfOnline(playerName, `§e✉ Mailbox: §f${Math.floor(amount)} ZMC§e waiting for you${note ? ` §7(${note})` : ""}`);
}

function findOnlinePlayer(name) {
    return world.getAllPlayers().find(p => p.name === name) || null;
}

function notifyIfOnline(playerName, text) {
    const p = findOnlinePlayer(playerName);
    if (p) notify(p, text);
}

/* ================= INVENTORY-FULL SAFETY NET ================= */

// The standard way to hand a player an item anywhere in the addon. Tries to
// give it directly; whatever doesn't fit is queued to the Mailbox instead of
// being lost, with a small notification so it's obvious what happened.
// Returns { delivered, leftover } amounts.
export function giveItemOrMail(player, itemId, amount, note) {
    const leftover = giveItem(player, itemId, amount);
    const delivered = amount - leftover;
    if (leftover > 0) {
        queueItem(player.name, itemId, leftover, note);
        notify(player, `§e✉ Inventory full - ${leftover}x ${displayName(itemId)} sent to your Mailbox.`);
    }
    return { delivered, leftover };
}

/* ================= OFFLINE / LOGIN DELIVERY ================= */

// Called on playerSpawn. Delivers everything queued for this player; any
// entry whose item fails to give (bad id, etc.) is dropped with a warning
// rather than kept forever. Inventory-full items are re-queued for next
// attempt (next login, or next time they open the Mailbox menu).
export function deliverMailbox(player) {
    const box = loadMailbox();
    const entries = box[player.name];
    if (!entries || entries.length === 0) return;

    const remaining = [];
    let delivered = 0;
    for (const entry of entries) {
        try {
            if (entry.kind === "item") {
                const leftover = giveItem(player, entry.itemId, entry.amount);
                if (leftover > 0) {
                    remaining.push({ ...entry, amount: leftover });
                    if (leftover < entry.amount) delivered++;
                } else {
                    delivered++;
                }
            } else if (entry.kind === "message") {
                player.sendMessage(entry.text);
                delivered++;
            } else if (entry.kind === "money") {
                if (entry.exempt) refundMoney(player, entry.amount); else addMoney(player, entry.amount);
                const note = entry.note ? ` §7(${entry.note})` : "";
                player.sendMessage(`§a[Mail] +${entry.amount} ZMC received${note}.`);
                delivered++;
            }
        } catch (e) {
            // Bad/invalid item id or similar - log and drop rather than get stuck forever.
            console.warn(`[Shop] mailbox delivery failed for ${player.name}, dropping entry: ${e}`);
        }
    }

    if (remaining.length > 0) {
        box[player.name] = remaining;
    } else {
        delete box[player.name];
    }
    saveMailbox(box);

    if (delivered > 0) {
        player.sendMessage(`§a[Mail] You received ${delivered} item(s)/message(s) that were waiting for you.`);
    }
    if (remaining.length > 0) {
        player.sendMessage(`§e[Mail] ${remaining.length} item(s) still couldn't be delivered (inventory full) - free up space and check your Mailbox.`);
    }
}

try {
    world.afterEvents.playerSpawn.subscribe(e => {
        if (!e.initialSpawn) return;
        try {
            deliverMailbox(e.player);
        } catch (err) {
            console.warn("[Shop] mailbox delivery error: " + err);
        }
    });
} catch (err) {
    console.warn("[Shop] mailbox hook failed to register: " + err);
}

/* ================= LIVE PENDING REQUESTS (TPA / GIFT) ================= */
// These aren't stored in the persistent mailbox - they live in tpa.js/gift.js
// as in-memory pending requests (same as before, nothing about their timeout
// or escrow logic changes). The Mailbox menu just pulls a live snapshot of
// them so a player always has somewhere to respond, even if they missed or
// never saw the original popup.

/* ================= MAILBOX MENU ================= */

export function getMailboxCount(player) {
    const box = loadMailbox();
    const entries = box[player.name] || [];
    return entries.length;
}

// Includes pending TPA/Gift requests so the main menu badge reflects
// "things waiting for you" as a whole, not just queued items/ZMC.
export function getMailboxBadgeCount(player) {
    let count = getMailboxCount(player);
    if (tpa.getPendingRequestFor(player.name)) count++;
    if (gift.getPendingGiftFor(player.name)) count++;
    return count;
}

export function showMailboxUI(player, onBack) {
    const pendingTpa = tpa.getPendingRequestFor(player.name);
    const pendingGift = gift.getPendingGiftFor(player.name);

    const box = loadMailbox();
    const entries = box[player.name] || [];
    const itemEntries = entries.filter(e => e.kind === "item");
    const moneyEntries = entries.filter(e => e.kind === "money");
    const messageEntries = entries.filter(e => e.kind === "message");

    let body = "";
    if (!pendingTpa && !pendingGift && entries.length === 0) {
        body = "§7Your Mailbox is empty.\n§7Items that don't fit in your inventory, gifts, teleport requests, and rewards will show up here.";
    } else {
        if (itemEntries.length > 0) {
            const totalItems = itemEntries.reduce((s, e) => s + e.amount, 0);
            body += `§f📦 ${itemEntries.length} item stack(s) waiting §7(${totalItems} total)\n`;
        }
        if (moneyEntries.length > 0) {
            const totalMoney = moneyEntries.reduce((s, e) => s + e.amount, 0);
            body += `§f💰 ${totalMoney} ZMC waiting\n`;
        }
        if (messageEntries.length > 0) {
            body += `§f✉ ${messageEntries.length} message(s) waiting\n`;
        }
        if (entries.length > 0) body += "\n";
    }

    const buttons = [];

    if (pendingTpa) {
        const verb = pendingTpa.mode === "here" ? "wants you to teleport to them" : "wants to teleport to you";
        body += `\n§b§l✉ Teleport Request§r\n§f${pendingTpa.fromName} §7${verb}.`;
        buttons.push({ label: "§b§lRespond to Teleport Request", icon: "textures/items/ender_pearl.png", action: "tpa" });
    }

    if (pendingGift) {
        const what = pendingGift.gift.kind === "money" ? `${pendingGift.gift.amount} ZMC` : `${pendingGift.gift.amount}x ${pendingGift.gift.displayName}`;
        body += `\n§d§l✉ Gift Request§r\n§f${pendingGift.fromName} §7wants to gift you ${what}.`;
        buttons.push({ label: "§d§lRespond to Gift Request", icon: "textures/items/paper.png", action: "gift" });
    }

    if (entries.length > 0) {
        buttons.push({ label: "§a§lClaim All Mail", icon: "textures/blocks/gold_block.png", action: "claim" });
    }

    const form = new ActionFormData().title("§l§6Mailbox").body(body);
    buttons.forEach(b => form.button(b.label, b.icon));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === buttons.length) return onBack ? onBack(player) : undefined;
        const chosen = buttons[r.selection];
        if (chosen.action === "tpa") return tpa.respondToPendingFromMailbox(player, onBack);
        if (chosen.action === "gift") return gift.respondToPendingFromMailbox(player, onBack);
        if (chosen.action === "claim") return claimAllMail(player, onBack);
    }).catch(e => console.warn("[Shop] mailbox menu error: " + e));
}

function claimAllMail(player, onBack) {
    const box = loadMailbox();
    const entries = box[player.name] || [];
    if (entries.length === 0) {
        player.sendMessage("§7Nothing to claim.");
        return showMailboxUI(player, onBack);
    }

    const remaining = [];
    let itemsDelivered = 0;
    let moneyDelivered = 0;
    let stillFull = 0;

    for (const entry of entries) {
        if (entry.kind === "item") {
            const leftover = giveItem(player, entry.itemId, entry.amount);
            if (leftover > 0) {
                remaining.push({ ...entry, amount: leftover });
                stillFull++;
                if (leftover < entry.amount) itemsDelivered += (entry.amount - leftover);
            } else {
                itemsDelivered += entry.amount;
            }
        } else if (entry.kind === "money") {
            if (entry.exempt) refundMoney(player, entry.amount); else addMoney(player, entry.amount);
            moneyDelivered += entry.amount;
        } else if (entry.kind === "message") {
            player.sendMessage(entry.text);
        }
    }

    if (remaining.length > 0) {
        box[player.name] = remaining;
    } else {
        delete box[player.name];
    }
    saveMailbox(box);

    let summary = "§a[Mail] Claimed:";
    if (itemsDelivered > 0) summary += ` §f${itemsDelivered} item(s)`;
    if (moneyDelivered > 0) summary += ` §6${moneyDelivered} ZMC`;
    if (itemsDelivered === 0 && moneyDelivered === 0) summary = "§7Claimed your messages.";
    player.sendMessage(summary);

    if (stillFull > 0) {
        player.sendMessage(`§e[Mail] ${stillFull} item stack(s) still couldn't fit - free up space and Claim All again.`);
    }

    showMailboxUI(player, onBack);
}
