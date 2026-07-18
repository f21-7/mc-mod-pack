// Shared inventory helpers used by every system that gives, counts, or takes
// items from a player (shop, player market, gift, gacha). This used to be
// copy-pasted separately into each of those files, which is exactly why the
// worn-armor/offhand detection bug had to be fixed three times instead of
// once - countItem/removeItem in playerShops.js and gift.js were silent
// forks of the invshop.js copy and didn't get the equipment-slot fix when it
// was first made. Consolidating here means any future fix to this logic
// only has to happen in one place.

import { ItemStack, EquipmentSlot } from "@minecraft/server";

// Worn armor and the offhand slot (shield/totem) live outside the main inventory
// container, so anything that only scans the container misses items players are
// actually wearing or holding there - that's why totems and armor used to look
// unsellable/unlistable/ungiftable even though they were valid, ordinary items.
export const EQUIPMENT_SLOTS_TO_CHECK = [
    EquipmentSlot.Head,
    EquipmentSlot.Chest,
    EquipmentSlot.Legs,
    EquipmentSlot.Feet,
    EquipmentSlot.Offhand
];

export function getEquippable(player) {
    return player.getComponent("minecraft:equippable");
}

// Confirms an item id actually exists before any money changes hands. Without this,
// a bad/renamed item id would throw inside giveItem AFTER the cost was already
// deducted, silently taking a player's ZMC for nothing.
export function canCreateItem(itemId) {
    try {
        new ItemStack(itemId, 1);
        return true;
    } catch (e) {
        return false;
    }
}

// Gives an item. If potionData is provided, the id is always the generic
// "minecraft:potion"/"minecraft:splash_potion"/"minecraft:lingering_potion" and the
// script API alone can't set which effect it has, so we fall back to the /give
// command with the legacy data value, which is still how Bedrock selects potion
// effects today.
//
// IMPORTANT: container.addItem() does NOT throw when the inventory is full -
// it silently returns the leftover ItemStack that couldn't be placed instead.
// Every caller used to assume a full inventory would throw and get caught,
// which meant purchases/rewards given to a full inventory were just quietly
// deleted with no error and no message. giveItem now returns the amount that
// could NOT be delivered (0 = fully delivered) so callers can mail the rest
// instead of losing it - see giveItemOrMail() in mailbox.js for the standard
// way to handle that return value.
export function giveItem(player, itemId, amount, potionData) {
    if (potionData !== undefined) {
        const shortId = itemId.replace("minecraft:", "");
        for (let i = 0; i < amount; i++) {
            player.runCommand(`give @s ${shortId} 1 ${potionData}`);
        }
        return 0;
    }
    const inv = player.getComponent("minecraft:inventory").container;
    const max = new ItemStack(itemId, 1).maxAmount;
    let remaining = amount;
    while (remaining > 0) {
        const add = Math.min(max, remaining);
        const leftover = inv.addItem(new ItemStack(itemId, add));
        if (leftover) {
            // Inventory is full - this chunk only partially fit (or not at
            // all). No point trying further chunks, they won't fit either.
            remaining -= (add - leftover.amount);
            break;
        }
        remaining -= add;
    }
    return remaining;
}

export function countItem(player, itemId) {
    const inv = player.getComponent("minecraft:inventory").container;
    let count = 0;
    for (let i = 0; i < inv.size; i++) {
        const it = inv.getItem(i);
        if (it && it.typeId === itemId) count += it.amount;
    }
    const equippable = getEquippable(player);
    if (equippable) {
        for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
            const it = equippable.getEquipment(slot);
            if (it && it.typeId === itemId) count += it.amount;
        }
    }
    return count;
}

export function removeItem(player, itemId, amount) {
    const inv = player.getComponent("minecraft:inventory").container;
    for (let i = 0; i < inv.size && amount > 0; i++) {
        const it = inv.getItem(i);
        if (it && it.typeId === itemId) {
            if (it.amount > amount) {
                it.amount -= amount;
                inv.setItem(i, it);
                amount = 0;
            } else {
                amount -= it.amount;
                inv.setItem(i, undefined);
            }
        }
    }
    if (amount <= 0) return;
    const equippable = getEquippable(player);
    if (!equippable) return;
    for (const slot of EQUIPMENT_SLOTS_TO_CHECK) {
        if (amount <= 0) break;
        const it = equippable.getEquipment(slot);
        if (it && it.typeId === itemId) {
            if (it.amount > amount) {
                it.amount -= amount;
                equippable.setEquipment(slot, it);
                amount = 0;
            } else {
                amount -= it.amount;
                equippable.setEquipment(slot, undefined);
            }
        }
    }
}
