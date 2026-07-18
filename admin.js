// Admin moderation tools. Gated behind the "zc_admin" tag. Names listed in
// HARDCODED_ADMINS are auto-granted the tag on join via script (this does
// NOT require cheats/commands to be enabled - only the /tag command does).
// Server owners can still grant access to other players with:
//   /tag <player> add zc_admin   (requires cheats on)

import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData, MessageFormData } from "@minecraft/server-ui";
import { getMoneyObjective, findParticipantByName, getMoney, setMoney } from "./money";
import { getRecentTransactions, getRecentBigTransactions, logTransaction } from "./transactionLog";
import { queueItem } from "./mailbox";
import { getEquippable, EQUIPMENT_SLOTS_TO_CHECK } from "./inventoryUtils";
import { getLevel, setLevel, getMaxLevel } from "./leveling";
import {
    EVENT_TYPE_LIST,
    getActiveEventSummary,
    isAutoEventsEnabled,
    setAutoEventsEnabled,
    forceStartEvent,
    forceEndActiveEvent,
    getEventConfig,
    saveEventConfigValue,
} from "./randomEvents";
import { getEventHistory, getEventStats } from "./eventTracking";
import { getActiveArenaMatches, forceEndArenaMatch } from "./pvpArena";
import {
    COURSES,
    getLeaderboardEntries,
    adminClearCourseLeaderboard,
    adminRemoveLeaderboardEntry,
    formatTime,
} from "./parkour";
import {
    getBanList,
    banPlayer,
    unbanPlayer,
    kickPlayer,
    freezePlayer,
    unfreezePlayer,
    getFrozenOnlinePlayers,
} from "./moderation";
import { findOnlinePlayerByName, pickPlayer } from "./playerPicker";

export const ADMIN_TAG = "zc_admin";

// Player names that are always treated as admin, no /tag command required.
// Add more gamertags here if needed - matching is case-insensitive so a
// mismatch in capitalization can't silently lock someone out.
const HARDCODED_ADMINS = ["f21fr"];

function isHardcodedAdmin(player) {
    return HARDCODED_ADMINS.some(name => name.toLowerCase() === player.name.toLowerCase());
}

export function isAdmin(player) {
    try {
        if (isHardcodedAdmin(player)) return true;
        return player.hasTag(ADMIN_TAG);
    } catch (e) {
        return false;
    }
}

// Silently grant the zc_admin tag to hardcoded admins when they spawn, so
// the tag is present even for code paths that check the tag directly.
world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
    if (!initialSpawn) return;
    try {
        if (isHardcodedAdmin(player) && !player.hasTag(ADMIN_TAG)) {
            player.addTag(ADMIN_TAG);
        }
    } catch (e) {
        console.warn("[Shop] failed to auto-grant admin tag: " + e);
    }
});

// Offers hardcoded admins/owner a one-tap way into Creative every time they
// join - script-run commands work regardless of whether "Activate Cheats"
// is on for the world, so this doesn't require cheats to be enabled.
try {
    world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
        if (!initialSpawn) return;
        if (!isHardcodedAdmin(player)) return;
        system.runTimeout(() => {
            try {
                new MessageFormData()
                    .title("§l§bOwner Tools")
                    .body("§7Switch to Creative mode?")
                    .button1("§aYes, go Creative")
                    .button2("§7No, stay as-is")
                    .show(player)
                    .then(r => {
                        if (r.canceled) return;
                        if (r.selection === 0) {
                            try {
                                player.runCommand("gamemode creative");
                                player.sendMessage("§aSwitched to Creative mode.");
                            } catch (e) {
                                console.warn("[Shop] creative gamemode command failed: " + e);
                                player.sendMessage("§cCouldn't switch gamemode - see console.");
                            }
                        }
                    })
                    .catch(e => console.warn("[Shop] creative popup error: " + e));
            } catch (e) {
                console.warn("[Shop] creative popup error: " + e);
            }
        }, 20);
    });
} catch (e) {
    console.warn("[Shop] creative popup hook failed to register: " + e);
}

/* ================= VANISH ================= */
// Tag-based so it persists across relogs/respawns without any extra dynamic
// property bookkeeping - just add/remove VANISH_TAG and keep invisibility
// topped up. Self-only (an admin hides themselves), not applied to other
// players.
const VANISH_TAG = "zc_vanished";
const VANISH_EFFECT_DURATION = 20 * 60 * 20; // 20 minutes of ticks, refreshed well before it runs out

export function isVanished(player) {
    try {
        return player.hasTag(VANISH_TAG);
    } catch (e) {
        return false;
    }
}

function applyVanishEffect(player) {
    try {
        player.addEffect("invisibility", VANISH_EFFECT_DURATION, { amplifier: 0, showParticles: false });
    } catch (e) {
        // non-fatal - the upkeep interval will retry
    }
}

export function setVanish(player, on) {
    try {
        if (on) {
            player.addTag(VANISH_TAG);
            applyVanishEffect(player);
        } else {
            player.removeTag(VANISH_TAG);
            try { player.removeEffect("invisibility"); } catch (e) {}
        }
    } catch (e) {
        console.warn("[Shop] setVanish failed for " + player.name + ": " + e);
    }
}

// Invisibility effects expire; this keeps any vanished admin topped up
// without needing to remember to re-toggle. Also covers the "just
// respawned/rejoined mid-vanish" case, since the tag itself survives that.
system.runInterval(() => {
    for (const p of world.getAllPlayers()) {
        try {
            if (isVanished(p)) applyVanishEffect(p);
        } catch (e) {
            // one player's bad state shouldn't stop the sweep
        }
    }
}, 1200); // every 60s, well inside the 20-minute effect duration

world.afterEvents.playerSpawn.subscribe(({ player }) => {
    try {
        if (isVanished(player)) applyVanishEffect(player);
    } catch (e) {
        // non-fatal
    }
});

// pickPlayer/findOnlinePlayerByName now live in ./playerPicker (shared with
// gift.js, tpa.js, landClaims.js, invshop.js) so every player-targeting menu
// across the pack looks and behaves the same way. Every picker call below
// passes includeSelf: true so admins can target themselves too (e.g. giving
// themselves an item, adjusting their own balance, healing themselves)
// without having to type their own name manually.

/* ================= MAIN MENU ================= */

