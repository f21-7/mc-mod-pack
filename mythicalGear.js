// Mythical Gear - the three "OP" mythical-tier items:
//   - Owner's Luck: a charm, just needs to be somewhere in your inventory.
//     Shifts 20% of Common/Uncommon crate weight over to Rare+, same trick
//     applyLuckyHourBoost already uses in gacha.js.
//     Doesn't stack with itself - owning five doesn't give +100%.
//   - Voidreaper Pickaxe: unbreakable (real minecraft:unbreakable component,
//     see bp/items/zc_op_pickaxe.json), top mining tier, and breaks a flat
//     20x20 area on the same layer as whatever block you actually mine.
//   - Voidreaper Blade: unbreakable, netherite-level base damage (see
//     bp/items/zc_op_sword.json), plus a scripted extra knockback shove on
//     every hit landed with it.
//
// None of these three are registered into shopData's shopCategories, so
// they never show up as buyable/sellable in the normal NPC shop menus and
// can't be caught by the "sell all junk" sweep in invshop.js/autoSell.js
// (both of those only ever look at entries with sellPrice > 0). They ARE
// pushed into itemMap/allShopItems below, which is the only thing
// playerShops.js needs to let someone search for and list one - so the
// only place these can ever be sold is the player market.

import { world, system, EquipmentSlot, ItemStack, EnchantmentType } from "@minecraft/server";
import { itemMap, allShopItems } from "./shopData";
import { canEnterLocation } from "./landClaims";
import { giveItemOrMail } from "./mailbox";

export const OWNERS_LUCK_ID = "zc:owners_luck";
export const OP_PICKAXE_ID = "zc:op_pickaxe";
export const OP_SWORD_ID = "zc:op_sword";
export const OP_BOW_ID = "zc:op_bow";
export const OP_AXE_ID = "zc:op_axe";

/* ================= REGISTER FOR THE PLAYER MARKET ================= */
// Deliberately NOT added to shopCategories (that's what the NPC shop menu
// iterates over) and deliberately given no buyCost/sellPrice - see block
// comment above.
const MARKET_ONLY_ITEMS = [
    { id: OWNERS_LUCK_ID, name: "Owner's Luck", icon: "textures/items/zc_owners_luck.png" },
    { id: OP_PICKAXE_ID, name: "Voidreaper Pickaxe", icon: "textures/items/zc_op_pickaxe.png" },
    { id: OP_SWORD_ID, name: "Voidreaper Blade", icon: "textures/items/zc_op_sword.png" },
    { id: OP_BOW_ID, name: "Voidreaper Frostbow", icon: "textures/items/zc_op_bow.png" },
    { id: OP_AXE_ID, name: "Emberheart Axe", icon: "textures/items/zc_op_axe.png" },
];
for (const item of MARKET_ONLY_ITEMS) {
    if (!itemMap.has(item.id)) {
        itemMap.set(item.id, item);
        allShopItems.push(item);
    }
}

/* ================= VOIDREAPER FROSTBOW: GRANTING IT ================= */
// Baked-in Infinity enchantment so it never actually eats the arrows it
// draws from your inventory - this is on top of, not instead of, the
// "top off 1 arrow if you're carrying zero" hook below. Between the two,
// this bow never runs dry even if a player carries no arrows at all.
function createFrostbowStack() {
    const stack = new ItemStack(OP_BOW_ID, 1);
    try {
        const enchantable = stack.getComponent("minecraft:enchantable");
        if (enchantable) {
            enchantable.addEnchantment({ type: new EnchantmentType("infinity"), level: 1 });
        }
    } catch (e) {
        // If this ever fails (API mismatch, etc.) the arrow top-up hook
        // below still keeps it effectively infinite - just not "official".
        console.warn("[Shop] Voidreaper Frostbow: couldn't bake in Infinity: " + e);
    }
    return stack;
}

// Mirrors giveItemOrMail's "never lose the item to a full inventory"
// guarantee, just for a hand-built ItemStack instead of a plain id+qty.
export function grantVoidreaperFrostbow(player, reason = "Mythical Crate reward") {
    const stack = createFrostbowStack();
    const inv = player.getComponent("minecraft:inventory")?.container;
    if (inv) {
        const leftover = inv.addItem(stack);
        if (!leftover) return; // fully delivered
    }
    // Didn't fit (or no inventory component somehow) - mail it instead of
    // losing it. giveItemOrMail only knows id+qty, so on the mail path we
    // lose the pre-baked Infinity enchant; that's an acceptable trade-off
    // for "never lose a mythical drop" over a purely cosmetic mail fallback.
    giveItemOrMail(player, OP_BOW_ID, 1, reason);
}



function countHeld(player, itemId) {
    // Local, cheap count (doesn't need offhand/armor - a charm just needs
    // to be anywhere in your main inventory to count).
    const inv = player.getComponent("minecraft:inventory")?.container;
    if (!inv) return 0;
    let count = 0;
    for (let i = 0; i < inv.size; i++) {
        const it = inv.getItem(i);
        if (it && it.typeId === itemId) count += it.amount;
    }
    return count;
}

