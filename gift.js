// Gift system. Lets a player send ZMC or an item to another player, but
// nothing is handed over until the recipient explicitly accepts it - no more
// surprise inventory dumps. The sender's money/item is held in escrow the
// moment they confirm the send, so they can't double-spend it while the
// request is pending; declining (or it timing out) refunds them in full.
// Works whether the recipient is online or not - offline recipients get an
// instant-accept mailbox delivery instead, since there's no one to prompt.

import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { getMoney, addMoney, removeMoney, refundMoney } from "./money";
import { queueItem, queueMoney, notify, giveItemOrMail } from "./mailbox";
import { recordGiftAndFlagIfSuspicious } from "./cheatWatch";
import { countItem, removeItem, getEquippable, EQUIPMENT_SLOTS_TO_CHECK } from "./inventoryUtils";
import { findOnlinePlayerByName, pickPlayer } from "./playerPicker";

const REQUEST_TIMEOUT_TICKS = 1200; // 60 seconds

// pending requests keyed by target player name -> gift details
const pendingGifts = new Map();

// countItem/removeItem now live in ./inventoryUtils (shared with invshop.js,
// playerShops.js, gacha.js). Item delivery itself goes through
// giveItemOrMail (./mailbox.js) so inventory-full gifts are mailed instead
// of lost.

// Unique, non-stacking inventory slots (armor stands, shulker boxes with
// contents, enchanted books, written books, etc.) are excluded to keep the
// gift flow simple and avoid duplicating complex NBT-heavy items.
function getGiftableStacks(player) {
    const inv = player.getComponent("minecraft:inventory").container;
    const seen = new Map();
    const addStack = (it) => {
        if (!it) return;
        if (it.typeId === "zc:invshop") return; // don't let players accidentally gift away their shop opener
        const existing = seen.get(it.typeId);
        if (existing) {
            existing.amount += it.amount;
        } else {
            seen.set(it.typeId, { typeId: it.typeId, name: it.typeId.replace("minecraft:", "").replace(/_/g, " "), amount: it.amount });
        }
    };
    for (let i = 0; i < inv.size; i++) addStack(inv.getItem(i));
    // Worn armor and the offhand slot live outside the main inventory container,
    // so without this a player wearing a totem/armor piece wouldn't even see it
    // as an option to gift, on top of countItem/removeItem missing it too.
    const equippable = getEquippable(player);
    if (equippable) {
        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) addStack(equippable.getEquipment(slot));
    }
    return Array.from(seen.values());
}

export function showGiftMenu(player, onBack) {
    new ActionFormData()
        .title("§l§dGift")
        .body("§7Send ZMC or an item to another player.\n§7They'll need to accept it before it's delivered.\n§7Offline players get it straight in their mail instead.")
        .button("§a§lGift Money", "textures/items/paper.png")
        .button("§6§lGift an Item", "textures/items/paper.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 2) return onBack ? onBack(player) : undefined;
            if (r.selection === 0) return promptGiftMoney(player, onBack);
            if (r.selection === 1) return promptGiftItemPickTarget(player, onBack);
        }).catch(e => console.warn("[Shop] gift menu error: " + e));
}

/* ================= SENDING: MONEY ================= */

function promptGiftMoney(player, onBack) {
    const wallet = getMoney(player);
    if (wallet <= 0) {
        player.sendMessage("§cYou don't have any ZMC to gift.");
        return showGiftMenu(player, onBack);
    }

    pickPlayer(player, onBack, "§l§aGift Money", "§7Choose who to send ZMC to. Offline players get it in their mail.", (target, name) => {
        if (name.toLowerCase() === player.name.toLowerCase()) {
            player.sendMessage("§cYou can't gift money to yourself.");
            return showGiftMenu(player, onBack);
        }
        promptGiftMoneyAmount(player, name, wallet, onBack);
    });
}

function promptGiftMoneyAmount(player, name, wallet, onBack) {
    new ModalFormData()
        .title(`Gift Money to ${name}`)
        .textField(`How much ZMC to send? (you have ${wallet})`, "e.g. 100")
        .textField("Message to include (optional)", "e.g. thanks for the help!")
        .show(player).then(r => {
            if (r.canceled) return showGiftMenu(player, onBack);
            const amount = Math.max(1, Math.min(wallet, parseInt(r.formValues[0]) || 0));
            const message = (r.formValues[1] || "").trim().slice(0, 100);
            startGiftMoney(player, name, amount, message, onBack);
        }).catch(e => console.warn("[Shop] gift money amount error: " + e));
}

