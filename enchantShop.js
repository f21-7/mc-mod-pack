// Enchant Shop - hold an item, open the shop, and enchant it right there.
// Every enchant here is a real, normal vanilla enchantment applied through
// the enchantable component - the same thing an enchanting table/anvil
// would give you, at the same vanilla max levels (Sharpness V, Protection
// IV, Efficiency V, etc.). Nothing here goes past those caps, so gear
// bought here can't become unkillable/overpowered - it's just a
// straightforward, clearly-labeled way to put normal enchants on an item.

import { world, EquipmentSlot, EnchantmentTypes } from "@minecraft/server";
import { ActionFormData, MessageFormData } from "@minecraft/server-ui";
import { getMoney, removeMoney, hasMoney } from "./money";

/* ================= CATALOG ================= */

const ARMOR_SLOTS = ["helmet", "chestplate", "leggings", "boots"];

// slots: which held-item categories this enchant can go on ("armor" = any of the 4 armor slots)
const ENCHANT_CATALOG = [
    { id: "sharpness", name: "Sharpness", vanillaMax: 5, baseCost: 180, slots: ["sword"],
        desc: "Boosts your melee damage with this weapon." },
    { id: "smite", name: "Smite", vanillaMax: 5, baseCost: 180, slots: ["sword"],
        desc: "Bonus damage against zombies, skeletons, and other undead." },
    { id: "bane_of_arthropods", name: "Bane of Arthropods", vanillaMax: 5, baseCost: 180, slots: ["sword"],
        desc: "Bonus damage and a Slowness hit against spiders and silverfish." },
    { id: "knockback", name: "Knockback", vanillaMax: 2, baseCost: 220, slots: ["sword"],
        desc: "Sends whatever you hit flying back further." },
    { id: "fire_aspect", name: "Fire Aspect", vanillaMax: 2, baseCost: 260, slots: ["sword"],
        desc: "Sets your target on fire when you hit them." },
    { id: "looting", name: "Looting", vanillaMax: 3, baseCost: 320, slots: ["sword"],
        desc: "Mobs you kill drop more loot." },
    { id: "efficiency", name: "Efficiency", vanillaMax: 5, baseCost: 160, slots: ["tool"],
        desc: "Mines blocks faster." },
    { id: "fortune", name: "Fortune", vanillaMax: 3, baseCost: 340, slots: ["tool"],
        desc: "More resources from ore." },
    { id: "silk_touch", name: "Silk Touch", vanillaMax: 1, baseCost: 900, slots: ["tool"],
        desc: "Mine blocks in their original form instead of their usual drop." },
    { id: "unbreaking", name: "Unbreaking", vanillaMax: 3, baseCost: 200, slots: ["sword", "tool", "bow", "crossbow", "trident", "fishing_rod", "armor"],
        desc: "The item takes damage less often, so it lasts a lot longer." },
    { id: "mending", name: "Mending", vanillaMax: 1, baseCost: 1200, slots: ["sword", "tool", "bow", "crossbow", "trident", "fishing_rod", "armor"],
        desc: "Repairs the item using XP you pick up while it's equipped/held." },
    { id: "protection", name: "Protection", vanillaMax: 4, baseCost: 260, slots: ["armor"],
        desc: "Reduces incoming damage from every source a little." },
    { id: "fire_protection", name: "Fire Protection", vanillaMax: 4, baseCost: 220, slots: ["armor"],
        desc: "Reduces fire and lava damage." },
    { id: "blast_protection", name: "Blast Protection", vanillaMax: 4, baseCost: 240, slots: ["armor"],
        desc: "Reduces explosion damage and knockback." },
    { id: "projectile_protection", name: "Projectile Protection", vanillaMax: 4, baseCost: 220, slots: ["armor"],
        desc: "Reduces damage from arrows and other projectiles." },
    { id: "feather_falling", name: "Feather Falling", vanillaMax: 4, baseCost: 200, slots: ["boots"],
        desc: "Reduces fall damage." },
    { id: "thorns", name: "Thorns", vanillaMax: 3, baseCost: 300, slots: ["armor"],
        desc: "Chance to reflect some damage back at attackers." },
    { id: "respiration", name: "Respiration", vanillaMax: 3, baseCost: 260, slots: ["helmet"],
        desc: "Extends how long you can hold your breath underwater." },
    { id: "aqua_affinity", name: "Aqua Affinity", vanillaMax: 1, baseCost: 260, slots: ["helmet"],
        desc: "Mine at normal speed underwater." },
    { id: "depth_strider", name: "Depth Strider", vanillaMax: 3, baseCost: 260, slots: ["boots"],
        desc: "Swim faster." },
    { id: "frost_walker", name: "Frost Walker", vanillaMax: 2, baseCost: 300, slots: ["boots"],
        desc: "Freezes the water under your feet into ice as you walk." },
    { id: "soul_speed", name: "Soul Speed", vanillaMax: 3, baseCost: 320, slots: ["boots"],
        desc: "Move faster on soul sand and soul soil." },
    { id: "swift_sneak", name: "Swift Sneak", vanillaMax: 3, baseCost: 320, slots: ["leggings"],
        desc: "Move faster while sneaking." },
    { id: "power", name: "Power", vanillaMax: 5, baseCost: 180, slots: ["bow"],
        desc: "Boosts arrow damage." },
    { id: "punch", name: "Punch", vanillaMax: 2, baseCost: 220, slots: ["bow"],
        desc: "Knocks your target back further when shot." },
    { id: "flame", name: "Flame", vanillaMax: 1, baseCost: 300, slots: ["bow"],
        desc: "Arrows set the target on fire." },
    { id: "infinity", name: "Infinity", vanillaMax: 1, baseCost: 900, slots: ["bow"],
        desc: "Shoot without using up your arrows (still needs 1 in your inventory)." },
    { id: "multishot", name: "Multishot", vanillaMax: 1, baseCost: 700, slots: ["crossbow"],
        desc: "Fires 3 arrows in a spread for the cost of one." },
    { id: "piercing", name: "Piercing", vanillaMax: 4, baseCost: 260, slots: ["crossbow"],
        desc: "Arrows pass through multiple enemies." },
    { id: "quick_charge", name: "Quick Charge", vanillaMax: 3, baseCost: 240, slots: ["crossbow"],
        desc: "Reloads the crossbow faster." },
    { id: "loyalty", name: "Loyalty", vanillaMax: 3, baseCost: 260, slots: ["trident"],
        desc: "The trident flies back to your hand after you throw it." },
    { id: "riptide", name: "Riptide", vanillaMax: 3, baseCost: 320, slots: ["trident"],
        desc: "Launches you along with the trident when thrown in water/rain." },
    { id: "channeling", name: "Channeling", vanillaMax: 1, baseCost: 900, slots: ["trident"],
        desc: "Summons a lightning bolt on hit during a thunderstorm." },
    { id: "impaling", name: "Impaling", vanillaMax: 5, baseCost: 220, slots: ["trident"],
        desc: "Bonus damage against aquatic mobs." },
    { id: "luck_of_the_sea", name: "Luck of the Sea", vanillaMax: 3, baseCost: 260, slots: ["fishing_rod"],
        desc: "Better odds at treasure and rare catches while fishing." },
    { id: "lure", name: "Lure", vanillaMax: 3, baseCost: 240, slots: ["fishing_rod"],
        desc: "Shortens the wait time for a bite while fishing." },
];

