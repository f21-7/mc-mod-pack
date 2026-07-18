// TPA (teleport request) system + privacy settings. Pending requests are kept
// in-memory only (a Map) - if the server restarts mid-request that's fine,
// the requester just re-sends it. Privacy status and friend lists persist as
// per-player dynamic properties since those need to survive restarts.

import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { showHomesMenu } from "./homes";
import { canEnterLocation, claimOwnerAt } from "./landClaims";
import { notify } from "./mailbox";
import { pickPlayer } from "./playerPicker";

const STATUS_KEY = "zc_tpa_status";
const FRIENDS_KEY = "zc_friends";
const REQUEST_TIMEOUT_TICKS = 1200; // 60 seconds

export const STATUS = { PUBLIC: "public", FRIENDS: "friends", PRIVATE: "private" };

// requests keyed by target player name -> { fromName, mode, expiresAt }
const pendingRequests = new Map();

function getStatus(player) {
    const raw = player.getDynamicProperty(STATUS_KEY);
    return raw === STATUS.FRIENDS || raw === STATUS.PRIVATE ? raw : STATUS.PUBLIC;
}

function setStatus(player, status) {
    player.setDynamicProperty(STATUS_KEY, status);
}

function loadFriends(player) {
    try {
        const raw = player.getDynamicProperty(FRIENDS_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveFriends(player, friends) {
    try {
        player.setDynamicProperty(FRIENDS_KEY, JSON.stringify(friends));
    } catch (e) {
        console.warn("[Shop] failed to save friends for " + player.name + ": " + e);
    }
}

function findOnlinePlayerByName(name) {
    for (const p of world.getAllPlayers()) {
        if (p.name === name) return p;
    }
    return null;
}

/* ================= PRIVACY / FRIENDS UI ================= */

function showPrivacyMenu(player, onBack) {
    const status = getStatus(player);
    new ActionFormData()
        .title("§l§dTeleport Privacy")
        .body(`§7Current setting: §f${status}\n\n§aPublic §7- anyone can send you requests\n§eFriends Only §7- only your friends list\n§cPrivate §7- auto-deny everyone`)
        .button(status === STATUS.PUBLIC ? "§a§lPublic (current)" : "§aPublic")
        .button(status === STATUS.FRIENDS ? "§e§lFriends Only (current)" : "§eFriends Only")
        .button(status === STATUS.PRIVATE ? "§c§lPrivate (current)" : "§cPrivate")
        .button("§lManage Friends List")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 4) return onBack ? onBack(player) : undefined;
            if (r.selection === 0) { setStatus(player, STATUS.PUBLIC); player.sendMessage("§aTeleport requests: §aPublic"); }
            if (r.selection === 1) { setStatus(player, STATUS.FRIENDS); player.sendMessage("§aTeleport requests: §eFriends Only"); }
            if (r.selection === 2) { setStatus(player, STATUS.PRIVATE); player.sendMessage("§aTeleport requests: §cPrivate"); }
            if (r.selection === 3) return showFriendsMenu(player, onBack);
            showPrivacyMenu(player, onBack);
        }).catch(e => console.warn("[Shop] privacy menu error: " + e));
}

function showFriendsMenu(player, onBack) {
    const friends = loadFriends(player);
    const form = new ActionFormData()
        .title("§lFriends List")
        .body(friends.length === 0 ? "§7You haven't added any friends yet." : "§7Tap a friend to remove them.");
    friends.forEach(name => form.button(`§c✕ ${name}`));
    form.button("§a+ Add Friend");
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === friends.length + 1) return showPrivacyMenu(player, onBack);
        if (r.selection === friends.length) return promptAddFriend(player, onBack);
        const removed = friends.splice(r.selection, 1)[0];
        saveFriends(player, friends);
        player.sendMessage(`§7Removed §f${removed}§7 from your friends list.`);
        showFriendsMenu(player, onBack);
    }).catch(e => console.warn("[Shop] friends menu error: " + e));
}