export function showAdminMenu(player, onBack) {
    if (!isAdmin(player)) {
        player.sendMessage("§cYou don't have permission to use admin tools.");
        return onBack ? onBack(player) : undefined;
    }

    new ActionFormData()
        .title("§l§4Admin Tools")
        .button("§lPlayer Management", "textures/items/diamond_sword")
        .button("§lEconomy Tools", "textures/items/gold_ingot.png")
        .button("§lServer Controls", "textures/items/clock_item.png")
        .button("§lMinigame Controls", "textures/blocks/tnt_side.png")
        .button("§lModeration", "textures/items/iron_sword")
        .button(isVanished(player) ? "§bVanish §a(ON - tap to un-vanish)" : "§bVanish §7(OFF - tap to vanish)", "textures/ui/permissions_op_crown.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 6) return onBack ? onBack(player) : undefined;
            if (r.selection === 0) return showAdminPlayerMenu(player, onBack);
            if (r.selection === 1) return showAdminEconomyMenu(player, onBack);
            if (r.selection === 2) return showAdminServerMenu(player, onBack);
            if (r.selection === 3) return showAdminMinigameMenu(player, onBack);
            if (r.selection === 4) return showAdminModerationMenu(player, onBack);
            if (r.selection === 5) {
                const nowOn = !isVanished(player);
                setVanish(player, nowOn);
                player.sendMessage(nowOn ? "§aYou are now vanished." : "§7You are no longer vanished.");
                return showAdminMenu(player, onBack);
            }
        }).catch(e => console.warn("[Shop] admin menu error: " + e));
}

/* ================= ADMIN CATEGORY SUBMENUS ================= //
 * These group the old single 18-button hub into themed screens. Every leaf
 * screen below (showBalanceSearch, showEventControl, etc.) is unchanged and
 * still takes the same (player, onBack) it always did - onBack there is
 * whatever was passed all the way in from outside Admin Tools (e.g. the
 * Shop menu), which is also what those screens fall back to once *they're*
 * done, same as before this reorganization. */

function showAdminPlayerMenu(player, onBack) {
    new ActionFormData()
        .title("§l§4Player Management")
        .button("§lAdjust Player Balance", "textures/items/gold_ingot.png")
        .button("§lGive Item", "textures/items/emerald.png")
        .button("§lSet Player Level", "textures/blocks/beacon.png")
        .button("§lChange Gamemode", "textures/ui/creative_icon.png")
        .button("§lQuick Heal / Feed", "textures/items/apple_golden.png")
        .button("§lInspect Inventory", "textures/items/spyglass.png")
        .button("§lClear Inventory", "textures/ui/cancel")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 7) return showAdminMenu(player, onBack);
            if (r.selection === 0) return showBalanceSearch(player, onBack);
            if (r.selection === 1) return showGiveItemSearch(player, onBack);
            if (r.selection === 2) return showSetLevelSearch(player, onBack);
            if (r.selection === 3) return showGamemodeSearch(player, onBack);
            if (r.selection === 4) return showHealFeedSearch(player, onBack);
            if (r.selection === 5) return showInspectInventorySearch(player, onBack);
            if (r.selection === 6) return showClearInventorySearch(player, onBack);
        }).catch(e => console.warn("[Shop] admin player menu error: " + e));
}

function showAdminEconomyMenu(player, onBack) {
    new ActionFormData()
        .title("§l§4Economy Tools")
        .button("§lManage Player Shop Listings", "textures/ui/icon_recipe_item")
        .button("§lTransaction Log", "textures/items/spyglass.png")
        .button("§lBig Trades Log §7(5k+)", "textures/items/nether_star.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 3) return showAdminMenu(player, onBack);
            if (r.selection === 0) return showListingModeration(player, onBack);
            if (r.selection === 1) return showTransactionLog(player, onBack);
            if (r.selection === 2) return showBigTransactionLog(player, onBack);
        }).catch(e => console.warn("[Shop] admin economy menu error: " + e));
}

function showAdminServerMenu(player, onBack) {
    new ActionFormData()
        .title("§l§4Server Controls")
        .button("§lBroadcast Message", "textures/blocks/bell_top.png")
        .button("§lWeather && Time Control", "textures/items/clock_item.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 2) return showAdminMenu(player, onBack);
            if (r.selection === 0) return showBroadcast(player, onBack);
            if (r.selection === 1) return showWeatherTimeControl(player, onBack);
        }).catch(e => console.warn("[Shop] admin server menu error: " + e));
}

function showAdminMinigameMenu(player, onBack) {
    new ActionFormData()
        .title("§l§4Minigame Controls")
        .button("§lEvent Control", "textures/blocks/tnt_side.png")
        .button("§lPvP Arena Control", "textures/items/diamond_sword")
        .button("§lParkour Control", "textures/items/diamond_boots")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 3) return showAdminMenu(player, onBack);
            if (r.selection === 0) return showEventControl(player, onBack);
            if (r.selection === 1) return showPvpArenaControl(player, onBack);
            if (r.selection === 2) return showParkourControl(player, onBack);
        }).catch(e => console.warn("[Shop] admin minigame menu error: " + e));
}

function showAdminModerationMenu(player, onBack) {
    new ActionFormData()
        .title("§l§4Moderation")
        .button("§lManage Admins", "textures/entity/shield.png")
        .button("§lModeration (Ban/Kick/Freeze)", "textures/items/iron_sword")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 2) return showAdminMenu(player, onBack);
            if (r.selection === 0) return showManageAdmins(player, onBack);
            if (r.selection === 1) return showModerationMenu(player, onBack);
        }).catch(e => console.warn("[Shop] admin moderation menu error: " + e));
}

/* ================= BALANCE ADJUSTMENT ================= */

function showBalanceSearch(player, onBack) {
    pickPlayer(player, onBack, "§l§eAdjust Balance", null, (target, name) => {
        // Prefer the live balance for an online player (getMoney safely
        // defaults to 0 even if they've never earned anything yet, instead
        // of requiring a pre-existing scoreboard record like before).
        if (target) {
            return showBalanceEditor(player, onBack, target, name, getMoney(target));
        }
        // Offline: fall back to whatever the scoreboard has on record.
        const obj = getMoneyObjective();
        const identity = findParticipantByName(obj, name);
        if (!identity) {
            player.sendMessage(`§cNo record found for "${name}". They may need to join the server at least once first.`);
            return showAdminMenu(player, onBack);
        }
        showBalanceEditor(player, onBack, null, name, obj.getScore(identity) ?? 0);
    }, { includeSelf: true });
}