const ENCHANT_BY_ID = new Map(ENCHANT_CATALOG.map(e => [e.id, e]));

const EXCLUDES = {
    sharpness: ["smite", "bane_of_arthropods"],
    smite: ["sharpness", "bane_of_arthropods"],
    bane_of_arthropods: ["sharpness", "smite"],
    silk_touch: ["fortune"],
    fortune: ["silk_touch"],
    infinity: ["mending"],
    mending: ["infinity"],
    riptide: ["loyalty", "channeling"],
    loyalty: ["riptide"],
    channeling: ["riptide"],
    multishot: ["piercing"],
    piercing: ["multishot"],
    protection: ["fire_protection", "blast_protection", "projectile_protection"],
    fire_protection: ["protection", "blast_protection", "projectile_protection"],
    blast_protection: ["protection", "fire_protection", "projectile_protection"],
    projectile_protection: ["protection", "fire_protection", "blast_protection"],
    depth_strider: ["frost_walker"],
    frost_walker: ["depth_strider"],
};

/* ================= ITEM CLASSIFICATION ================= */

function classifyItem(typeId) {
    const id = (typeId || "").replace("minecraft:", "");
    if (id === "trident") return "trident";
    if (id === "bow") return "bow";
    if (id === "crossbow") return "crossbow";
    if (id === "fishing_rod") return "fishing_rod";
    if (id.endsWith("_sword")) return "sword";
    if (id.endsWith("_pickaxe") || id.endsWith("_shovel") || id.endsWith("_hoe") || id.endsWith("_axe") || id === "shears") return "tool";
    if (id.endsWith("_helmet") || id === "turtle_helmet") return "helmet";
    if (id.endsWith("_chestplate")) return "chestplate";
    if (id.endsWith("_leggings")) return "leggings";
    if (id.endsWith("_boots")) return "boots";
    return "none";
}

