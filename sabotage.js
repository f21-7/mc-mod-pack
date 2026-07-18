// Sabotage Tokens - a rare, virtual (non-inventory) consumable in the same
// style as crateVouchers.js's free crate opens. Using one lands a random,
// harmless-but-annoying "curse" on another online player for a short time.
// No damage, no item loss, no PvP interaction required - just chaos.
//
// Deliberately not a normal shop item: tokens only come from rare drops
// (Mystery Crate pools, World Boss top-damage bonus) so using one on
// someone always feels like a genuine "I got lucky" moment, not something
// anyone can just buy and spam.
//
// A victim-side cooldown (SABOTAGE_IMMUNITY_MS) stops one player from being
// chain-cursed back to back - it's meant to be a funny surprise, not
// harassment.

import { world } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";

const TOKEN_KEY = "zc_sabotage_tokens";
const IMMUNITY_KEY = "zc_sabotage_immune_until";
const CURSE_DURATION_TICKS = 900; // 45s
const SABOTAGE_IMMUNITY_MS = 10 * 60 * 1000; // 10 min - can't chain-curse the same target

const CURSES = [
    { effect: "nausea", amplifier: 1, label: "Dizzy Curse", icon: "😵" },
    { effect: "blindness", amplifier: 0, label: "Blackout Curse", icon: "🙈" },
    { effect: "slowness", amplifier: 2, label: "Slug Curse", icon: "🐌" },
    { effect: "weakness", amplifier: 1, label: "Weak Curse", icon: "💪" },
    { effect: "mining_fatigue", amplifier: 2, label: "Butterfingers Curse", icon: "⛏" },
    { effect: "darkness", amplifier: 0, label: "Shadow Curse", icon: "🌑" },
];

/* ================= TOKEN BALANCE ================= */

export function getSabotageTokens(player) {
    const raw = player.getDynamicProperty(TOKEN_KEY);
    return typeof raw === "number" && raw > 0 ? raw : 0;
}

export function grantSabotageTokens(player, amount = 1) {
    try {
        const current = getSabotageTokens(player);
        player.setDynamicProperty(TOKEN_KEY, current + amount);
    } catch (e) {
        console.warn("[Shop] failed to grant sabotage token: " + e);
    }
}

function consumeSabotageToken(player) {
    const current = getSabotageTokens(player);
    if (current <= 0) return false;
    try {
        player.setDynamicProperty(TOKEN_KEY, current - 1);
        return true;
    } catch (e) {
        console.warn("[Shop] failed to consume sabotage token: " + e);
        return false;
    }
}

/* ================= VICTIM COOLDOWN ================= */

function getImmuneUntil(player) {
    const raw = player.getDynamicProperty(IMMUNITY_KEY);
    return typeof raw === "number" ? raw : 0;
}

function setImmuneUntil(player, timestamp) {
    try {
        player.setDynamicProperty(IMMUNITY_KEY, timestamp);
    } catch (e) {
        // non-fatal
    }
}

function findOnlinePlayer(name) {
    return world.getAllPlayers().find(p => p.name.toLowerCase() === name.toLowerCase()) || null;
}

/* ================= APPLYING THE CURSE ================= */

function applyCurse(target) {
    const curse = CURSES[Math.floor(Math.random() * CURSES.length)];
    try {
        target.addEffect(curse.effect, CURSE_DURATION_TICKS, { amplifier: curse.amplifier, showParticles: true });
    } catch (e) {
        console.warn("[Shop] failed to apply sabotage curse: " + e);
        return null;
    }
    return curse;
}

function sabotage(player, targetName, onBack) {
    if (targetName.toLowerCase() === player.name.toLowerCase()) {
        player.sendMessage("§cYou can't sabotage yourself.");
        return showSabotageMenu(player, onBack);
    }
    const target = findOnlinePlayer(targetName);
    if (!target) {
        player.sendMessage(`§c${targetName} isn't online right now.`);
        return showSabotageMenu(player, onBack);
    }
    const immuneUntil = getImmuneUntil(target);
    if (Date.now() < immuneUntil) {
        const secsLeft = Math.ceil((immuneUntil - Date.now()) / 1000);
        player.sendMessage(`§7${target.name} was cursed recently and is immune for another ${secsLeft}s.`);
        return showSabotageMenu(player, onBack);
    }
    if (!consumeSabotageToken(player)) {
        player.sendMessage("§cYou don't have any Sabotage Tokens.");
        return showSabotageMenu(player, onBack);
    }

    const curse = applyCurse(target);
    if (!curse) {
        // Failed to apply - refund the token, nothing happened.
        grantSabotageTokens(player, 1);
        player.sendMessage("§cSomething went wrong casting the curse - token refunded.");
        return showSabotageMenu(player, onBack);
    }

    setImmuneUntil(target, Date.now() + SABOTAGE_IMMUNITY_MS);
    player.sendMessage(`§d${curse.icon} You sabotaged ${target.name} with the ${curse.label}!`);
    target.sendMessage(`§5${curse.icon} You've been sabotaged by ${player.name} with the ${curse.label}! §7(wears off in 45s)`);
    try {
        target.playSound("mob.witch.celebrate");
    } catch (e) {
        // sound is a nicety
    }
    showSabotageMenu(player, onBack);
}

/* ================= MENU ================= */

export function showSabotageMenu(player, onBack) {
    const tokens = getSabotageTokens(player);
    const form = new ActionFormData()
        .title("§l§5Sabotage Tokens")
        .body(
            `§7Spend a token to land a random harmless curse on another online player - nausea, blindness, slowness, and more. Nobody knows which one until it lands.\n\n` +
            `§eYou have: §f§l${tokens} token${tokens === 1 ? "" : "s"}\n\n` +
            `§7Tokens are rare - find them in Mystery Crates or as a bonus for top damage on the World Boss.`
        );

    if (tokens > 0) {
        form.button("§l§dSabotage a Player", "textures/items/ender_eye.png");
    }
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (tokens > 0 && r.selection === 0) return promptSabotageTarget(player, onBack);
        return onBack ? onBack(player) : undefined;
    }).catch(e => console.warn("[Shop] sabotage menu error: " + e));
}

function promptSabotageTarget(player, onBack) {
    const others = world.getAllPlayers().filter(p => p.name !== player.name);
    if (others.length === 0) {
        player.sendMessage("§7No one else is online right now.");
        return showSabotageMenu(player, onBack);
    }

    const form = new ActionFormData()
        .title("§l§5Choose a Target")
        .body("§7Pick who to curse. This uses 1 token immediately.");
    others.forEach(p => form.button(p.name, "textures/items/ender_eye.png"));
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return showSabotageMenu(player, onBack);
        if (r.selection === others.length) return showSabotageMenu(player, onBack);
        sabotage(player, others[r.selection].name, onBack);
    }).catch(e => console.warn("[Shop] sabotage target menu error: " + e));
}
