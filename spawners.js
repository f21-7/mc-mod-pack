// Mob Spawners. Bedrock doesn't let scripts set a mob_spawner block's
// entity type directly (there's no supported "setEntityType" API), but
// vanilla survival DOES support the real mechanic: right-clicking a plain
// mob_spawner with a spawn egg configures it to spawn that mob. So a
// "purchase" here gives the player a spawner block + the matching spawn
// egg as a bundle, with an in-chat reminder of the one extra click needed.
//
// Safety rails (per design discussion): capped per-player (purchases
// increment the cap, breaking your own spawner frees a slot back up), and
// placement is blocked inside anyone else's land claim so this can't be
// used to grief someone else's base with an endless mob farm.

import { world, ItemStack } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { getMoney, removeMoney, hasMoney } from "./money";
import { logTransaction } from "./transactionLog";

export const MAX_SPAWNERS_PER_PLAYER = 10;
const OWNED_KEY = "zc_spawners_owned";

export const SPAWNER_CONFIG = [
    { mob: "zombie", label: "Zombie Spawner", egg: "minecraft:zombie_spawn_egg", cost: 100000, icon: "textures/items/egg_zombie.png" },
    { mob: "skeleton", label: "Skeleton Spawner", egg: "minecraft:skeleton_spawn_egg", cost: 100000, icon: "textures/items/egg_skeleton.png" },
    { mob: "spider", label: "Spider Spawner", egg: "minecraft:spider_spawn_egg", cost: 120000, icon: "textures/items/egg_spider.png" },
    // Piglins drop gold nuggets/ingots and occasionally full barter loot -
    // a solid steady income mob, priced a bit above the basics.
    { mob: "piglin", label: "Piglin Spawner", egg: "minecraft:piglin_spawn_egg", cost: 180000, icon: "textures/items/egg_piglin.png" },
    // Guardians drop prismarine shards/crystals + the occasional raw fish -
    // needs a water setup to actually spawn/survive, priced for that hassle.
    { mob: "guardian", label: "Guardian Spawner", egg: "minecraft:guardian_spawn_egg", cost: 220000, icon: "textures/items/egg_guardian.png" },
    // Drowneds are the best money-maker of the bunch: tridents (can't be
    // bought anywhere else in this shop) and nautilus shells for conduits,
    // on top of normal zombie drops. Priced the highest of the set for it.
    { mob: "drowned", label: "Drowned Spawner", egg: "minecraft:drowned_spawn_egg", cost: 260000, icon: "textures/items/egg_drowned.png" },
];

// The Voidforged Crate's ultra-rare jackpot reward - a Blaze Spawner. Blazes
// are a great farmable mob (blaze rods sell well and feed the brewing/eye of
// ender economy) and a spawner for them isn't purchasable anywhere else,
// which is what makes this drop feel genuinely mythical. It shares the same
// MAX_SPAWNERS_PER_PLAYER cap as purchased spawners below, so it can't be
// used to blow past the anti-farm-flood limit.
export const MYTHICAL_SPAWNER = { mob: "blaze", label: "Blaze Spawner", egg: "minecraft:blaze_spawn_egg", icon: "textures/items/egg_blaze.png" };

export function getOwnedCount(player) {
    const v = player.getDynamicProperty(OWNED_KEY);
    return typeof v === "number" ? v : 0;
}

function setOwnedCount(player, n) {
    player.setDynamicProperty(OWNED_KEY, Math.max(0, n));
}

function giveBundle(player, config) {
    const inv = player.getComponent("minecraft:inventory").container;
    inv.addItem(new ItemStack("minecraft:mob_spawner", 1));
    inv.addItem(new ItemStack(config.egg, 1));
}

// Called from the gacha system when a player rolls the mythical tier.
// Returns false (grants nothing) if they're already at the spawner cap -
// the gacha code is responsible for giving a cash fallback in that case.
export function grantMythicalSpawner(player) {
    if (getOwnedCount(player) >= MAX_SPAWNERS_PER_PLAYER) return false;
    setOwnedCount(player, getOwnedCount(player) + 1);
    giveBundle(player, MYTHICAL_SPAWNER);
    return true;
}

export function showSpawnerMenu(player, onBack) {
    const form = new ActionFormData()
        .title("§l§4Mob Spawners")
        .body(`§7Buy a spawner + matching spawn egg bundle.\n§7After placing the spawner block, §euse the spawn egg on it§7 to activate it.\n§7Owned: §f${getOwnedCount(player)}/${MAX_SPAWNERS_PER_PLAYER}\n§7Balance: §6${getMoney(player)} ZMC`);

    SPAWNER_CONFIG.forEach(c => form.button(`${c.label}\n§6${c.cost} ZMC`, c.icon));
    form.button("§lBack");

    form.show(player).then(res => {
        if (res.canceled || res.selection === undefined) return;
        if (res.selection === SPAWNER_CONFIG.length) { if (onBack) onBack(); return; }

        const config = SPAWNER_CONFIG[res.selection];
        if (getOwnedCount(player) >= MAX_SPAWNERS_PER_PLAYER) {
            player.sendMessage(`§cYou've reached the limit of ${MAX_SPAWNERS_PER_PLAYER} spawners. Break one of your placed spawners to free up a slot.`);
            showSpawnerMenu(player, onBack);
            return;
        }
        if (!hasMoney(player, config.cost)) {
            player.sendMessage(`§cYou need §6${config.cost} ZMC§c for a ${config.label}.`);
            showSpawnerMenu(player, onBack);
            return;
        }

        removeMoney(player, config.cost);
        setOwnedCount(player, getOwnedCount(player) + 1);
        giveBundle(player, config);

        logTransaction("buy_spawner", player.name, `bought a ${config.label}`, config.cost);
        player.sendMessage(`§aPurchased a ${config.label}! §7Place the spawner block, then use the included spawn egg on it to activate it. §7(${getOwnedCount(player)}/${MAX_SPAWNERS_PER_PLAYER} owned)`);
        showSpawnerMenu(player, onBack);
    }).catch(() => {});
}

/* ================= BREAK GUARD (frees up a spawner slot) ================= */
// Note: placement inside someone ELSE's claim is already blocked by the
// general grief-protection hooks in landClaims.js (they cover every block
// type, not just spawners), so nothing extra is needed for that here.

export function startSpawnerGuards() {
    try {
        world.afterEvents.playerBreakBlock.subscribe(event => {
            if (event.brokenBlockPermutation?.type?.id !== "minecraft:mob_spawner") return;
            const player = event.player;
            const owned = player.getDynamicProperty(OWNED_KEY);
            if (typeof owned === "number" && owned > 0) {
                player.setDynamicProperty(OWNED_KEY, owned - 1);
                player.sendMessage(`§7Spawner slot freed. (${owned - 1}/${MAX_SPAWNERS_PER_PLAYER} owned)`);
            }
        });
    } catch (err) {
        console.warn("[Shop] spawners playerBreakBlock hook failed to register: " + err);
    }
}