function startGiftMoney(player, name, amount, message, onBack) {
    if (!name) {
        player.sendMessage("§cYou need to enter a username.");
        return showGiftMenu(player, onBack);
    }
    if (name.toLowerCase() === player.name.toLowerCase()) {
        player.sendMessage("§cYou can't gift money to yourself.");
        return showGiftMenu(player, onBack);
    }
    if (amount <= 0 || getMoney(player) < amount) {
        player.sendMessage("§cYou don't have that much ZMC anymore.");
        return showGiftMenu(player, onBack);
    }

    const target = findOnlinePlayerByName(name);
    if (!target) {
        // No one to prompt - deliver straight to mailbox like before.
        removeMoney(player, amount);
        recordGiftAndFlagIfSuspicious(player, name, amount);
        queueMoney(name, amount, message ? `Gift from ${player.name}: "${message}"` : `Gift from ${player.name}`);
        player.sendMessage(`§a[Gift] Sent ${amount} ZMC to §f${name}§a. §7(offline - they'll get it on next login)`);
        return showGiftMenu(player, onBack);
    }

    if (pendingGifts.has(target.name)) {
        player.sendMessage(`§c${target.name} already has a pending gift request.`);
        return showGiftMenu(player, onBack);
    }

    // Escrow the money now so the sender can't spend it twice while the
    // recipient is deciding. Counted toward the gift-laundering watch here
    // too - it's the sender committing the funds that matters, not whether
    // the recipient happens to accept.
    removeMoney(player, amount);
    recordGiftAndFlagIfSuspicious(player, target.name, amount);

    sendGiftRequest(player, target, {
        kind: "money",
        amount,
        message
    }, onBack);
}

/* ================= SENDING: ITEM ================= */

function promptGiftItemPickTarget(player, onBack) {
    pickPlayer(player, onBack, "§l§6Gift an Item", "§7Choose who to send an item to. Offline players get it in their mail.", (target, name) => {
        if (name.toLowerCase() === player.name.toLowerCase()) {
            player.sendMessage("§cYou can't gift an item to yourself.");
            return showGiftMenu(player, onBack);
        }
        showGiftItemPicker(player, name, onBack);
    });
}

function showGiftItemPicker(player, name, onBack) {
    const stacks = getGiftableStacks(player);
    if (stacks.length === 0) {
        player.sendMessage("§cYou don't have any items to gift.");
        return showGiftMenu(player, onBack);
    }

    const form = new ActionFormData()
        .title("§lPick an item to gift")
        .body(`§7Gifting to §f${name}`);
    stacks.forEach(s => form.button(`§l${s.name}\n§7x${s.amount}`, "textures/items/paper.png"));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === stacks.length) return showGiftMenu(player, onBack);
        promptGiftItemAmount(player, name, stacks[r.selection], onBack);
    }).catch(e => console.warn("[Shop] gift item picker error: " + e));
}

function promptGiftItemAmount(player, name, stack, onBack) {
    new ModalFormData()
        .title(`Gift ${stack.name}`)
        .textField(`How many? (you have ${stack.amount})`, "e.g. 1")
        .textField("Message to include (optional)", "e.g. found this for you")
        .show(player).then(r => {
            if (r.canceled) return showGiftMenu(player, onBack);
            const amount = Math.max(1, Math.min(stack.amount, parseInt(r.formValues[0]) || 0));
            const message = (r.formValues[1] || "").trim().slice(0, 100);
            startGiftItem(player, name, stack.typeId, stack.name, amount, message, onBack);
        }).catch(e => console.warn("[Shop] gift item amount error: " + e));
}

function startGiftItem(player, name, itemId, displayName, amount, message, onBack) {
    if (amount <= 0 || countItem(player, itemId) < amount) {
        player.sendMessage("§cYou don't have that many anymore.");
        return showGiftMenu(player, onBack);
    }

    const target = findOnlinePlayerByName(name);
    if (!target) {
        removeItem(player, itemId, amount);
        queueItem(name, itemId, amount, message ? `Gift from ${player.name}: "${message}"` : `Gift from ${player.name}`);
        player.sendMessage(`§a[Gift] Sent ${amount}x ${displayName} to §f${name}§a. §7(offline - they'll get it on next login)`);
        return showGiftMenu(player, onBack);
    }

    if (pendingGifts.has(target.name)) {
        player.sendMessage(`§c${target.name} already has a pending gift request.`);
        return showGiftMenu(player, onBack);
    }

    // Escrow the item now so the sender can't gift it twice while the
    // recipient is deciding.
    removeItem(player, itemId, amount);

    sendGiftRequest(player, target, {
        kind: "item",
        itemId,
        displayName,
        amount,
        message
    }, onBack);
}

/* ================= SHARED REQUEST FLOW ================= */

function sendGiftRequest(sender, target, gift, onBack) {
    pendingGifts.set(target.name, {
        fromName: sender.name,
        gift,
        expiresAt: Date.now() + 60000
    });

    const what = gift.kind === "money" ? `${gift.amount} ZMC` : `${gift.amount}x ${gift.displayName}`;
    sender.sendMessage(`§aGift request sent to §f${target.name}§a: ${what}. It expires in 60 seconds.`);
    promptIncomingGift(target, sender.name, gift);

    system.runTimeout(() => {
        const req = pendingGifts.get(target.name);
        if (req && req.fromName === sender.name && req.expiresAt <= Date.now() + 1) {
            pendingGifts.delete(target.name);
            refundGift(sender.name, req.gift);
            sender.sendMessage(`§7Your gift request to ${target.name} timed out and was refunded.`);
            try { target.sendMessage(`§7The gift request from ${sender.name} timed out.`); } catch (e) { /* target may have left */ }
        }
    }, REQUEST_TIMEOUT_TICKS);
}