function showBalanceEditor(player, onBack, targetPlayer, targetName, currentBalance) {
    new ModalFormData()
        .title(`Adjust: ${targetName}`)
        .textField(`Current balance: ${currentBalance}. New balance:`, String(currentBalance))
        .show(player).then(r => {
            if (r.canceled) return showAdminMenu(player, onBack);
            const newBalance = parseInt(r.formValues[0]);
            if (!Number.isFinite(newBalance) || newBalance < 0) {
                player.sendMessage("§cEnter a valid non-negative number.");
                return showAdminMenu(player, onBack);
            }
            const diff = newBalance - currentBalance;

            if (targetPlayer) {
                setMoney(targetPlayer, newBalance);
                try { targetPlayer.sendMessage(`§e[Admin] Your balance was adjusted to ${newBalance} ZMC.`); } catch (e) {}
            } else {
                const obj = getMoneyObjective();
                const identity = findParticipantByName(obj, targetName);
                if (!identity) {
                    player.sendMessage("§cThat player's record disappeared, try again.");
                    return showAdminMenu(player, onBack);
                }
                obj.setScore(identity, newBalance);
            }

            logTransaction("admin", player.name, `set ${targetName}'s balance ${currentBalance} -> ${newBalance}`, Math.abs(diff));
            player.sendMessage(`§aSet ${targetName}'s balance to §6${newBalance} ZMC§a.`);
            showAdminMenu(player, onBack);
        }).catch(e => console.warn("[Shop] balance editor error: " + e));
}

/* ================= GIVE ITEM ================= */

function canCreateItem(itemId) {
    try {
        new ItemStack(itemId, 1);
        return true;
    } catch (e) {
        return false;
    }
}

function showGiveItemSearch(player, onBack) {
    pickPlayer(player, onBack, "§l§aGive Item", null, (target, name) => {
        showGiveItemForm(player, onBack, target, name);
    }, { includeSelf: true });
}

function showGiveItemForm(player, onBack, targetPlayer, targetName) {
    new ModalFormData()
        .title(`Give Item to ${targetName}`)
        .textField("Item id (e.g. minecraft:diamond)", "minecraft:diamond")
        .textField("Amount", "1")
        .show(player).then(r => {
            if (r.canceled) return showAdminMenu(player, onBack);
            const itemId = (r.formValues[0] || "").trim();
            const amount = parseInt(r.formValues[1]);
            if (!itemId || !canCreateItem(itemId)) {
                player.sendMessage(`§cUnknown item id: "${itemId}". Double check the spelling (e.g. minecraft:diamond).`);
                return showAdminMenu(player, onBack);
            }
            if (!Number.isFinite(amount) || amount <= 0) {
                player.sendMessage("§cEnter a valid positive amount.");
                return showAdminMenu(player, onBack);
            }

            if (targetPlayer) {
                try {
                    const inv = targetPlayer.getComponent("minecraft:inventory").container;
                    const max = new ItemStack(itemId, 1).maxAmount;
                    let remaining = amount;
                    while (remaining > 0) {
                        const add = Math.min(max, remaining);
                        inv.addItem(new ItemStack(itemId, add));
                        remaining -= add;
                    }
                    targetPlayer.sendMessage(`§e[Admin] You received ${amount}x ${itemId}.`);
                } catch (e) {
                    queueItem(targetName, itemId, amount, "Admin gift");
                }
            } else {
                queueItem(targetName, itemId, amount, "Admin gift");
            }

            logTransaction("admin", player.name, `gave ${amount}x ${itemId} to ${targetName}`, 0);
            player.sendMessage(`§aGave ${amount}x ${itemId} to ${targetName}.`);
            showAdminMenu(player, onBack);
        }).catch(e => console.warn("[Shop] give item error: " + e));
}

/* ================= TELEPORT ================= */

export function showTeleportMenu(player, onBack) {
    pickPlayer(player, onBack, "§l§bTeleport", "§7Choose a player, then whether to teleport to them or bring them to you.", (target, name) => {
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showAdminMenu(player, onBack);
        }
        new ActionFormData()
            .title(`Teleport: ${name}`)
            .button("§lTeleport To Them")
            .button("§lBring Them To Me")
            .button("§lCancel")
            .show(player).then(r => {
                if (r.canceled || r.selection === 2) return showAdminMenu(player, onBack);
                try {
                    if (r.selection === 0) {
                        player.teleport(target.location, { dimension: target.dimension });
                        player.sendMessage(`§aTeleported to ${name}.`);
                    } else {
                        target.teleport(player.location, { dimension: player.dimension });
                        target.sendMessage(`§e[Admin] You were teleported to ${player.name}.`);
                        player.sendMessage(`§aBrought ${name} to you.`);
                    }
                } catch (e) {
                    player.sendMessage("§cTeleport failed - try again.");
                }
                showAdminMenu(player, onBack);
            }).catch(e => console.warn("[Shop] teleport menu error: " + e));
    }, { includeSelf: true });
}

/* ================= INSPECT INVENTORY ================= */
// Read-only. Online players only - there's no way to peek at an offline
// player's container through the scripting API.

function showInspectInventorySearch(player, onBack) {
    pickPlayer(player, onBack, "§lInspect Inventory", "§7Select a player.", (target, name) => {
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showAdminMenu(player, onBack);
        }
        showInspectInventoryView(player, onBack, target);
    }, { includeSelf: true, allowManualEntry: false });
}

function showInspectInventoryView(player, onBack, target) {
    let body = "";
    try {
        const inv = target.getComponent("minecraft:inventory").container;
        const lines = [];
        for (let i = 0; i < inv.size; i++) {
            const stack = inv.getItem(i);
            if (stack) lines.push(`§f${stack.amount}x ${stack.typeId}`);
        }
        body += lines.length ? `§7Inventory (${lines.length} stack(s)):\n` + lines.join("\n") : "§7Inventory is empty.\n";

        const equippable = getEquippable(target);
        if (equippable) {
            const equipLines = [];
            for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
                const stack = equippable.getEquipment(slot);
                if (stack) equipLines.push(`§f${stack.amount}x ${stack.typeId} §7(${slot})`);
            }
            body += equipLines.length ? `\n\n§7Worn/held:\n` + equipLines.join("\n") : "\n\n§7Nothing worn or in offhand.";
        }
    } catch (e) {
        body = "§cCouldn't read that player's inventory - they may have disconnected.";
    }

    new ActionFormData()
        .title(`§lInventory: ${target.name}`)
        .body(body)
        .button("§lBack")
        .show(player).then(r => { if (!r.canceled) showAdminMenu(player, onBack); })
        .catch(e => console.warn("[Shop] inspect inventory view error: " + e));
}

/* ================= CLEAR INVENTORY ================= */