function appliesTo(def, slot) {
    if (def.slots.includes(slot)) return true;
    if (def.slots.includes("armor") && ARMOR_SLOTS.includes(slot)) return true;
    return false;
}

function toRoman(n) {
    const table = [[10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
    if (n <= 0) return "0";
    if (n > 10) return String(n);
    let out = "";
    let rem = n;
    for (const [val, sym] of table) {
        while (rem >= val) { out += sym; rem -= val; }
    }
    return out;
}

/* ================= ITEM LOCATION HELPERS ================= */
// Players open the Enchant Shop by using the "zc:invshop" book, which stays
// in their main hand the whole time the menu is open - there's no way to
// also be holding the sword/tool/armor piece they want enchanted at the same
// time. So instead of requiring the item to be in the main hand, we let the
// player pick which item to enchant from anywhere it could reasonably be:
// worn armor, the off hand, or anywhere in their inventory.

const EQUIPMENT_SLOTS_FOR_ENCHANT = [
    { slot: EquipmentSlot.Mainhand, label: "Main Hand" },
    { slot: EquipmentSlot.Offhand, label: "Off Hand" },
    { slot: EquipmentSlot.Head, label: "Worn - Helmet" },
    { slot: EquipmentSlot.Chest, label: "Worn - Chestplate" },
    { slot: EquipmentSlot.Legs, label: "Worn - Leggings" },
    { slot: EquipmentSlot.Feet, label: "Worn - Boots" },
];

function getItemAt(player, location) {
    try {
        if (location.type === "equipment") {
            const equip = player.getComponent("minecraft:equippable");
            return equip ? (equip.getEquipment(location.slot) || null) : null;
        }
        const inv = player.getComponent("minecraft:inventory").container;
        return inv.getItem(location.index) || null;
    } catch (e) {
        return null;
    }
}

function setItemAt(player, location, item) {
    try {
        if (location.type === "equipment") {
            const equip = player.getComponent("minecraft:equippable");
            if (equip) equip.setEquipment(location.slot, item);
            return;
        }
        const inv = player.getComponent("minecraft:inventory").container;
        inv.setItem(location.index, item);
    } catch (e) {}
}

// Finds every enchantable item the player currently has - equipped, held in
// either hand, or sitting in their inventory - so they can pick one without
// needing to juggle it in their main hand alongside the shop book.
function getEnchantableCandidates(player) {
    const out = [];
    try {
        const equip = player.getComponent("minecraft:equippable");
        if (equip) {
            for (const { slot, label } of EQUIPMENT_SLOTS_FOR_ENCHANT) {
                const item = equip.getEquipment(slot);
                if (!item) continue;
                const cls = classifyItem(item.typeId);
                if (cls === "none") continue;
                out.push({ location: { type: "equipment", slot }, label, item, classification: cls });
            }
        }
    } catch (e) {}
    try {
        const inv = player.getComponent("minecraft:inventory").container;
        for (let i = 0; i < inv.size; i++) {
            const item = inv.getItem(i);
            if (!item) continue;
            const cls = classifyItem(item.typeId);
            if (cls === "none") continue;
            out.push({ location: { type: "inventory", index: i }, label: "In Inventory", item, classification: cls });
        }
    } catch (e) {}
    return out;
}

function getCurrentLevel(item, enchantId) {
    try {
        const enchantable = item.getComponent("minecraft:enchantable");
        if (!enchantable) return 0;
        const found = enchantable.getEnchantments().find(e => e.type && e.type.id === enchantId);
        return found ? found.level : 0;
    } catch (e) {
        return 0;
    }
}

function getConflict(item, def) {
    const excludes = EXCLUDES[def.id];
    if (!excludes) return null;
    for (const otherId of excludes) {
        if (getCurrentLevel(item, otherId) > 0) return ENCHANT_BY_ID.get(otherId);
    }
    return null;
}

function levelCost(def, targetLevel) {
    return Math.round(def.baseCost * targetLevel * targetLevel);
}

/* ================= UI ================= */

function showEnchantShopMenu(player, back) {
    const candidates = getEnchantableCandidates(player);

    if (candidates.length === 0) {
        const msg = new MessageFormData()
            .title("§l§dEnchant Shop")
            .body("§7You don't have anything enchantable right now.\n§7Get a weapon, tool, bow/crossbow, trident, fishing rod, or armor piece into your inventory (worn, in either hand, or just in your bag works), then open the Enchant Shop again.")
            .button1("§lBack")
            .button2("§lOK");
        msg.show(player).then(r => { if (!r.canceled && r.selection === 0 && back) back(player); }).catch(() => {});
        return;
    }

    // Skip the picker entirely when there's exactly one candidate - no need
    // to make players tap through an extra menu if there's nothing to choose.
    if (candidates.length === 1) {
        const only = candidates[0];
        showEnchantCatalogMenu(player, only.location, only.classification, () => showEnchantShopMenu(player, back));
        return;
    }

    const form = new ActionFormData()
        .title("§l§dEnchant Shop")
        .body(`§eBalance: §f§l${getMoney(player)} ZMC§r\n§7Pick the item you want to enchant.`);

    for (const c of candidates) {
        const itemName = c.item.nameTag ? c.item.nameTag : c.item.typeId.replace("minecraft:", "").replace(/_/g, " ");
        form.button(`§l${itemName}§r\n§7${c.label}`, "textures/items/book_enchanted.png");
    }
    form.button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === candidates.length) { if (back) back(player); return; }
        const chosen = candidates[r.selection];
        showEnchantCatalogMenu(player, chosen.location, chosen.classification, () => showEnchantShopMenu(player, back));
    }).catch(e => console.warn("[Shop] enchant shop menu error: " + e));
}