function promptIncomingGift(target, fromName, gift) {
    const what = gift.kind === "money" ? `${gift.amount} ZMC` : `${gift.amount}x ${gift.displayName}`;
    // Small heads-up first - still lands even if the popup below can't show,
    // and points them at the Mailbox as a fallback way to respond.
    notify(target, `§d✉ ${fromName} wants to gift you ${what}. Respond within 60s (or via Mailbox).`);

    const body = gift.message
        ? `§f${fromName} §7wants to gift you:\n§l${what}\n\n§d"${gift.message}"`
        : `§f${fromName} §7wants to gift you:\n§l${what}`;

    new ActionFormData()
        .title("§l§dGift Request")
        .body(body)
        .button("§a§lAccept")
        .button("§c§lDecline")
        .show(target).then(r => {
            if (r.canceled) return; // menu dismissed without a choice - request stays pending until it times out
            if (r.selection === 0) return resolveGift(target, true);
            if (r.selection === 1) return resolveGift(target, false);
        }).catch(e => console.warn("[Shop] incoming gift prompt error: " + e));
}

// Read-only snapshot for the Mailbox menu - lets a player see (and respond
// to) a pending gift even if the original popup never showed.
export function getPendingGiftFor(playerName) {
    const req = pendingGifts.get(playerName);
    if (!req || req.expiresAt <= Date.now()) return null;
    return req;
}

// Re-shows the normal accept/decline popup from within the Mailbox menu.
export function respondToPendingFromMailbox(player, onBack) {
    const req = getPendingGiftFor(player.name);
    if (!req) {
        player.sendMessage("§7That gift request already expired.");
        return;
    }
    promptIncomingGift(player, req.fromName, req.gift);
}

function refundGift(senderName, gift) {
    const sender = findOnlinePlayerByName(senderName);
    if (gift.kind === "money") {
        if (sender) {
            refundMoney(sender, gift.amount);
        } else {
            queueMoney(senderName, gift.amount, "Refunded gift (declined/expired)", true);
        }
    } else {
        if (sender) {
            giveItemOrMail(sender, gift.itemId, gift.amount, "Refunded gift (declined/expired)");
        } else {
            queueItem(senderName, gift.itemId, gift.amount, "Refunded gift (declined/expired)");
        }
    }
}

function resolveGift(target, accepted) {
    const req = pendingGifts.get(target.name);
    if (!req) return; // already expired or already resolved
    pendingGifts.delete(target.name);

    const sender = findOnlinePlayerByName(req.fromName);
    const what = req.gift.kind === "money" ? `${req.gift.amount} ZMC` : `${req.gift.amount}x ${req.gift.displayName}`;

    if (!accepted) {
        refundGift(req.fromName, req.gift);
        target.sendMessage(`§7Declined the gift from ${req.fromName}. It was refunded to them.`);
        if (sender) sender.sendMessage(`§c${target.name} declined your gift of ${what}. It's been refunded.`);
        return;
    }

    try {
        if (req.gift.kind === "money") {
            addMoney(target, req.gift.amount);
            target.sendMessage(`§a[Gift] You received ${what} from §f${req.fromName}§a!`);
        } else {
            // Inventory-full items are automatically mailed instead of lost -
            // see giveItemOrMail in mailbox.js.
            const { leftover } = giveItemOrMail(target, req.gift.itemId, req.gift.amount, `Gift from ${req.fromName}`);
            if (leftover < req.gift.amount) {
                target.sendMessage(`§a[Gift] You received ${what} from §f${req.fromName}§a!`);
            }
        }
        if (sender) sender.sendMessage(`§a${target.name} accepted your gift of ${what}.`);
    } catch (e) {
        // Bad/invalid item id or similar - fall back to mailbox so the item isn't lost.
        if (req.gift.kind === "item") {
            queueItem(target.name, req.gift.itemId, req.gift.amount, `Gift from ${req.fromName}`);
            target.sendMessage("§e[Gift] Couldn't deliver directly - it'll be waiting in your mail instead.");
        }
        console.warn("[Shop] gift delivery error: " + e);
    }
}

// Clears out any stale entry for a player who just left so a ghost pending
// gift can't block someone from receiving new ones after a relog. Refunds
// the sender since the recipient can no longer respond.
try {
    world.beforeEvents.playerLeave.subscribe(e => {
        const req = pendingGifts.get(e.player.name);
        if (req) {
            pendingGifts.delete(e.player.name);
            refundGift(req.fromName, req.gift);
        }
    });
} catch (err) {
    // Some API versions only expose this as an after-event; non-fatal either way.
}
