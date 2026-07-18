// Mythical Items Codex - lore, live "how many exist" counts, and a
// best-effort "who has one" tracker for the three mythical-tier items
// (Voidreaper Blade, Voidreaper Pickaxe, Owner's Luck).
//
// HOW THE TRACKING WORKS (and its honest limits):
//   - "Minted" count goes up by exactly 1 every time one of these is
//     actually granted to a player - from a Mythical Crate pull
//     (gacha.js:deliverReward) or a player-market resale changing hands
//     (playerShops.js:executeBuy). It never goes down, because these
//     items are never consumed/destroyed by anything in this pack -
//     resale just relabels who's holding an already-minted copy.
//   - "Currently held by" can only ever reflect ONLINE players, because
//     the Bedrock scripting API has no way to peek into an offline
//     player's inventory. A repeating scan (see startMythicalRegistryHooks)
//     checks every online player's inventory/equipment every couple of
//     minutes and updates the registry.
//   - For anyone who last had one while offline, we fall back to
//     "last known holder" - whoever last minted, bought, or was last
//     scanned holding it - with a timestamp, so it's clear that's a
//     last-seen, not a live location.
//   - None of this is perfect (someone could stash one in a chest/ender
//     chest/shulker and the scan won't see it, mail-in-transit items
//     won't be seen until claimed, etc.) - it's presented in the UI as
//     "as far as the server can tell", not as a guaranteed ledger.