function showEnchantCatalogMenu(player, location, slot, back) {
    const item = getItemAt(player, location);
    if (!item) {
        const msg = new MessageFormData()
            .title("§l§dEnchant Shop")
            .body("§7That item isn't there anymore.")
            .button1("§lBack")
            .button2("§lOK");
        msg.show(player).then(r => { if (!r.canceled && r.selection === 0 && back) back(player); }).catch(() => {});
        return;
    }

    const compatible = ENCHANT_CATALOG.filter(def => appliesTo(def, slot));
    const itemName = item.nameTag ? item.nameTag : item.typeId.replace("minecraft:", "").replace(/_/g, " ");

    const form = new ActionFormData()
        .title("§l§dEnchant Shop")
        .body(`§7Item: §f§l${itemName}§r\n§eBalance: §f§l${getMoney(player)} ZMC§r\n§7Pick an enchantment below to see details and enchant it.\n§7(Normal vanilla enchants only, capped at the usual max level.)`);

    for (const def of compatible) {
        const lvl = getCurrentLevel(item, def.id);
        const label = lvl > 0
            ? `§l${def.name} §a${toRoman(lvl)}/${toRoman(def.vanillaMax)}`
            : `§l${def.name} §7(none)`;
        form.button(label, "textures/items/book_enchanted.png");
    }
    form.button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === compatible.length) { if (back) back(player); return; }
        const def = compatible[r.selection];
        showEnchantDetailMenu(player, location, def, slot, () => showEnchantCatalogMenu(player, location, slot, back));
    }).catch(e => console.warn("[Shop] enchant catalog menu error: " + e));
}