function showClearInventorySearch(player, onBack) {
    pickPlayer(player, onBack, "§lClear Inventory", "§7Select a player.", (target, name) => {
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showAdminMenu(player, onBack);
        }
        new MessageFormData()
            .title("§cConfirm Clear Inventory")
            .body(`§7This will permanently delete everything in §f${target.name}'s§7 inventory (armor/offhand included). This can't be undone.`)
            .button1("§cClear It")
            .button2("§7Cancel")
            .show(player).then(mr => {
                if (mr.canceled || mr.selection === 1) return showAdminMenu(player, onBack);
                try {
                    const inv = target.getComponent("minecraft:inventory").container;
                    for (let i = 0; i < inv.size; i++) inv.setItem(i, undefined);
                    const equippable = getEquippable(target);
                    if (equippable) {
                        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
                            try { equippable.setEquipment(slot, undefined); } catch (e) {}
                        }
                    }
                    target.sendMessage("§e[Admin] Your inventory was cleared.");
                    logTransaction("admin", player.name, `cleared ${target.name}'s inventory`, 0);
                    player.sendMessage(`§aCleared §f${target.name}'s§a inventory.`);
                } catch (e) {
                    player.sendMessage("§cCouldn't clear that inventory - they may have disconnected.");
                }
                showAdminMenu(player, onBack);
            }).catch(e => console.warn("[Shop] clear inventory confirm error: " + e));
    }, { includeSelf: true, allowManualEntry: false });
}

/* ================= SET PLAYER LEVEL ================= */

function showSetLevelSearch(player, onBack) {
    pickPlayer(player, onBack, "§l§bSet Player Level", null, (target, name) => {
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now - they need to be online to set their level.`);
            return showAdminMenu(player, onBack);
        }
        const currentLevel = getLevel(target);
        new ModalFormData()
            .title(`Set Level: ${name}`)
            .textField(`Current level: ${currentLevel} (max ${getMaxLevel()}). New level:`, String(currentLevel))
            .show(player).then(r => {
                if (r.canceled) return showAdminMenu(player, onBack);
                const newLevel = parseInt(r.formValues[0]);
                if (!Number.isFinite(newLevel) || newLevel < 0 || newLevel > getMaxLevel()) {
                    player.sendMessage(`§cEnter a valid level from 0 to ${getMaxLevel()}.`);
                    return showAdminMenu(player, onBack);
                }
                setLevel(target, newLevel);
                logTransaction("admin", player.name, `set ${name}'s level ${currentLevel} -> ${newLevel}`, 0);
                target.sendMessage(`§e[Admin] Your level was set to ${newLevel}.`);
                player.sendMessage(`§aSet §f${name}'s§a level to §b${newLevel}§a.`);
                showAdminMenu(player, onBack);
            }).catch(e => console.warn("[Shop] set level error: " + e));
    }, { includeSelf: true });
}

/* ================= GAMEMODE ================= */

const GAMEMODES = ["survival", "creative", "adventure", "spectator"];

function showGamemodeSearch(player, onBack) {
    pickPlayer(player, onBack, "§l§dChange Gamemode", "§7Choose a player.", (target, name) => {
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showAdminMenu(player, onBack);
        }
        const form = new ActionFormData().title(`Gamemode: ${name}`);
        GAMEMODES.forEach(gm => form.button(gm[0].toUpperCase() + gm.slice(1)));
        form.button("§lCancel");

        form.show(player).then(r => {
            if (r.canceled || r.selection === GAMEMODES.length) return showAdminMenu(player, onBack);
            const gamemode = GAMEMODES[r.selection];
            try {
                target.runCommand(`gamemode ${gamemode}`);
                logTransaction("admin", player.name, `set ${name}'s gamemode to ${gamemode}`, 0);
                if (target !== player) target.sendMessage(`§e[Admin] Your gamemode was set to ${gamemode}.`);
                player.sendMessage(`§aSet §f${name}'s§a gamemode to §d${gamemode}§a.`);
            } catch (e) {
                player.sendMessage("§cCouldn't change gamemode - see console.");
            }
            showAdminMenu(player, onBack);
        }).catch(e => console.warn("[Shop] gamemode menu error: " + e));
    }, { includeSelf: true });
}

/* ================= WEATHER & TIME CONTROL ================= */
// Global (world-level), not per-player - weather and time of day aren't
// scoped to individual players in Bedrock.

const WEATHER_OPTIONS = [
    { label: "§bClear", command: "weather clear" },
    { label: "§9Rain", command: "weather rain" },
    { label: "§8Thunder", command: "weather thunder" },
];
const TIME_OPTIONS = [
    { label: "§eDay", command: "time set day" },
    { label: "§6Noon", command: "time set noon" },
    { label: "§7Night", command: "time set night" },
    { label: "§8Midnight", command: "time set midnight" },
];

function showWeatherTimeControl(player, onBack) {
    const form = new ActionFormData()
        .title("§lWeather && Time Control")
        .body("§7Applies to the whole world, not just you.");
    WEATHER_OPTIONS.forEach(o => form.button(`§lWeather: ${o.label}`));
    TIME_OPTIONS.forEach(o => form.button(`§lTime: ${o.label}`));
    form.button("§lBack");

    form.show(player).then(r => {
        const backIndex = WEATHER_OPTIONS.length + TIME_OPTIONS.length;
        if (r.canceled || r.selection === backIndex) return showAdminMenu(player, onBack);
        const all = [...WEATHER_OPTIONS, ...TIME_OPTIONS];
        const picked = all[r.selection];
        try {
            world.getDimension("minecraft:overworld").runCommand(picked.command);
            logTransaction("admin", player.name, `ran world command: ${picked.command}`, 0);
            player.sendMessage(`§aDone: §f${picked.command}§a.`);
        } catch (e) {
            player.sendMessage("§cCommand failed - see console.");
        }
        showWeatherTimeControl(player, onBack);
    }).catch(e => console.warn("[Shop] weather/time control error: " + e));
}

/* ================= QUICK HEAL / FEED ================= */

function showHealFeedSearch(player, onBack) {
    pickPlayer(player, onBack, "§l§cQuick Heal / Feed", "§7Choose a player to fully heal and/or feed.", (target, name) => {
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showAdminMenu(player, onBack);
        }
        new ActionFormData()
            .title(`Heal / Feed: ${name}`)
            .button("§cHeal Only")
            .button("§6Feed Only")
            .button("§aHeal && Feed")
            .button("§lCancel")
            .show(player).then(r => {
                if (r.canceled || r.selection === 3) return showAdminMenu(player, onBack);
                const doHeal = r.selection === 0 || r.selection === 2;
                const doFeed = r.selection === 1 || r.selection === 2;
                try {
                    if (doHeal) {
                        const health = target.getComponent("minecraft:health");
                        if (health) health.setCurrentValue(health.effectiveMax);
                    }
                    if (doFeed) {
                        // No direct hunger component on Player - saturation
                        // effect at a high amplifier tops the food bar back
                        // up almost instantly. Short duration since it's
                        // only needed for a tick or two.
                        target.runCommand("effect @s saturation 5 255 true");
                    }
                    const what = doHeal && doFeed ? "healed and fed" : doHeal ? "healed" : "fed";
                    logTransaction("admin", player.name, `${what} ${name}`, 0);
                    if (target !== player) target.sendMessage(`§e[Admin] You were ${what}.`);
                    player.sendMessage(`§aDone - §f${name}§a was ${what}.`);
                } catch (e) {
                    player.sendMessage("§cSomething went wrong - they may have disconnected.");
                }
                showAdminMenu(player, onBack);
            }).catch(e => console.warn("[Shop] heal/feed error: " + e));
    }, { includeSelf: true });
}