export function hasOwnersLuck(player) {
    return countHeld(player, OWNERS_LUCK_ID) > 0;
}

const OWNERS_LUCK_BOOST_PCT = 0.20;

// Same shift-a-slice-of-Common/Uncommon-into-Rare+ trick as the other luck
// sources in gacha.js. Flat 20% while held, doesn't scale with copies owned.
export function applyOwnersLuckBoost(weights, player) {
    if (!hasOwnersLuck(player)) return weights;

    const common = weights.common || 0;
    const uncommon = weights.uncommon || 0;
    const lowTotal = common + uncommon;
    if (lowTotal <= 0) return weights;

    const others = Object.keys(weights).filter(k => k !== "common" && k !== "uncommon" && (weights[k] || 0) > 0);
    const othersTotal = others.reduce((sum, k) => sum + weights[k], 0);
    if (othersTotal <= 0) return weights;

    const shiftAmount = Math.min(lowTotal, lowTotal * OWNERS_LUCK_BOOST_PCT);
    const boosted = { ...weights };
    if (common > 0) boosted.common = common - shiftAmount * (common / lowTotal);
    if (uncommon > 0) boosted.uncommon = uncommon - shiftAmount * (uncommon / lowTotal);
    for (const k of others) {
        boosted[k] = weights[k] + shiftAmount * (weights[k] / othersTotal);
    }
    return boosted;
}

/* ================= VOIDREAPER PICKAXE: 20x20 AOE MINING ================= */

// Blocks we never want an AOE swing to eat, even inside the player's own
// claim: liquids (don't want to unleash a flood), storage/functional
// blocks (don't want to vaporize someone's chest full of stuff), spawners,
// and obviously air/bedrock.
const AOE_SKIP_BLOCKS = new Set([
    "minecraft:air", "minecraft:bedrock", "minecraft:water", "minecraft:flowing_water",
    "minecraft:lava", "minecraft:flowing_lava", "minecraft:barrier",
    "minecraft:chest", "minecraft:trapped_chest", "minecraft:ender_chest",
    "minecraft:furnace", "minecraft:lit_furnace", "minecraft:blast_furnace", "minecraft:lit_blast_furnace",
    "minecraft:smoker", "minecraft:lit_smoker", "minecraft:barrel", "minecraft:shulker_box",
    "minecraft:hopper", "minecraft:dispenser", "minecraft:dropper", "minecraft:mob_spawner",
]);

const AOE_RADIUS = 10; // 10 either side of the mined block = a 20x20 area

function heldMainhandId(player) {
    try {
        const equip = player.getComponent("minecraft:equippable");
        return equip?.getEquipment(EquipmentSlot.Mainhand)?.typeId;
    } catch (e) {
        return undefined;
    }
}

function runAoeMine(player, center) {
    const dim = player.dimension;
    let broken = 0;
    for (let dx = -AOE_RADIUS; dx < AOE_RADIUS; dx++) {
        for (let dz = -AOE_RADIUS; dz < AOE_RADIUS; dz++) {
            if (dx === 0 && dz === 0) continue; // that one's already broken by the real mine event
            const loc = { x: center.x + dx, y: center.y, z: center.z + dz };
            if (!canEnterLocation(player, dim.id, loc)) continue; // never grief someone else's claim

            let block;
            try {
                block = dim.getBlock(loc);
            } catch (e) {
                continue;
            }
            if (!block || AOE_SKIP_BLOCKS.has(block.typeId)) continue;

            try {
                dim.runCommand(`setblock ${loc.x} ${loc.y} ${loc.z} air destroy`);
                broken++;
            } catch (e) {
                // one bad location shouldn't stop the rest of the sweep
            }
        }
    }
    return broken;
}

