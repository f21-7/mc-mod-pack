// Shared "pick a player" UI. Every feature that needs to target another
// player uses this instead of making someone type out a username by hand -
// online players show up as tappable buttons, so a typo can't silently miss
// (or hit the wrong) player. A manual-entry fallback is still offered for
// flows that support offline targets (bans, mail, friends lists, etc.).

import { world } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

// Case-insensitive so "steve" still finds "Steve".
export function findOnlinePlayerByName(name) {
    if (!name) return null;
    const target = name.trim().toLowerCase();
    for (const p of world.getAllPlayers()) {
        if (p.name.toLowerCase() === target) return p;
    }
    return null;
}

// Shows online players as tappable buttons, plus (by default) a manual-entry
// fallback for offline players. Returns via callback(targetPlayerOrNull, targetNameString).
//
// options:
//   includeSelf      - if true, the acting player is listed too, tagged "(you)" (default false)
//   allowManualEntry - if true, adds an "Enter Name Manually" option for offline targets (default true)
export function pickPlayer(player, onBack, title, bodyText, onPicked, options = {}) {
    const { includeSelf = false, allowManualEntry = true } = options;
    const online = world.getAllPlayers().filter(p => includeSelf || p !== player);
    const form = new ActionFormData().title(title);
    if (bodyText) form.body(bodyText);
    online.forEach(p => form.button(p === player ? `${p.name} §7(you)` : p.name, "textures/items/name_tag.png"));
    if (allowManualEntry) form.button("§lEnter Name Manually", "textures/items/book_enchanted.png");
    form.button("§lBack");

    const manualIndex = online.length;
    const backIndex = allowManualEntry ? online.length + 1 : online.length;

    form.show(player).then(r => {
        if (r.canceled || r.selection === backIndex) return onBack ? onBack(player) : undefined;
        if (allowManualEntry && r.selection === manualIndex) {
            new ModalFormData()
                .title(title)
                .textField("Player name (online or offline)", "")
                .show(player).then(mr => {
                    if (mr.canceled) return onBack ? onBack(player) : undefined;
                    const name = (mr.formValues[0] || "").trim();
                    if (!name) return onBack ? onBack(player) : undefined;
                    const match = findOnlinePlayerByName(name);
                    onPicked(match, match ? match.name : name);
                }).catch(e => console.warn("[Shop] pickPlayer manual entry error: " + e));
            return;
        }
        const target = online[r.selection];
        onPicked(target, target.name);
    }).catch(e => console.warn("[Shop] pickPlayer error: " + e));
}