/* ================= MANAGE ADMINS ================= */

function showManageAdmins(player, onBack) {
    const online = world.getAllPlayers();
    const form = new ActionFormData()
        .title("§l§4Manage Admins")
        .body("§7Tap a player to grant or revoke admin tools access.\n§7(Hardcoded admins can't be revoked here.)");
    online.forEach(p => {
        const tag = isHardcodedAdmin(p) ? "§7(built-in admin)" : (p.hasTag(ADMIN_TAG) ? "§a(admin)" : "§8(not admin)");
        const label = p === player ? `${p.name} §7(you)` : p.name;
        form.button(`${label}\n${tag}`);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === online.length) return showAdminMenu(player, onBack);
        const target = online[r.selection];
        if (isHardcodedAdmin(target)) {
            player.sendMessage(`§c${target.name} is a built-in admin and can't be changed here.`);
            return showManageAdmins(player, onBack);
        }
        confirmToggleAdmin(player, onBack, target);
    }).catch(e => console.warn("[Shop] manage admins error: " + e));
}

// Granting/revoking admin tools access is one of the highest-stakes actions
// in this whole menu (a wrong tap hands out full admin, or strips it from
// someone mid-moderation) so it gets its own confirmation step instead of
// changing on the first tap like everything else in Manage Admins.
function confirmToggleAdmin(player, onBack, target) {
    const granting = !target.hasTag(ADMIN_TAG);
    const verb = granting ? "Grant" : "Revoke";
    new ActionFormData()
        .title(`§l${verb} Admin Access`)
        .body(granting
            ? `Give §f${target.name}§r full access to Admin Tools?\n\n§7This includes balance edits, item giving, teleporting, broadcasting, and managing other admins.`
            : `Remove §f${target.name}§r's access to Admin Tools?`)
        .button(`§l${granting ? "§aGrant" : "§cRevoke"}`)
        .button("§lCancel")
        .show(player).then(r => {
            if (r.canceled || r.selection === 1) return showManageAdmins(player, onBack);
            try {
                if (target.hasTag(ADMIN_TAG)) {
                    target.removeTag(ADMIN_TAG);
                    player.sendMessage(`§aRevoked admin tools access from ${target.name}.`);
                    target.sendMessage("§e[Admin] Your admin tools access was revoked.");
                } else {
                    target.addTag(ADMIN_TAG);
                    player.sendMessage(`§aGranted admin tools access to ${target.name}.`);
                    target.sendMessage("§e[Admin] You were granted admin tools access.");
                }
                logTransaction("admin", player.name, `toggled admin access for ${target.name}`, 0);
            } catch (e) {
                player.sendMessage("§cSomething went wrong changing that player's admin access.");
            }
            showManageAdmins(player, onBack);
        }).catch(e => console.warn("[Shop] confirm toggle admin error: " + e));
}

/* ================= BROADCAST ================= */

function showBroadcast(player, onBack) {
    new ModalFormData()
        .title("Broadcast Message")
        .textField("Message to send to everyone online", "")
        .show(player).then(r => {
            if (r.canceled) return showAdminMenu(player, onBack);
            const text = (r.formValues[0] || "").trim();
            if (!text) return showAdminMenu(player, onBack);
            try {
                world.sendMessage(`§c[Announcement] §f${text}`);
            } catch (e) {
                player.sendMessage("§cBroadcast failed - try again.");
                return showAdminMenu(player, onBack);
            }
            logTransaction("admin", player.name, `broadcast: ${text}`, 0);
            player.sendMessage("§aBroadcast sent.");
            showAdminMenu(player, onBack);
        }).catch(e => console.warn("[Shop] broadcast error: " + e));
}

/* ================= LISTING MODERATION ================= */
// Player-shop listing moderation. Imported lazily inside the function bodies
// to avoid a circular import at module load time (playerShops.js doesn't
// import admin.js).