function promptAddFriend(player, onBack) {
    pickPlayer(player, onBack, "§lAdd Friend", "§7Choose a player to add to your friends list.", (target, name) => {
        if (!name || name === player.name) {
            player.sendMessage("§cEnter a valid player name.");
            return showFriendsMenu(player, onBack);
        }
        const friends = loadFriends(player);
        if (friends.includes(name)) {
            player.sendMessage("§cAlready on your friends list.");
            return showFriendsMenu(player, onBack);
        }
        friends.push(name);
        saveFriends(player, friends);
        player.sendMessage(`§aAdded §f${name}§a to your friends list.`);
        showFriendsMenu(player, onBack);
    });
}

/* ================= SENDING REQUESTS ================= */

function canRequest(requester, target) {
    const status = getStatus(target);
    if (status === STATUS.PRIVATE) return { ok: false, reason: `§c${target.name} isn't accepting teleport requests right now.` };
    if (status === STATUS.FRIENDS) {
        const friends = loadFriends(target);
        if (!friends.includes(requester.name)) {
            return { ok: false, reason: `§c${target.name} is only accepting requests from friends.` };
        }
    }
    return { ok: true };
}

// mode: "to" (requester wants to teleport to target) or "here" (requester wants target to come to them)
function sendRequest(requester, targetName, mode) {
    const target = findOnlinePlayerByName(targetName);
    if (!target) {
        requester.sendMessage("§cThat player isn't online.");
        return;
    }
    if (target.name === requester.name) {
        requester.sendMessage("§cYou can't send a teleport request to yourself.");
        return;
    }

    const check = canRequest(requester, target);
    if (!check.ok) {
        requester.sendMessage(check.reason);
        return;
    }

    const existing = pendingRequests.get(target.name);
    if (existing && existing.expiresAt > Date.now()) {
        requester.sendMessage(`§c${target.name} already has a pending teleport request.`);
        return;
    }

    pendingRequests.set(target.name, {
        fromName: requester.name,
        mode,
        expiresAt: Date.now() + 60000
    });

    requester.sendMessage(`§aTeleport request sent to §f${target.name}§a. It expires in 60 seconds.`);
    promptIncomingRequest(target, requester.name, mode);

    system.runTimeout(() => {
        const req = pendingRequests.get(target.name);
        if (req && req.fromName === requester.name && req.expiresAt <= Date.now() + 1) {
            pendingRequests.delete(target.name);
            requester.sendMessage(`§7Your teleport request to ${target.name} timed out.`);
            try { target.sendMessage(`§7The teleport request from ${requester.name} timed out.`); } catch (e) { /* target may have left */ }
        }
    }, REQUEST_TIMEOUT_TICKS);
}

function promptIncomingRequest(target, fromName, mode) {
    const verb = mode === "here" ? `wants you to teleport to them` : `wants to teleport to you`;
    // Small heads-up first - this still lands even if the popup below can't
    // show (e.g. their inventory was open), and it's what points them at the
    // Mailbox as a fallback way to respond.
    notify(target, `§b✉ ${fromName} ${verb}. Respond within 60s (or via Mailbox).`);
    new ActionFormData()
        .title("§l§bTeleport Request")
        .body(`§f${fromName} §7${verb}.`)
        .button("§a§lAccept")
        .button("§c§lDeny")
        .show(target).then(r => {
            if (r.canceled) return; // menu dismissed without a choice - request stays pending until it times out
            if (r.selection === 0) return resolveRequest(target, true);
            if (r.selection === 1) return resolveRequest(target, false);
        }).catch(e => console.warn("[Shop] incoming request prompt error: " + e));
}

// Read-only snapshot for the Mailbox menu - lets a player see (and respond
// to) a pending request even if the original popup never showed.
export function getPendingRequestFor(playerName) {
    const req = pendingRequests.get(playerName);
    if (!req || req.expiresAt <= Date.now()) return null;
    return req;
}

// Re-shows the normal accept/deny popup from within the Mailbox menu.
export function respondToPendingFromMailbox(player, onBack) {
    const req = getPendingRequestFor(player.name);
    if (!req) {
        player.sendMessage("§7That teleport request already expired.");
        return;
    }
    promptIncomingRequest(player, req.fromName, req.mode);
}

