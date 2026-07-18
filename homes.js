// "Homes" system. Each player's homes are stored as a single JSON dynamic
// property on that player (not world-scoped), so there's no shared list to
// grow unbounded across the whole server - it's naturally capped per player.

import { world } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { canEnterLocation, claimOwnerAt } from "./landClaims";

const HOMES_KEY = "zc_homes";
export const MAX_HOMES = 5;

export function loadHomes(player) {
    try {
        const raw = player.getDynamicProperty(HOMES_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        return {};
    }
}

function saveHomes(player, homes) {
    try {
        player.setDynamicProperty(HOMES_KEY, JSON.stringify(homes));
    } catch (e) {
        console.warn("[Shop] failed to save homes for " + player.name + ": " + e);
    }
}

function dimensionShortName(dimensionId) {
    if (dimensionId.includes("nether")) return "Nether";
    if (dimensionId.includes("end")) return "End";
    return "Overworld";
}

export function showHomesMenu(player, onBack) {
    const homes = loadHomes(player);
    const names = Object.keys(homes);

    const form = new ActionFormData()
        .title("§l§2Homes")
        .body(names.length === 0
            ? "§7You haven't set any homes yet."
            : `§7You have ${names.length}/${MAX_HOMES} homes set.`);

    names.forEach(name => {
        const h = homes[name];
        form.button(`§l${name}\n§7${dimensionShortName(h.dimension)}`, "textures/items/ender_pearl.png");
    });
    form.button("§a+ Set Home Here", "textures/ui/plus");
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === names.length + 1) return onBack ? onBack(player) : undefined;
        if (r.selection === names.length) return promptSetHome(player, onBack);
        showHomeActions(player, names[r.selection], onBack);
    }).catch(e => console.warn("[Shop] homes menu error: " + e));
}

function showHomeActions(player, name, onBack) {
    new ActionFormData()
        .title(`§lHome: ${name}`)
        .body("§7What would you like to do?")
        .button("§a§lTeleport")
        .button("§c§lDelete")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 2) return showHomesMenu(player, onBack);
            if (r.selection === 0) return teleportHome(player, name, onBack);
            if (r.selection === 1) return deleteHome(player, name, onBack);
        }).catch(e => console.warn("[Shop] home actions error: " + e));
}

function teleportHome(player, name, onBack) {
    const homes = loadHomes(player);
    const h = homes[name];
    if (!h) {
        player.sendMessage("§cThat home no longer exists.");
        return showHomesMenu(player, onBack);
    }
    if (!canEnterLocation(player, h.dimension, h)) {
        const owner = claimOwnerAt(h.dimension, h);
        player.sendMessage(`§cYou can't teleport there - that spot is inside ${owner ? "§f" + owner + "§c's" : "another player's"} claim and you're not trusted there.`);
        return showHomesMenu(player, onBack);
    }
    try {
        const dimension = world.getDimension(h.dimension);
        player.teleport({ x: h.x, y: h.y, z: h.z }, { dimension });
        player.sendMessage(`§aTeleported to §f${name}§a.`);
    } catch (e) {
        player.sendMessage("§cCouldn't teleport there right now - try again in a moment.");
        console.warn("[Shop] home teleport error: " + e);
    }
}

function deleteHome(player, name, onBack) {
    const homes = loadHomes(player);
    delete homes[name];
    saveHomes(player, homes);
    player.sendMessage(`§7Home §f${name}§7 deleted.`);
    showHomesMenu(player, onBack);
}

function promptSetHome(player, onBack) {
    const homes = loadHomes(player);
    const names = Object.keys(homes);
    if (names.length >= MAX_HOMES) {
        player.sendMessage(`§cYou can only have ${MAX_HOMES} homes. Delete one first.`);
        return showHomesMenu(player, onBack);
    }

    new ModalFormData()
        .title("Set Home")
        .textField("Home name", "e.g. base")
        .show(player).then(r => {
            if (r.canceled) return showHomesMenu(player, onBack);
            const name = (r.formValues[0] || "").trim().slice(0, 24);
            if (!name) {
                player.sendMessage("§cHome name can't be empty.");
                return showHomesMenu(player, onBack);
            }
            const loc = player.location;
            homes[name] = {
                x: Math.round(loc.x * 10) / 10,
                y: Math.round(loc.y * 10) / 10,
                z: Math.round(loc.z * 10) / 10,
                dimension: player.dimension.id
            };
            saveHomes(player, homes);
            player.sendMessage(`§aHome §f${name}§a set at your current location.`);
            showHomesMenu(player, onBack);
        }).catch(e => console.warn("[Shop] set home error: " + e));
}