function loadListings() {
    try {
        const raw = world.getDynamicProperty("zc_player_shops");
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveListings(list) {
    try {
        world.setDynamicProperty("zc_player_shops", JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] admin failed to save shop listings: " + e);
    }
}

function showListingModeration(player, onBack) {
    const listings = loadListings();
    if (listings.length === 0) {
        player.sendMessage("§7No active player shop listings.");
        return showAdminMenu(player, onBack);
    }

    const form = new ActionFormData()
        .title("§lPlayer Shop Listings")
        .body("§7Select a listing to delete it and refund the item to its owner.");
    listings.forEach(l => {
        form.button(`${l.amount}x ${l.itemName}\n§6${l.price} ZMC §7(${l.sellerName})`, l.icon);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === listings.length) return showAdminMenu(player, onBack);
        confirmRemoveListing(player, onBack, listings[r.selection]);
    }).catch(e => console.warn("[Shop] listing moderation error: " + e));
}

function confirmRemoveListing(player, onBack, listing) {
    new ActionFormData()
        .title("§lConfirm Removal")
        .body(`Remove §f${listing.amount}x ${listing.itemName}§r from §f${listing.sellerName}§r's listing?\n\n§7The item will be returned to them (or mailed if offline).`)
        .button("§c§lRemove")
        .button("§lCancel")
        .show(player).then(r => {
            if (r.canceled || r.selection === 1) return showListingModeration(player, onBack);
            removeListing(player, onBack, listing.id);
        }).catch(e => console.warn("[Shop] confirm removal error: " + e));
}

function removeListing(player, onBack, listingId) {
    const listings = loadListings();
    const idx = listings.findIndex(l => l.id === listingId);
    if (idx === -1) return showListingModeration(player, onBack);
    const l = listings[idx];
    listings.splice(idx, 1);
    saveListings(listings);

    // Return the escrowed item to the seller.
    const seller = findOnlinePlayerByName(l.sellerName);
    if (seller) {
        try {
            const inv = seller.getComponent("minecraft:inventory").container;
            const max = new ItemStack(l.itemId, 1).maxAmount;
            let amount = l.amount;
            while (amount > 0) {
                const add = Math.min(max, amount);
                inv.addItem(new ItemStack(l.itemId, add));
                amount -= add;
            }
        } catch (e) {
            queueItem(l.sellerName, l.itemId, l.amount, "Admin-removed listing");
        }
    } else {
        queueItem(l.sellerName, l.itemId, l.amount, "Admin-removed listing");
    }

    logTransaction("admin", player.name, `removed shop listing: ${l.amount}x ${l.itemName} (${l.sellerName})`, 0);
    player.sendMessage(`§aRemoved the listing. Item returned to ${l.sellerName}.`);
    showListingModeration(player, onBack);
}

/* ================= TRANSACTION LOG ================= */

function showTransactionLog(player, onBack) {
    const entries = getRecentTransactions(25);
    let body = "";
    if (entries.length === 0) {
        body = "§7No transactions logged yet.";
    } else {
        entries.forEach(e => {
            const date = new Date(e.t);
            const stamp = `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
            body += `§8[${stamp}] §e${e.type} §7- §f${e.player}§r: ${e.detail} §6(${e.amount} ZMC)§r\n`;
        });
    }

    new ActionFormData()
        .title("§lTransaction Log §7(last 25)")
        .body(body)
        .button("§lBack")
        .show(player).then(r => {
            if (!r.canceled) showAdminMenu(player, onBack);
        }).catch(e => console.warn("[Shop] transaction log error: " + e));
}

// Same viewer, but sourced from the separate big-trade-only log (buy/sell/
// market/auction trades at or above BIG_TRADE_THRESHOLD ZMC) so a big
// purchase or sale is easy to find without scrolling past routine trades in
// the general Transaction Log above.
function showBigTransactionLog(player, onBack) {
    const entries = getRecentBigTransactions(25);
    let body = "";
    if (entries.length === 0) {
        body = "§7No purchases or sales of 5,000+ ZMC logged yet.";
    } else {
        entries.forEach(e => {
            const date = new Date(e.t);
            const stamp = `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
            body += `§8[${stamp}] §e${e.type} §7- §f${e.player}§r: ${e.detail} §6(${e.amount} ZMC)§r\n`;
        });
    }

    new ActionFormData()
        .title("§lBig Trades Log §7(5k+, last 25)")
        .body(body)
        .button("§lBack")
        .show(player).then(r => {
            if (!r.canceled) showAdminMenu(player, onBack);
        }).catch(e => console.warn("[Shop] big trade log error: " + e));
}

/* ================= EVENT CONTROL ================= */
// Lets admins see what the random-event scheduler is doing, force events on
// or off on demand, pause the whole scheduler, tweak how strong/long each
// event type is, and review a dedicated history + stats view - all separate
// from (but also still recorded into) the general Transaction Log above.

// field key -> [label, config path] per event type. Different event types
// have different "strength" fields (a discount % isn't the same shape as a
// cash reward), so this drives both the settings editor form and its labels.
const CONFIG_FIELDS = {
    sale: [["durationMin", "Duration (minutes)"], ["discountPct", "Discount %"]],
    lucky: [["durationMin", "Duration (minutes)"], ["shiftPct", "Odds shift %"]],
    bounty: [["durationMin", "Duration (minutes)"], ["reward", "Reward (ZMC)"]],
    mine: [["durationMin", "Duration (minutes)"], ["multiplier", "Ore multiplier (x)"]],
    cash: [["durationMin", "Duration (minutes)"], ["multiplierPct", "Payout % (200 = 2x)"]],
    parkour: [["durationMin", "Duration (minutes)"]],
    boss: [["durationMin", "Duration (minutes)"], ["reward", "Reward pot (ZMC)"], ["resistanceLevel", "Resistance level (0-3)"], ["strengthLevel", "Strength level (0-3)"]],
};

function formatRemaining(ms) {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
}

function showEventControl(player, onBack) {
    const active = getActiveEventSummary();
    const autoOn = isAutoEventsEnabled();

    const statusLine = active
        ? `§l§aActive:§r §f${active.label} §7(${formatRemaining(active.remainingMs)} left)`
        : "§l§7No event currently active.";
    const autoLine = autoOn ? "§aAutomatic events: ON" : "§cAutomatic events: PAUSED";

    new ActionFormData()
        .title("§l§4Event Control")
        .body(`${statusLine}\n${autoLine}`)
        .button(autoOn ? "§lPause Automatic Events" : "§lResume Automatic Events", "textures/entity/shield.png")
        .button("§lForce-Start an Event", "textures/blocks/bell_top.png")
        .button("§lForce-End Active Event", "textures/items/spyglass.png")
        .button("§lEdit Event Settings", "textures/items/book_enchanted.png")
        .button("§lEvent History", "textures/items/spyglass.png")
        .button("§lEvent Stats", "textures/blocks/gold_block.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 6) return showAdminMenu(player, onBack);
            if (r.selection === 0) {
                setAutoEventsEnabled(!autoOn, player.name);
                return showEventControl(player, onBack);
            }
            if (r.selection === 1) return showForceStartMenu(player, onBack);
            if (r.selection === 2) return confirmForceEnd(player, onBack, active);
            if (r.selection === 3) return showEventSettingsMenu(player, onBack);
            if (r.selection === 4) return showEventHistory(player, onBack);
            if (r.selection === 5) return showEventStatsView(player, onBack);
        }).catch(e => console.warn("[Shop] event control error: " + e));
}

function showForceStartMenu(player, onBack) {
    const form = new ActionFormData()
        .title("§lForce-Start an Event")
        .body("§7Starting one of these will immediately end whatever's currently running.");
    EVENT_TYPE_LIST.forEach(t => form.button(t.label));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === EVENT_TYPE_LIST.length) return showEventControl(player, onBack);
        const type = EVENT_TYPE_LIST[r.selection];
        try {
            forceStartEvent(type.key, player.name);
            player.sendMessage(`§aForce-started ${type.label}.`);
        } catch (e) {
            console.warn(`[Shop] force-start ${type.key} threw: ` + e);
            player.sendMessage(`§cForce-starting ${type.label} threw an error: ${e}`);
        }
        showEventControl(player, onBack);
    }).catch(e => console.warn("[Shop] force start menu error: " + e));
}