export function startMythicalGearHooks() {
    try {
        world.afterEvents.playerBreakBlock.subscribe(event => {
            const player = event.player;
            if (heldMainhandId(player) !== OP_PICKAXE_ID) return;
            const center = event.block.location;
            // Spread across the same tick is fine for a mythical, occasional-use
            // tool - no ticking loop needed, this only runs on an actual swing.
            system.run(() => runAoeMine(player, center));
        });
    } catch (err) {
        console.warn("[Shop] Voidreaper Pickaxe AOE hook failed to register: " + err);
    }

    /* ================= VOIDREAPER BLADE: BONUS KNOCKBACK ================= */
    const KNOCKBACK_HORIZONTAL = 1.6;
    const KNOCKBACK_VERTICAL = 0.45;

    try {
        world.afterEvents.entityHitEntity.subscribe(event => {
            const attacker = event.damagingEntity;
            const target = event.hitEntity;
            if (!attacker || !target || attacker.typeId !== "minecraft:player") return;
            if (heldMainhandId(attacker) !== OP_SWORD_ID) return;

            const dx = target.location.x - attacker.location.x;
            const dz = target.location.z - attacker.location.z;
            const dist = Math.sqrt(dx * dx + dz * dz) || 1;
            try {
                // Vector magnitude carries the horizontal strength; second
                // argument is the separate vertical (upward) strength.
                target.applyKnockback({ x: (dx / dist) * KNOCKBACK_HORIZONTAL, z: (dz / dist) * KNOCKBACK_HORIZONTAL }, KNOCKBACK_VERTICAL);
            } catch (e) {
                // older/newer API knockback signature mismatch - fail quietly,
                // the sword still hits like netherite even without the extra shove
            }
        });
    } catch (err) {
        console.warn("[Shop] Voidreaper Blade knockback hook failed to register: " + err);
    }

    /* ================= VOIDREAPER FROSTBOW: FREEZE ON HIT ================= */
    // 30 real seconds (600 ticks) of a Slowness amplitude high enough to
    // fully lock movement - this is deliberately a movement freeze, not a
    // damage effect, so "hits like a regular bow" stays true: the arrow's
    // own damage is completely untouched, this just layers a status effect
    // on top after it lands.
    const FREEZE_TICKS = 600;
    const FREEZE_AMPLIFIER = 8; // well past the ~6 needed to zero out move speed

    try {
        world.afterEvents.projectileHitEntity.subscribe(event => {
            const shooter = event.source;
            if (!shooter || shooter.typeId !== "minecraft:player") return;
            if (heldMainhandId(shooter) !== OP_BOW_ID) return;

            let hitInfo;
            try {
                hitInfo = event.getEntityHit();
            } catch (e) {
                return;
            }
            const target = hitInfo?.entity;
            if (!target) return;

            try {
                target.addEffect("slowness", FREEZE_TICKS, { amplifier: FREEZE_AMPLIFIER, showParticles: true });
                // A short Mining Fatigue stacks the "frozen solid" feel for
                // players (can't swing effectively either) without touching
                // the arrow's own damage number at all.
                target.addEffect("mining_fatigue", FREEZE_TICKS, { amplifier: 2, showParticles: false });
            } catch (e) {
                // shouldn't happen for a living entity, but never worth
                // crashing the hit over
            }
        });
    } catch (err) {
        console.warn("[Shop] Voidreaper Frostbow freeze hook failed to register: " + err);
    }

    // Best-effort "infinite arrows": if a player draws this bow while
    // carrying zero arrows, quietly top them off to 1 right as they start
    // drawing. Combined with the baked-in Infinity enchant above, this
    // covers the case where Infinity somehow didn't get applied to a given
    // copy (mailed items, older saved copies, API hiccups) - either way the
    // player never actually needs to own or buy arrows for this bow.
    try {
        world.afterEvents.itemStartUse.subscribe(event => {
            const player = event.source;
            if (!player || event.itemStack?.typeId !== OP_BOW_ID) return;
            try {
                const inv = player.getComponent("minecraft:inventory")?.container;
                if (!inv) return;
                let hasArrow = false;
                for (let i = 0; i < inv.size; i++) {
                    const it = inv.getItem(i);
                    if (it && it.typeId === "minecraft:arrow") { hasArrow = true; break; }
                }
                if (!hasArrow) inv.addItem(new ItemStack("minecraft:arrow", 1));
            } catch (e) {
                // worst case a draw fails once - not worth crashing over
            }
        });
    } catch (err) {
        console.warn("[Shop] Voidreaper Frostbow arrow top-up hook failed to register: " + err);
    }

    /* ================= EMBERHEART AXE: BURN + WEAKEN ON HIT ================= */
    // The Frostbow's counter-play piece: instead of locking movement, this
    // torches the target and saps their damage output for a while. Doesn't
    // touch the axe's own hit damage - same idea as the Frostbow, the axe
    // "hits like a regular netherite-tier axe" and this is a bolt-on effect.
    const BURN_SECONDS = 8;
    const WEAKNESS_TICKS = 300; // 15 seconds
    const WEAKNESS_AMPLIFIER = 1;

    try {
        world.afterEvents.entityHitEntity.subscribe(event => {
            const attacker = event.damagingEntity;
            const target = event.hitEntity;
            if (!attacker || !target || attacker.typeId !== "minecraft:player") return;
            if (heldMainhandId(attacker) !== OP_AXE_ID) return;

            try {
                target.setOnFire(BURN_SECONDS, true);
            } catch (e) {
                // fire application failing shouldn't block the weaken effect below
            }
            try {
                target.addEffect("weakness", WEAKNESS_TICKS, { amplifier: WEAKNESS_AMPLIFIER, showParticles: true });
            } catch (e) {
                // never worth crashing a hit over
            }
        });
    } catch (err) {
        console.warn("[Shop] Emberheart Axe burn/weaken hook failed to register: " + err);
    }
}

/* ================= GIVING THE ITEMS OUT ================= */
// Used by gacha.js (mythical crate pool) via the plain {type:"item", id:...}
// path already in rollFromPool/deliverReward - no special-casing needed
// there at all since these are registered in itemMap like any other item.