function resolveRequest(target, accepted) {
    const req = pendingRequests.get(target.name);
    if (!req) return; // already expired or already resolved
    pendingRequests.delete(target.name);

    const requester = findOnlinePlayerByName(req.fromName);
    if (!requester) {
        target.sendMessage("§7That player already left.");
        return;
    }

    if (!accepted) {
        target.sendMessage(`§7Denied ${requester.name}'s teleport request.`);
        requester.sendMessage(`§c${target.name} denied your teleport request.`);
        return;
    }

    try {
        if (req.mode === "here") {
            const dimensionId = requester.dimension.id;
            if (!canEnterLocation(target, dimensionId, requester.location)) {
                const owner = claimOwnerAt(dimensionId, requester.location);
                target.sendMessage(`§cCan't teleport there - you'd land inside ${owner ? "§f" + owner + "§c's" : "a"} claim you're not trusted on.`);
                requester.sendMessage(`§c${target.name} couldn't be brought here - you're standing in a claim they don't have access to.`);
                return;
            }
            target.teleport(requester.location, { dimension: requester.dimension });
            target.sendMessage(`§aTeleported to ${requester.name}.`);
            requester.sendMessage(`§aBrought §f${target.name}§a to you.`);
        } else {
            const dimensionId = target.dimension.id;
            if (!canEnterLocation(requester, dimensionId, target.location)) {
                const owner = claimOwnerAt(dimensionId, target.location);
                requester.sendMessage(`§cCan't teleport there - that's inside ${owner ? "§f" + owner + "§c's" : "a"} claim you're not trusted on.`);
                target.sendMessage(`§c${requester.name} couldn't teleport to you - you're standing in a claim they don't have access to.`);
                return;
            }
            requester.teleport(target.location, { dimension: target.dimension });
            target.sendMessage(`§aTeleported ${requester.name} to you.`);
            requester.sendMessage(`§aTeleported to §f${target.name}§a.`);
        }
    } catch (e) {
        requester.sendMessage("§cTeleport failed - try again.");
        console.warn("[Shop] tpa teleport error: " + e);
    }
}

/* ================= REQUEST MENU ================= */

function showRequestMenu(player, mode, onBack) {
    const others = world.getAllPlayers().filter(p => p.name !== player.name);
    if (others.length === 0) {
        player.sendMessage("§7No other players are online right now.");
        return showTpaMenu(player, onBack);
    }

    const form = new ActionFormData()
        .title(mode === "here" ? "§lRequest: Bring Player Here" : "§lRequest: Teleport To Player")
        .body("§7Select a player.");
    others.forEach(p => form.button(p.name));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === others.length) return showTpaMenu(player, onBack);
        sendRequest(player, others[r.selection].name, mode);
    }).catch(e => console.warn("[Shop] request menu error: " + e));
}

export function showTpaMenu(player, onBack) {
    new ActionFormData()
        .title("§l§bTeleport")
        .button("§a§lTeleport To Player", "textures/items/ender_pearl.png")
        .button("§e§lBring Player Here", "textures/blocks/tnt_side.png")
        .button("§2§lHomes", "textures/items/compass_item.png")
        .button("§d§lPrivacy Settings", "textures/ui/gear")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 4) return onBack ? onBack(player) : undefined;
            if (r.selection === 0) return showRequestMenu(player, "to", onBack);
            if (r.selection === 1) return showRequestMenu(player, "here", onBack);
            if (r.selection === 2) return showHomesMenu(player, p => showTpaMenu(p, onBack));
            if (r.selection === 3) return showPrivacyMenu(player, onBack);
        }).catch(e => console.warn("[Shop] tpa menu error: " + e));
}

// Clears out any stale entry for a player who just left so a ghost pending
// request can't block someone from receiving new ones after a relog.
try {
    world.beforeEvents.playerLeave.subscribe(e => {
        pendingRequests.delete(e.player.name);
    });
} catch (err) {
    // Some API versions only expose this as an after-event; non-fatal either way.
}