function confirmForceEnd(player, onBack, active) {
    if (!active) {
        player.sendMessage("§7No event is currently active.");
        return showEventControl(player, onBack);
    }
    new ActionFormData()
        .title("§lForce-End Active Event")
        .body(`End §f${active.label}§r right now, §7${formatRemaining(active.remainingMs)}§r early?`)
        .button("§c§lEnd It")
        .button("§lCancel")
        .show(player).then(r => {
            if (r.canceled || r.selection === 1) return showEventControl(player, onBack);
            forceEndActiveEvent(player.name);
            player.sendMessage(`§aEnded ${active.label}.`);
            showEventControl(player, onBack);
        }).catch(e => console.warn("[Shop] force end error: " + e));
}

function showEventSettingsMenu(player, onBack) {
    const form = new ActionFormData()
        .title("§lEdit Event Settings")
        .body("§7Changes apply the next time that event starts - they don't affect one already running.");
    EVENT_TYPE_LIST.forEach(t => form.button(t.label));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === EVENT_TYPE_LIST.length) return showEventControl(player, onBack);
        showEventSettingsEditor(player, onBack, EVENT_TYPE_LIST[r.selection]);
    }).catch(e => console.warn("[Shop] event settings menu error: " + e));
}

function showEventSettingsEditor(player, onBack, type) {
    const cfg = getEventConfig()[type.key];
    const fields = CONFIG_FIELDS[type.key];
    const form = new ModalFormData().title(`${type.label} Settings`);
    fields.forEach(([field, label]) => form.textField(label, String(cfg[field])));

    form.show(player).then(r => {
        if (r.canceled) return showEventSettingsMenu(player, onBack);
        let anyInvalid = false;
        fields.forEach(([field], i) => {
            const ok = saveEventConfigValue(type.key, field, r.formValues[i]);
            if (!ok) anyInvalid = true;
        });
        logTransaction("admin", player.name, `updated ${type.label} settings`, 0);
        player.sendMessage(anyInvalid
            ? `§eSaved ${type.label} settings (some values were out of range and got clamped).`
            : `§aSaved ${type.label} settings.`);
        showEventSettingsMenu(player, onBack);
    }).catch(e => console.warn("[Shop] event settings editor error: " + e));
}

function showEventHistory(player, onBack) {
    const entries = getEventHistory(25);
    let body = "";
    if (entries.length === 0) {
        body = "§7No events recorded yet.";
    } else {
        const labelByKey = {};
        EVENT_TYPE_LIST.forEach(t => labelByKey[t.key] = t.label);
        entries.forEach(e => {
            const date = new Date(e.at);
            const stamp = `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
            const who = e.source === "auto" ? "auto" : e.source.replace("admin:", "");
            body += `§8[${stamp}] §e${labelByKey[e.typeKey] || e.typeKey} §7- ${e.action} §7(${who})§r${e.detail ? ` §7- ${e.detail}` : ""}\n`;
        });
    }

    new ActionFormData()
        .title("§lEvent History §7(last 25)")
        .body(body)
        .button("§lBack")
        .show(player).then(r => {
            if (!r.canceled) showEventControl(player, onBack);
        }).catch(e => console.warn("[Shop] event history error: " + e));
}

function showEventStatsView(player, onBack) {
    const stats = getEventStats();
    let body = "";
    EVENT_TYPE_LIST.forEach(t => {
        const s = stats[t.key] || { auto: 0, admin: 0, claimed: 0 };
        const total = s.auto + s.admin;
        const claimedPart = (t.key === "bounty" || t.key === "boss") ? ` §7| Claimed: §a${s.claimed}` : "";
        body += `§e${t.label}§r: §f${total} §7started (§f${s.auto} auto, §f${s.admin} admin)${claimedPart}\n`;
    });

    new ActionFormData()
        .title("§lEvent Stats")
        .body(body)
        .button("§lBack")
        .show(player).then(r => {
            if (!r.canceled) showEventControl(player, onBack);
        }).catch(e => console.warn("[Shop] event stats error: " + e));
}

/* ================= PVP ARENA CONTROL ================= */

function showPvpArenaControl(player, onBack) {
    const matches = getActiveArenaMatches();
    if (matches.length === 0) {
        new ActionFormData()
            .title("§lPvP Arena Control")
            .body("§7No duels are currently running.")
            .button("§lBack")
            .show(player).then(r => { if (!r.canceled) showAdminMenu(player, onBack); })
            .catch(e => console.warn("[Shop] pvp arena control error: " + e));
        return;
    }

    const form = new ActionFormData()
        .title("§lPvP Arena Control")
        .body("§7Select a duel to force-end it. Both wagers are refunded and both players get their own gear back.");
    matches.forEach(m => {
        const elapsedMin = Math.floor((Date.now() - m.startedAt) / 60000);
        form.button(`§f${m.players[0]} §7vs §f${m.players[1]}\n§e${m.wager} ZMC each §7- ${elapsedMin}m in`);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === matches.length) return showAdminMenu(player, onBack);
        const chosen = matches[r.selection];
        forceEndArenaMatch(chosen.arenaId);
        logTransaction("admin", player.name, `force-ended a PvP Arena duel (${chosen.players[0]} vs ${chosen.players[1]})`, 0);
        player.sendMessage(`§aEnded the duel between ${chosen.players[0]} and ${chosen.players[1]}, wagers refunded.`);
        showPvpArenaControl(player, onBack);
    }).catch(e => console.warn("[Shop] pvp arena control error: " + e));
}

/* ================= PARKOUR LEADERBOARD CONTROL ================= */
// Added because leaderboard times set by gliding an Elytra across a
// course (before that got blocked - see parkour.js for the fix) are miles
// faster than anything jumped for real, leaving the boards unbeatable.
// This lets an admin wipe those out per-course, or pull a single name.

function showParkourControl(player, onBack) {
    const form = new ActionFormData()
        .title("§lParkour Control")
        .body("§7Pick a course to manage its leaderboard.");
    COURSES.forEach(course => {
        const entries = getLeaderboardEntries(course);
        form.button(`${course.difficulty} §r${course.name}\n§7${entries.length} time(s) recorded`);
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === COURSES.length) return showAdminMenu(player, onBack);
        showParkourCourseControl(player, onBack, COURSES[r.selection]);
    }).catch(e => console.warn("[Shop] parkour control error: " + e));
}

function showParkourCourseControl(player, onBack, course) {
    const entries = getLeaderboardEntries(course);
    let body = entries.length ? "§7Current times:\n" : "§7No times recorded on this course.\n";
    entries.forEach((e, i) => {
        body += `\n${i + 1}. §f${e.name} §7- §f${formatTime(e.ms)}`;
    });

    const form = new ActionFormData().title(`§l${course.name}`).body(body);
    form.button("§c🗑 Clear Entire Leaderboard");
    if (entries.length) form.button("§cRemove One Player's Time");
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return showParkourControl(player, onBack);
        if (r.selection === 0) {
            adminClearCourseLeaderboard(course);
            logTransaction("admin", player.name, `cleared the ${course.name} parkour leaderboard (${entries.length} time(s))`, 0);
            player.sendMessage(`§aCleared all recorded times on §f${course.name}§a.`);
            return showParkourControl(player, onBack);
        }
        if (entries.length && r.selection === 1) {
            return showParkourRemoveEntry(player, onBack, course, entries);
        }
        showParkourControl(player, onBack);
    }).catch(e => console.warn("[Shop] parkour course control error: " + e));
}

/* ================= MODERATION (BAN / KICK / FREEZE) ================= */

function showModerationMenu(player, onBack) {
    const banCount = getBanList().length;
    const frozenCount = getFrozenOnlinePlayers().length;
    new ActionFormData()
        .title("§lModeration")
        .body(`§7${banCount} player(s) banned. ${frozenCount} player(s) currently frozen.`)
        .button("§cKick Player", "textures/ui/cancel")
        .button("§4Ban Player", "textures/ui/cancel")
        .button("§aUnban Player")
        .button("§bFreeze Player", "textures/blocks/ice.png")
        .button("§aUnfreeze Player", "textures/blocks/ice.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 5) return showAdminMenu(player, onBack);
            if (r.selection === 0) return showKickPlayer(player, onBack);
            if (r.selection === 1) return showBanPlayer(player, onBack);
            if (r.selection === 2) return showUnbanPlayer(player, onBack);
            if (r.selection === 3) return showFreezePlayer(player, onBack);
            if (r.selection === 4) return showUnfreezePlayer(player, onBack);
        }).catch(e => console.warn("[Shop] moderation menu error: " + e));
}

// Shared reason prompt for kick/ban so both flows look and behave the same.
function promptReason(player, title, onSubmit, onCancel) {
    new ModalFormData()
        .title(title)
        .textField("Reason (shown to the player)", "Rule violation", "Rule violation")
        .show(player).then(r => {
            if (r.canceled) return onCancel ? onCancel() : undefined;
            const reason = (r.formValues[0] || "").trim() || "Rule violation";
            onSubmit(reason);
        }).catch(e => console.warn("[Shop] moderation reason prompt error: " + e));
}

function showKickPlayer(player, onBack) {
    pickPlayer(player, () => showModerationMenu(player, onBack), "§l§cKick Player", "§7Select an online player to kick.", (target, name) => {
        if (name.toLowerCase() === player.name.toLowerCase()) {
            player.sendMessage("§cYou can't kick yourself.");
            return showModerationMenu(player, onBack);
        }
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showModerationMenu(player, onBack);
        }
        promptReason(player, `Kick ${name}`, reason => {
            kickPlayer(target, reason);
            logTransaction("admin", player.name, `kicked ${name} (${reason})`, 0);
            player.sendMessage(`§aKicked §f${name}§a.`);
            showModerationMenu(player, onBack);
        }, () => showModerationMenu(player, onBack));
    }, { includeSelf: true });
}

function showBanPlayer(player, onBack) {
    pickPlayer(player, () => showModerationMenu(player, onBack), "§l§4Ban Player", "§7Select a player, or enter a name manually - bans work even on offline players.", (target, name) => {
        if (name.toLowerCase() === player.name.toLowerCase()) {
            player.sendMessage("§cYou can't ban yourself.");
            return showModerationMenu(player, onBack);
        }
        promptReason(player, `Ban ${name}`, reason => {
            banPlayer(name, reason, player.name);
            logTransaction("admin", player.name, `banned ${name} (${reason})`, 0);
            player.sendMessage(`§aBanned §f${name}§a. They'll be kicked on sight if they try to join.`);
            showModerationMenu(player, onBack);
        }, () => showModerationMenu(player, onBack));
    }, { includeSelf: true });
}