function showEnchantDetailMenu(player, location, def, slot, back) {
    const item = getItemAt(player, location);
    if (!item) { if (back) back(); return; }

    const lvl = getCurrentLevel(item, def.id);
    const conflict = getConflict(item, def);
    const atMax = lvl >= def.vanillaMax;

    let body = `§d${def.name}\n§7${def.desc}\n\n`;
    body += lvl > 0
        ? `§7Current level: §a${toRoman(lvl)}/${toRoman(def.vanillaMax)}\n`
        : `§7Not enchanted yet. Max level: §f${toRoman(def.vanillaMax)}\n`;
    body += `§eBalance: §f§l${getMoney(player)} ZMC§r\n`;
    if (conflict) body += `\n§c⚠ Conflicts with ${conflict.name} (already on this item, Lv.${getCurrentLevel(item, conflict.id)}).`;
    else if (atMax) body += `\n§a✔ Already at max level.`;

    const form = new ActionFormData().title(`§l§dEnchant - ${def.name}`).body(body);

    const buttons = [];
    if (conflict) {
        const cost = levelCost(def, 1);
        buttons.push({ action: "replace", cost, label: `§lReplace ${conflict.name} with ${def.name} I §7- ${cost} ZMC` });
    } else if (!atMax) {
        const nextLevel = lvl + 1;
        const cost = levelCost(def, nextLevel);
        buttons.push({ action: "enchant", level: nextLevel, cost, label: `§lEnchant to ${toRoman(nextLevel)} §7- ${cost} ZMC` });
    }
    if (lvl > 0) {
        buttons.push({ action: "remove", label: "§c§lRemove this Enchant" });
    }
    buttons.push({ action: "back", label: "§lBack" });

    for (const b of buttons) form.button(b.label, "textures/items/book_enchanted.png");

    form.show(player).then(r => {
        if (r.canceled) return;
        const chosen = buttons[r.selection];
        if (!chosen || chosen.action === "back") { if (back) back(); return; }

        if (chosen.action === "enchant" || chosen.action === "replace") {
            handlePurchase(player, location, def, chosen.level || 1, chosen.cost, conflict, () => showEnchantDetailMenu(player, location, def, slot, back));
        } else if (chosen.action === "remove") {
            handleRemoveEnchant(player, location, def, () => showEnchantDetailMenu(player, location, def, slot, back));
        }
    }).catch(e => console.warn("[Shop] enchant detail menu error: " + e));
}

function handlePurchase(player, location, def, level, cost, conflict, refresh) {
    if (!hasMoney(player, cost)) {
        player.sendMessage(`§cYou need ${cost} ZMC for that.`);
        return refresh();
    }
    const item = getItemAt(player, location);
    if (!item) { player.sendMessage("§cThat item isn't there anymore."); return refresh(); }

    try {
        const enchantable = item.getComponent("minecraft:enchantable");
        if (!enchantable) { player.sendMessage("§cThat item can't be enchanted."); return refresh(); }

        if (conflict) {
            try { enchantable.removeEnchantment(EnchantmentTypes.get(conflict.id)); } catch (e) {}
        }

        const type = EnchantmentTypes.get(def.id);
        if (!type) { player.sendMessage("§cThat enchantment isn't available on this game version."); return refresh(); }
        enchantable.addEnchantment({ type, level });

        setItemAt(player, location, item);
        removeMoney(player, cost);
        player.sendMessage(`§a✔ ${def.name} ${toRoman(level)} applied! §7(-${cost} ZMC)`);
        try { player.playSound("random.levelup", { pitch: 1.4 }); } catch (e) {}
    } catch (e) {
        console.warn("[Shop] enchant purchase failed: " + e);
        player.sendMessage("§cCouldn't apply that enchantment - nothing was charged.");
    }
    refresh();
}

function handleRemoveEnchant(player, location, def, refresh) {
    const item = getItemAt(player, location);
    if (!item) { player.sendMessage("§cThat item isn't there anymore."); return refresh(); }
    try {
        const enchantable = item.getComponent("minecraft:enchantable");
        if (enchantable) {
            try { enchantable.removeEnchantment(EnchantmentTypes.get(def.id)); } catch (e) {}
        }
        setItemAt(player, location, item);
        player.sendMessage(`§7${def.name} removed. §c(No refund)`);
    } catch (e) {
        console.warn("[Shop] remove enchant failed: " + e);
    }
    refresh();
}

export { showEnchantShopMenu };