import { world, system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { countItem } from "./inventoryUtils";
import { OWNERS_LUCK_ID, OP_PICKAXE_ID, OP_SWORD_ID, OP_BOW_ID, OP_AXE_ID } from "./mythicalGear";

const REGISTRY_KEY = "zc_mythical_registry";
const MAX_HISTORY_PER_ITEM = 8; // keep the codex page short - recent history only

export const MYTHICAL_CODEX = [
    {
        id: OP_SWORD_ID,
        name: "§c§lVoidreaper Blade§r",
        icon: "textures/items/zc_op_sword.png",
        flavor: "Quenched in the space between worlds. It never dulls, and it never lets go of what it hits.",
        effects: [
            "Unbreakable - never loses durability, no matter how much it's used",
            "Netherite-tier base damage (8 hearts), same as a plain netherite sword",
            "Enchants like netherite (level 15 enchantability) - Sharpness/Fire Aspect/Looting all still apply on top",
            "Every hit shoves the target back extra hard - a scripted bonus knockback no other sword in the game has"
        ]
    },
    {
        id: OP_PICKAXE_ID,
        name: "§b§lVoidreaper Pickaxe§r",
        icon: "textures/items/zc_op_pickaxe.png",
        flavor: "It doesn't mine one block. It mines the idea of the block, and everything touching it.",
        effects: [
            "Unbreakable and mines every tier of block (wood through netherite) at top speed",
            "Every swing clears a full 20x20 area on the same layer as the block you targeted",
            "Refuses to eat liquids, spawners, or storage/functional blocks - even inside your own claim",
            "Respects land claims - can't be used to grief someone else's plot"
        ]
    },
    {
        id: OWNERS_LUCK_ID,
        name: "§d§lOwner's Luck§r",
        icon: "textures/items/zc_owners_luck.png",
        flavor: "A charm that doesn't do anything on its own. It just quietly rigs the odds in your favor.",
        effects: [
            "Passive - just needs to be anywhere in your inventory, doesn't need to be held or worn",
            "Shifts 20% of Common/Uncommon crate odds over into Rare-and-above on every crate you open",
            "Doesn't stack - carrying more than one gives no extra boost"
        ]
    },
    {
        id: OP_BOW_ID,
        name: "§b§lVoidreaper Frostbow§r",
        icon: "textures/items/zc_op_bow.png",
        flavor: "Every arrow it looses carries a sliver of the void's own cold - what it touches, it holds still.",
        effects: [
            "Unbreakable, and fires exactly like a regular bow - same draw, same arrow damage",
            "Never runs out of arrows - draws one even if you're carrying zero",
            "Freezes anything it hits in place for 30 seconds (heavy Slowness + Mining Fatigue, no damage bonus)"
        ]
    },
    {
        id: OP_AXE_ID,
        name: "§6§lEmberheart Axe§r",
        icon: "textures/items/zc_op_axe.png",
        flavor: "The Frostbow's opposite number - it doesn't hold anything still, it just burns their strength away.",
        effects: [
            "Unbreakable, netherite-tier axe damage (10 hearts) - same as a plain netherite axe",
            "Sets whatever it hits on fire for 8 seconds",
            "Also applies Weakness for 15 seconds, cutting the target's own damage output"
        ]
    }
];

/* ================= STORAGE ================= */

function loadRegistry() {
    try {
        const raw = world.getDynamicProperty(REGISTRY_KEY);
        if (!raw) return {};
        return JSON.parse(raw);
    } catch (e) {
        return {};
    }
}

function saveRegistry(reg) {
    try {
        world.setDynamicProperty(REGISTRY_KEY, JSON.stringify(reg));
    } catch (e) {
        console.warn("[Shop] failed to save mythical registry: " + e);
    }
}

function entryFor(reg, itemId) {
    if (!reg[itemId]) {
        reg[itemId] = { minted: 0, holders: {}, history: [] };
    }
    return reg[itemId];
}

function pushHistory(entry, line) {
    entry.history.push({ line, t: Date.now() });
    if (entry.history.length > MAX_HISTORY_PER_ITEM) {
        entry.history.splice(0, entry.history.length - MAX_HISTORY_PER_ITEM);
    }
}

/* ================= RECORDING EVENTS ================= */
// Call this the moment a brand-new copy is actually granted to someone
// (crate pull). Never call this for a resale - that's recordTransfer.
export function recordMint(itemId, playerName) {
    if (!MYTHICAL_CODEX.some(m => m.id === itemId)) return;
    const reg = loadRegistry();
    const entry = entryFor(reg, itemId);
    entry.minted += 1;
    entry.holders[playerName] = { since: Date.now(), lastSeen: Date.now() };
    pushHistory(entry, `${playerName} pulled a new one from a Mythical Crate`);
    saveRegistry(reg);
}

// Call this when an already-minted copy changes hands (player market sale).
export function recordTransfer(itemId, fromName, toName) {
    if (!MYTHICAL_CODEX.some(m => m.id === itemId)) return;
    const reg = loadRegistry();
    const entry = entryFor(reg, itemId);
    delete entry.holders[fromName];
    entry.holders[toName] = { since: Date.now(), lastSeen: Date.now() };
    pushHistory(entry, `${toName} bought one off ${fromName} on the Player Market`);
    saveRegistry(reg);
}

/* ================= PERIODIC ONLINE SCAN ================= */
// Best-effort refresh of who's actually carrying one right now. Runs
// occasionally, not every tick - this is flavor/codex info, not anything
// gameplay-critical, so it doesn't need to be instantaneous.
const SCAN_INTERVAL_TICKS = 2400; // ~2 minutes

function scanOnlineHolders() {
    const reg = loadRegistry();
    let changed = false;

    for (const item of MYTHICAL_CODEX) {
        const entry = entryFor(reg, item.id);
        for (const player of world.getAllPlayers()) {
            let has = false;
            try {
                has = countItem(player, item.id) > 0;
            } catch (e) {
                continue;
            }
            if (has) {
                if (!entry.holders[player.name]) {
                    entry.holders[player.name] = { since: Date.now(), lastSeen: Date.now() };
                } else {
                    entry.holders[player.name].lastSeen = Date.now();
                }
                changed = true;
            }
        }
    }

    if (changed) saveRegistry(reg);
}

export function startMythicalRegistryHooks() {
    try {
        system.runInterval(() => {
            try {
                scanOnlineHolders();
            } catch (e) {
                console.warn("[Shop] mythical registry scan error: " + e);
            }
        }, SCAN_INTERVAL_TICKS);
    } catch (err) {
        console.warn("[Shop] mythical registry scan failed to start: " + err);
    }
}

/* ================= DISPLAY HELPERS ================= */

function timeAgo(ms) {
    const diffMin = Math.floor((Date.now() - ms) / 60000);
    if (diffMin < 1) return "just now";
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
}

function getOnlineNames() {
    try {
        return new Set(world.getAllPlayers().map(p => p.name));
    } catch (e) {
        return new Set();
    }
}

function buildHolderLines(entry) {
    const online = getOnlineNames();
    const names = Object.keys(entry.holders);
    if (names.length === 0) return ["§7No copy has been minted yet - be the first to pull one!"];

    const lines = [];
    for (const name of names) {
        const h = entry.holders[name];
        if (online.has(name)) {
            lines.push(`§a● ${name}§r §7(online now)`);
        } else {
            lines.push(`§7○ ${name} §8(last seen ${timeAgo(h.lastSeen)})`);
        }
    }
    return lines;
}

/* ================= UI ================= */

export function showMythicalCodex(player, backFn) {
    const reg = loadRegistry();

    const form = new ActionFormData()
        .title("§d§l✦ Mythical Items ✦")
        .body("§7Only ever handed out through the Mythical Crate pool - a §d§l0.02%§r base roll on the Voidforged Crate. Pick one below for the full rundown on what it does, how many exist, and who's got one.");

    for (const item of MYTHICAL_CODEX) {
        const minted = reg[item.id]?.minted || 0;
        const countLabel = minted === 0 ? "§7none minted yet" : `§f${minted} in existence`;
        form.button(`${item.name}\n${countLabel}`, item.icon);
    }
    form.button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === MYTHICAL_CODEX.length) return backFn(player);
        showMythicalItemDetail(player, MYTHICAL_CODEX[r.selection], backFn);
    }).catch(e => console.warn("[Shop] mythical codex error: " + e));
}

function showMythicalItemDetail(player, item, backFn) {
    const reg = loadRegistry();
    const entry = entryFor(reg, item.id);

    const body =
        `§o${item.flavor}§r\n\n` +
        `§eEffects:§r\n${item.effects.map(e => `§7- ${e}`).join("\n")}\n\n` +
        `§eMinted so far:§r §f${entry.minted}\n` +
        `§eWho's got one §7(as far as the server can tell)§r:\n${buildHolderLines(entry).join("\n")}`;

    new ActionFormData()
        .title(item.name)
        .body(body)
        .button("§lBack")
        .show(player)
        .then(r => {
            if (r.canceled) return showMythicalCodex(player, backFn);
            showMythicalCodex(player, backFn);
        })
        .catch(e => console.warn("[Shop] mythical item detail error: " + e));
}