function showUnbanPlayer(player, onBack) {
    const banned = getBanList();
    if (banned.length === 0) {
        new ActionFormData()
            .title("§lUnban Player")
            .body("§7Nobody is currently banned.")
            .button("§lBack")
            .show(player).then(r => { if (!r.canceled) showModerationMenu(player, onBack); })
            .catch(e => console.warn("[Shop] unban menu error: " + e));
        return;
    }

    const form = new ActionFormData().title("§lUnban Player").body("§7Select a player to unban.");
    banned.forEach(b => form.button(`§f${b.name}\n§7${b.reason}`));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === banned.length) return showModerationMenu(player, onBack);
        const target = banned[r.selection];
        unbanPlayer(target.name);
        logTransaction("admin", player.name, `unbanned ${target.name}`, 0);
        player.sendMessage(`§aUnbanned §f${target.name}§a.`);
        showModerationMenu(player, onBack);
    }).catch(e => console.warn("[Shop] unban player error: " + e));
}

function showFreezePlayer(player, onBack) {
    pickPlayer(player, () => showModerationMenu(player, onBack), "§l§bFreeze Player", "§7Select an online player to freeze in place.", (target, name) => {
        if (name.toLowerCase() === player.name.toLowerCase()) {
            player.sendMessage("§cYou can't freeze yourself.");
            return showModerationMenu(player, onBack);
        }
        if (!target) {
            player.sendMessage(`§c${name} isn't online right now.`);
            return showModerationMenu(player, onBack);
        }
        const froze = freezePlayer(target);
        if (froze) {
            logTransaction("admin", player.name, `froze ${name}`, 0);
            player.sendMessage(`§aFroze §f${name}§a in place.`);
        } else {
            player.sendMessage(`§c${name} is already frozen.`);
        }
        showModerationMenu(player, onBack);
    }, { includeSelf: true });
}

function showUnfreezePlayer(player, onBack) {
    const frozen = getFrozenOnlinePlayers();
    if (frozen.length === 0) {
        new ActionFormData()
            .title("§lUnfreeze Player")
            .body("§7Nobody is currently frozen.")
            .button("§lBack")
            .show(player).then(r => { if (!r.canceled) showModerationMenu(player, onBack); })
            .catch(e => console.warn("[Shop] unfreeze menu error: " + e));
        return;
    }

    const form = new ActionFormData().title("§lUnfreeze Player").body("§7Select a player to unfreeze.");
    frozen.forEach(p => form.button(p.name));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === frozen.length) return showModerationMenu(player, onBack);
        const target = frozen[r.selection];
        unfreezePlayer(target);
        logTransaction("admin", player.name, `unfroze ${target.name}`, 0);
        player.sendMessage(`§aUnfroze §f${target.name}§a.`);
        showModerationMenu(player, onBack);
    }).catch(e => console.warn("[Shop] unfreeze player error: " + e));
}
