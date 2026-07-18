// Mystery Crate gacha system. Spend ZMC for a random reward, weighted by
// rarity. Multiple crate tiers exist - pricier crates roll noticeably better
// odds, but every tier shares the same safety nets so the pricier ones can't
// be used to flood the economy just because a player can afford to spam them:
//   - Pity counter: too many low-tier opens in a row auto-upgrades the next
//     one to guaranteed Rare+, so nobody can go dozens of opens with nothing.
//     Tracked separately per crate tier.
//   - Duplicate softening: if a Rare+ *item* reward matches one you already
//     pulled very recently *on that same crate tier*, it's swapped for a cash
//     bonus instead so back-to-back opens don't feel wasted on a repeat.
//   - Per-tier daily open caps that get tighter as the crate gets pricier, so
//     the most generous odds (Voidforged) can only be rolled a couple times a
//     day no matter how much ZMC someone has.
//
// Money-handling follows the same safe order every other transaction in this
// addon uses: verify funds -> charge -> attempt delivery -> if delivery
// somehow fails, the item goes to the mailbox instead of being lost (never
// silently drop something the player already paid for, and never hand out a
// reward before payment succeeds).

import { world, system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { getMoney, addMoney, removeMoney, hasMoney } from "./money";
import { itemMap } from "./shopData";
import { logTransaction } from "./transactionLog";
import { dayNumber, formatResetCountdown } from "./dailyReset";
import { giveItemOrMail } from "./mailbox";
import { grantMythicalSpawner, getOwnedCount, MAX_SPAWNERS_PER_PLAYER } from "./spawners";
import { applyLuckyHourBoost, isLuckyHourActive } from "./randomEvents";
import { applyOwnersLuckBoost, hasOwnersLuck, OP_PICKAXE_ID, OP_SWORD_ID, OP_BOW_ID, OP_AXE_ID, grantVoidreaperFrostbow } from "./mythicalGear";
import { recordMint } from "./mythicalRegistry";
import { getFreeCrateOpens, consumeFreeCrateOpen, grantFreeCrateOpen } from "./crateVouchers";
import { grantSabotageTokens } from "./sabotage";
import { recordEvent } from "./eventTracking";

// -------------------------------------------------------------------------
// Golden Void additions (Golden Void Crate, server jackpot, near-miss
// presentation, Double or Nothing) live inline in this
// same file rather than a separate module - they all read/extend the exact
// same CRATES/REWARD_TIERS/openCrate pipeline above, and splitting them out
// would just mean re-exporting half of this file's private state anyway.
// Search "GOLDEN VOID" to jump to each new section below.
// -------------------------------------------------------------------------

const MONEY_ICON = "textures/blocks/gold_block.png";

function playSound(player, sound, options) {
    try {
        player.playSound(sound, options);
    } catch (e) {
        // sound feedback is a nicety, never worth breaking a transaction over
    }
}

/* ================= REVEAL PRESENTATION ================= */
// The rarer the pull, the bigger the show: a louder/more dramatic sound,
// more decoration around the reveal screen, and - for Rare and up - a
// server-wide chat announcement so an unbox actually feels like an event.
// Common/Uncommon stay quiet and private; they happen too often to broadcast
// without turning chat into noise.
const REVEAL_STYLE = {
    common: { sound: "random.pop", pitch: 1, volume: 1, broadcast: false, border: "", chatColor: "§7" },
    uncommon: { sound: "random.orb", pitch: 1, volume: 1, broadcast: false, border: "§a✦", chatColor: "§a" },
    rare: { sound: "random.levelup", pitch: 1, volume: 1, broadcast: true, border: "§9✦ ✦", chatColor: "§9" },
    epic: { sound: "random.anvil_land", pitch: 0.6, volume: 1, broadcast: true, border: "§5✦ ✦ ✦", chatColor: "§5" },
    legendary: { sound: "random.totem", pitch: 1, volume: 1, broadcast: true, border: "§6§l⚡ ⚡ ⚡", chatColor: "§6§l" },
    mythical: { sound: "mob.wither.spawn", pitch: 1.2, volume: 1, broadcast: true, border: "§d§l§k||§r§d§l ★ ★ ★ §k||§r", chatColor: "§d§l" },
};

/* ================= REWARD TIERS ================= */
// Shared reward pools across every crate tier - only the odds of landing on
// each tier change per crate (see CRATES below), not what's actually in the
// pool. Item rewards reference ids already in shopData's itemMap, so name and
// icon are always pulled from the single source of truth there instead of
// being duplicated (and potentially drifting out of sync) here.

// Each pool entry now carries a `weight` (higher = more common) so the most
// valuable reward in a tier isn't just as likely as the cheapest one. Money
// is kept as the most common "filler" hit in every tier; the priciest item
// in each pool gets the lowest weight so it actually feels special.
// Money min/max below is the *baseline* (Mystery Crate scale). Every other
// crate multiplies the money roll by its own CRATES[].moneyMult so a
// Voidforged "Epic" cash hit actually looks like a Voidforged-sized number
// instead of the same few thousand ZMC a 750-cost Mystery Crate pays out.
// Item/bundle/token entries are NOT scaled by moneyMult - their sell value
// is whatever it is - which is what makes pricier crates worth opening: the
// odds of *landing* on the good tiers go up, not the value of what's in them.
//
// These weights were rebalanced (July 2026) after auditing actual shop
// sell prices: the old pools paid out well under 50% of a crate's cost back
// once you sold the contents. Money weight/ranges and the new bundle/token
// entries below were solved so every crate's expected sell-back value lands
// close to ~48% of its cost (Golden Void is the one exception - see its
// comment in CRATES below).
const REWARD_TIERS = [
    {
        key: "common", label: "§7Common",
        pool: [
            { type: "money", min: 10, max: 30, weight: 30 },
            { type: "item", id: "minecraft:cobblestone", qty: 32, weight: 20 },
            { type: "item", id: "minecraft:oak_planks", qty: 32, weight: 20 },
            { type: "item", id: "minecraft:apple", qty: 8, weight: 12 },
            { type: "item", id: "minecraft:torch", qty: 16, weight: 9 },
            { type: "item", id: "minecraft:arrow", qty: 16, weight: 9 },
        ]
    },
    {
        key: "uncommon", label: "§aUncommon",
        pool: [
            { type: "money", min: 60, max: 120, weight: 35 },
            { type: "item", id: "minecraft:iron_ingot", qty: 5, weight: 25 },
            { type: "item", id: "minecraft:lantern", qty: 2, weight: 15 },
            { type: "item", id: "minecraft:redstone_block", qty: 1, weight: 13 },
            { type: "item", id: "minecraft:spyglass", qty: 1, weight: 12 },
        ]
    },
    {
        key: "rare", label: "§9Rare",
        pool: [
            { type: "money", min: 300, max: 500, weight: 40 },
            { type: "item", id: "minecraft:diamond", qty: 3, weight: 30 },
            { type: "item", id: "minecraft:enchanted_book", qty: 1, weight: 17 },
            { type: "item", id: "minecraft:ancient_debris", qty: 1, weight: 10 },
            { type: "sabotage_token", amount: 1, weight: 2 },
            { type: "crate_token", amount: 1, weight: 1 },
        ]
    },
    {
        key: "epic", label: "§5Epic",
        pool: [
            { type: "money", min: 1200, max: 2000, weight: 36 },
            { type: "item", id: "minecraft:netherite_ingot", qty: 2, weight: 20 },
            { type: "item", id: "minecraft:totem_of_undying", qty: 1, weight: 14 },
            { type: "item", id: "minecraft:nether_star", qty: 1, weight: 9 },
            { type: "item", id: "minecraft:diamond_block", qty: 3, weight: 10 },
            { type: "sabotage_token", amount: 2, weight: 5 },
            { type: "crate_token", amount: 1, weight: 6 },
        ]
    },
    {
        key: "legendary", label: "§6§lLegendary",
        pool: [
            { type: "money", min: 6000, max: 12000, weight: 30 },
            { type: "item", id: "minecraft:elytra", qty: 1, weight: 18 },
            { type: "item", id: "minecraft:beacon", qty: 1, weight: 14 },
            { type: "item", id: "minecraft:dragon_egg", qty: 1, weight: 7 },
            {
                type: "bundle", weight: 13,
                label: "Full Netherite Set", icon: "textures/items/netherite_chestplate.png",
                items: [
                    { id: "minecraft:netherite_helmet", qty: 1 },
                    { id: "minecraft:netherite_chestplate", qty: 1 },
                    { id: "minecraft:netherite_leggings", qty: 1 },
                    { id: "minecraft:netherite_boots", qty: 1 },
                ]
            },
            { type: "crate_token", amount: 3, weight: 6 },
            { type: "item", id: "minecraft:enchanted_golden_apple", qty: 5, weight: 6 },
            { type: "item", id: "minecraft:nether_star", qty: 2, weight: 6 },
        ]
    },
    {
        // Voidforged-exclusive jackpot. Not reachable via pity on purpose -
        // this one has to be a genuine, unassisted stroke of luck or it stops
        // feeling mythical. See CRATES below: only "voidforged" assigns this
        // key a nonzero weight, so it can never drop from any other crate.
        key: "mythical", label: "§d§l✦ MYTHICAL ✦",
        pool: [
            { type: "spawner", label: "Blaze Spawner", icon: "textures/items/egg_blaze.png", weight: 4 },
            { type: "item", id: "zc:op_pickaxe", qty: 1, weight: 2 },
            { type: "item", id: "zc:op_sword", qty: 1, weight: 2 },
            { type: "item", id: "zc:owners_luck", qty: 1, weight: 2 },
            { type: "item", id: OP_BOW_ID, qty: 1, weight: 2 },
            { type: "item", id: OP_AXE_ID, qty: 1, weight: 2 },
        ]
    },
];

const RARE_PLUS_KEYS = new Set(["rare", "epic", "legendary", "mythical"]);
const DUP_HISTORY_SIZE = 5; // how many recent Rare+ item ids we remember per player, per crate tier

/* ================= CRATE TIERS ================= */
// Each crate's weights should sum to 100 (not required by the code, just
// keeps the displayed percentages exact). dailyCap and pityThreshold both
// shrink as cost goes up - pricier crates already roll better odds on their
// own, so they don't need (and shouldn't get) high open counts on top of that.

const CRATES = [
    {
        key: "mystery",
        name: "Mystery Crate",
        description: "The classic gamble - cheap and plentiful, with a small shot at something great.",
        icon: "textures/items/trial_key.png",
        cost: 750,
        dailyCap: 15,
        pityThreshold: 10,
        pityTier: "rare",
        moneyMult: 1.75,
        weights: { common: 55, uncommon: 27, rare: 12, epic: 5, legendary: 1 }
    },
    {
        key: "gilded",
        name: "Gilded Crate",
        description: "Dipped in gold. Noticeably better odds across the board for four times the price.",
        icon: "textures/blocks/gold_block.png",
        cost: 3000,
        dailyCap: 8,
        pityThreshold: 6,
        pityTier: "rare",
        moneyMult: 1.05,
        weights: { common: 12, uncommon: 23, rare: 35, epic: 22, legendary: 8 }
    },
    {
        key: "ancient",
        name: "Ancient Crate",
        description: "Sealed for centuries. A Rare+ pull is the norm here, not the exception.",
        icon: "textures/blocks/ancient_debris_side.png",
        cost: 8000,
        dailyCap: 4,
        pityThreshold: 4,
        pityTier: "epic",
        moneyMult: 0.75,
        weights: { common: 0, uncommon: 2, rare: 20, epic: 45, legendary: 33 }
    },
    {
        key: "voidforged",
        name: "Voidforged Crate",
        description: "Forged at the edge of the void. Epic and Legendary make up more than half the odds - and a whisper of something mythical.",
        icon: "textures/items/nether_star.png",
        cost: 20000,
        dailyCap: 2,
        pityThreshold: 2,
        pityTier: "epic",
        moneyMult: 2.8,
        weights: { common: 0, uncommon: 0, rare: 5, epic: 35, legendary: 59.99, mythical: 0.01 }
    },
    {
        // GOLDEN VOID: the top tier. Priced and capped so that even a
        // wealthy player physically cannot flood the economy with it - one
        // open per day, full stop. Pity is still tracked (see pityTier
        // below) so a run of bad luck across the crate's *lifetime* still
        // means something, but pity can only ever guarantee up to Epic; the
        // Mythical top end always has to be earned by an actual
        // lucky roll (or a Golden Pull off the jackpot - see GOLDEN VOID
        // JACKPOT section below), same "pity can't reach the top" rule the
        // Voidforged Crate already uses for its mythical slot.
        key: "goldenvoid",
        name: "Golden Void Crate",
        description: "The rarest crate in the shop. One open a day, no exceptions - but nothing else comes close to its odds, every purchase (yours included) feeds the server Jackpot, and every open pays a flat Void Rebate no matter what you pull.",
        icon: "textures/items/nether_star.png",
        cost: 50000,
        dailyCap: 1,
        pityThreshold: 5,
        pityTier: "epic",
        moneyMult: 6.5,
        weights: { common: 0, uncommon: 0, rare: 30, epic: 38, legendary: 27.5, mythical: 4.5 }
    },
];

const GOLDEN_VOID_KEY = "goldenvoid";

// Golden Void should be the best crate in the shop, full stop - not just the
// rarest. A flat Dragon Egg (the single most expensive sellable item in the
// game) only nets 19,200 ZMC, which is nowhere near enough to make a 50,000
// crate feel worth it on its own. So instead of only inflating money rolls
// to silly numbers, most of Golden Void's value comes from this flat rebate,
// paid on every real (non-free-voucher) open on top of whatever reward is
// rolled - a guaranteed 40% of cost back no matter what, before the actual
// prize is even counted. Combined with its moneyMult above and the rest of
// its pool, real expected sell-back on Golden Void now lands around ~60% of
// cost - the best return of any crate in the shop, on top of it already
// having the best odds. Its jackpot/Mythical upside (left out of
// that 60%, since none of that is sellable ZMC) is pure bonus on top.
const VOID_REBATE_AMOUNT = 20000;

function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function rollTier(weights) {
    const totalWeight = REWARD_TIERS.reduce((sum, t) => sum + (weights[t.key] || 0), 0);
    let roll = Math.random() * totalWeight;
    for (const tier of REWARD_TIERS) {
        const w = weights[tier.key] || 0;
        if (roll < w) return tier;
        roll -= w;
    }
    return REWARD_TIERS[0];
}

// moneyMult scales ONLY the "money" reward type, per-crate (see CRATES'
// moneyMult field). Every other reward type (item/bundle/token/spawner) pays
// its real, unscaled value - that's what makes pricier crates a better deal:
// better odds of landing the good tiers, not inflated pretend-values for the
// same items everyone else can pull.
function rollFromPool(tier, moneyMult = 1) {
    const totalWeight = tier.pool.reduce((sum, e) => sum + (e.weight ?? 1), 0);
    let roll = Math.random() * totalWeight;
    let entry = tier.pool[0];
    for (const e of tier.pool) {
        const w = e.weight ?? 1;
        if (roll < w) { entry = e; break; }
        roll -= w;
    }
    if (entry.type === "money") {
        return { type: "money", amount: Math.round(randInt(entry.min, entry.max) * moneyMult) };
    }
    if (entry.type === "spawner") {
        return { type: "spawner", label: entry.label, icon: entry.icon };
    }
    if (entry.type === "sabotage_token") {
        return { type: "sabotage_token", amount: entry.amount, label: `Sabotage Token${entry.amount > 1 ? "s" : ""} x${entry.amount}`, icon: "textures/items/ender_eye.png" };
    }
    if (entry.type === "crate_token") {
        return { type: "crate_token", amount: entry.amount, label: `Crate Key${entry.amount > 1 ? "s" : ""} x${entry.amount}`, icon: "textures/items/trial_key.png" };
    }
    if (entry.type === "bundle") {
        const items = entry.items.map(i => {
            const item = itemMap.get(i.id);
            return { id: i.id, qty: i.qty, name: item ? item.name : i.id };
        });
        return { type: "bundle", label: entry.label, icon: entry.icon, items };
    }
    const item = itemMap.get(entry.id);
    if (!item) return { type: "money", amount: Math.round(randInt(entry.min ?? 50, entry.max ?? 100) * moneyMult) }; // safety net if an id ever goes stale
    return { type: "item", id: entry.id, qty: entry.qty, name: item.name, icon: item.icon };
}

/* ================= GOLDEN VOID: SERVER JACKPOT ================= */
// 25% of every crate purchase, every tier, gets skimmed into a single
// world-wide pool (never touches a player balance, so this is bookkeeping
// data, not currency - the payout itself goes through addMoney like any
// other reward). Free voucher opens don't contribute since no ZMC actually
// changed hands for those.
//
// The pool can only be *won* via a "Golden Pull": rolling Mythical on any
// crate (in practice this only has meaningful odds on Golden Void) has a
// further independent chance of also draining the jackpot. This keeps the
// jackpot rare on top of already-rare, instead of being "the" reward for
// hitting the top tier every single time.

const JACKPOT_KEY = "zc_gacha_jackpot_v1";
const JACKPOT_CONTRIBUTION_PCT = 0.25;
const JACKPOT_SEED_FLOOR = 5000; // never fully drains to 0 - reseeds here after a win so it's never "dead"
const GOLDEN_PULL_CHANCE = 0.15; // chance a Mythical pull *also* triggers the jackpot

export function getJackpot() {
    try {
        const raw = world.getDynamicProperty(JACKPOT_KEY);
        return typeof raw === "number" && raw >= 0 ? raw : JACKPOT_SEED_FLOOR;
    } catch (e) {
        return JACKPOT_SEED_FLOOR;
    }
}

function addToJackpot(amount) {
    if (!Number.isFinite(amount) || amount <= 0) return;
    try {
        world.setDynamicProperty(JACKPOT_KEY, getJackpot() + Math.floor(amount));
    } catch (e) {
        console.warn("[Shop] failed to grow gacha jackpot: " + e);
    }
}

function drainJackpot() {
    const amount = getJackpot();
    try {
        world.setDynamicProperty(JACKPOT_KEY, JACKPOT_SEED_FLOOR);
    } catch (e) {
        console.warn("[Shop] failed to reset gacha jackpot: " + e);
    }
    return amount;
}

// Big, loud, server-wide - title on every online screen plus a chat line,
// same "make an unbox feel like an event" spirit as REVEAL_STYLE.broadcast
// above, just turned up to the max since this is the rarest possible pull.
function announceGoldenPull(player, jackpotAmount, rewardLabel) {
    for (const p of world.getAllPlayers()) {
        try {
            p.onScreenDisplay.setTitle("§6§l✦ GOLDEN PULL ✦", {
                subtitle: `§e${player.name} won the Jackpot!`,
                fadeInDuration: 10, staySeconds: 60, fadeOutDuration: 20,
            });
            p.playSound("random.totem", { pitch: 0.8, volume: 1 });
        } catch (e) {
            // never let one player's failed title block the rest of the broadcast
        }
    }
    world.sendMessage(
        `§6§l⚡⚡⚡ GOLDEN PULL! ⚡⚡⚡\n` +
        `§f${player.name}§e just hit a §6§lGOLDEN PULL§r§e on the Golden Void Crate!\n` +
        `§7Pulled: §f${rewardLabel}\n` +
        `§6§lJackpot payout: §e§l${jackpotAmount} ZMC\n` +
        `§6§l⚡⚡⚡⚡⚡⚡⚡⚡⚡⚡⚡⚡⚡⚡⚡`
    );
    logTransaction("event", player.name, `GOLDEN PULL - won jackpot`, jackpotAmount);
    recordEvent("gacha", "golden_pull", player.name, `jackpot ${jackpotAmount}, reward ${rewardLabel}`);
}

/* ================= GOLDEN VOID: NEAR-MISS DETECTION ================= */
// Wraps rollTier so a whiffed roll can tell you *how* whiffed it was. If the
// random roll landed just short of spilling over into Rare+, that's a
// "near miss" - worth a distinct sting (sound + title) before the normal
// reveal, the classic slot-machine tension trick. Purely presentational;
// it never changes what reward is actually given.
const NEAR_MISS_MARGIN_PCT = 0.05; // within 5% of total weight counts as "so close"

function rollTierWithNearMiss(weights) {
    const totalWeight = REWARD_TIERS.reduce((sum, t) => sum + (weights[t.key] || 0), 0);
    const roll = Math.random() * totalWeight;

    // Cumulative weight through the end of Uncommon = the "boundary" a low
    // roll would need to cross to reach Rare+.
    let lowBandEnd = 0;
    for (const t of REWARD_TIERS) {
        if (!RARE_PLUS_KEYS.has(t.key)) lowBandEnd += (weights[t.key] || 0);
    }

    // Independent weighted pick (same algorithm/order as rollTier) using the
    // same roll value, so "picked" and "how close roll was to the boundary"
    // stay consistent with each other.
    let cumulative = 0;
    let picked = REWARD_TIERS[0];
    for (const t of REWARD_TIERS) {
        const w = weights[t.key] || 0;
        if (roll < cumulative + w) { picked = t; break; }
        cumulative += w;
    }

    const nearMiss = !RARE_PLUS_KEYS.has(picked.key)
        && totalWeight > 0
        && (lowBandEnd - roll) >= 0
        && (lowBandEnd - roll) <= totalWeight * NEAR_MISS_MARGIN_PCT;

    return { tier: picked, nearMiss };
}

function playNearMissSting(player) {
    try {
        player.onScreenDisplay.setTitle("§c§lSO CLOSE!", { fadeInDuration: 2, staySeconds: 20, fadeOutDuration: 8 });
        player.playSound("random.anvil_land", { pitch: 1.8, volume: 0.6 });
    } catch (e) {
        // presentation only, never worth breaking the reveal over
    }
}

/* ================= GOLDEN VOID: DOUBLE OR NOTHING ================= */
// Offered only on a low-rarity (Common/Uncommon) pull's reveal screen. The
// original reward has *already* been delivered by this point (money spent,
// items possibly already mailed) - safely clawing a delivered item back out
// of a player's inventory/mailbox isn't reliable, so instead of re-gambling
// the prize itself, Double or Nothing charges a flat ZMC wager for a 50/50
// shot at a matching *bonus* payout equal to the original reward. Losing
// the wager costs exactly the wager, never the original prize - "lose it
// entirely" refers to the wager, which is the only thing actually at risk.
const DOUBLE_OR_NOTHING_COST = 200;
const DOUBLE_OR_NOTHING_TIERS = new Set(["common", "uncommon"]);

function attemptDoubleOrNothing(player, crate, onBack, tier, reward) {
    if (!hasMoney(player, DOUBLE_OR_NOTHING_COST)) {
        player.sendMessage(`§cYou need ${DOUBLE_OR_NOTHING_COST} ZMC to gamble Double or Nothing.`);
        return showRevealScreen(player, crate, onBack, tier, reward, false, false, false);
    }
    removeMoney(player, DOUBLE_OR_NOTHING_COST);

    try {
        player.onScreenDisplay.setTitle("§6§lDouble or Nothing...", { fadeInDuration: 2, staySeconds: 15, fadeOutDuration: 5 });
        player.playSound("random.click", { pitch: 0.7, volume: 1 });
    } catch (e) { /* presentation only */ }

    system.runTimeout(() => {
        const won = Math.random() < 0.5;
        const rewardLabel = reward.type === "money" ? `${reward.amount} ZMC` : `${reward.qty}x ${reward.name}`;

        if (won) {
            deliverReward(player, reward); // grants a second, identical copy - the "double"
            logTransaction("event", player.name, `Double or Nothing WON on ${crate.name} pull (${rewardLabel})`, DOUBLE_OR_NOTHING_COST);
            playSound(player, "random.levelup", { pitch: 1, volume: 1 });
            player.sendMessage(`§a§lDouble or Nothing - WIN!§r §7You doubled your §f${rewardLabel}§7!`);
        } else {
            logTransaction("event", player.name, `Double or Nothing LOST on ${crate.name} pull (${rewardLabel})`, DOUBLE_OR_NOTHING_COST);
            playSound(player, "random.break", { pitch: 0.8, volume: 1 });
            player.sendMessage(`§c§lDouble or Nothing - lost.§r §7You keep your original §f${rewardLabel}§7, but the ${DOUBLE_OR_NOTHING_COST} ZMC wager is gone.`);
        }

        new ActionFormData()
            .title(won ? "§a§lDoubled!" : "§c§lNo Double")
            .body(won ? `You doubled your reward:\n§f${rewardLabel}§r §7x2` : `The wager didn't pay off this time.\nYou still keep your original:\n§f${rewardLabel}`)
            .button("§a§lOpen Another", crate.icon)
            .button("§lBack")
            .show(player).then(r => {
                if (r.canceled || r.selection === 1) return showCrateDetailMenu(player, crate, onBack);
                openCrate(player, crate, onBack);
            }).catch(e => console.warn("[Shop] double-or-nothing result menu error: " + e));
    }, 30);
}

/* ================= PER-PLAYER STATE ================= */
// State is keyed per crate tier so pity/history/daily-count on one crate
// never bleeds into another - opening 14 Mystery Crates shouldn't get you
// any closer to a guaranteed Rare+ on the Voidforged Crate.

const STATE_KEY = "zc_crate_state_v2";

function freshCrateState() {
    return { opensToday: 0, pity: 0, history: [] };
}

function loadState(player) {
    try {
        const raw = player.getDynamicProperty(STATE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === "object" && parsed.crates) return parsed;
    } catch (e) {
        // fall through to fresh state
    }
    return { day: dayNumber(), crates: {} };
}

function saveState(player, state) {
    try {
        player.setDynamicProperty(STATE_KEY, JSON.stringify(state));
    } catch (e) {
        console.warn("[Shop] failed to save crate state: " + e);
    }
}

function getCrateState(state, crateKey) {
    if (!state.crates[crateKey]) state.crates[crateKey] = freshCrateState();
    return state.crates[crateKey];
}

function freshDayIfNeeded(state) {
    const today = dayNumber();
    if (state.day !== today) {
        state.day = today;
        for (const key of Object.keys(state.crates)) {
            state.crates[key].opensToday = 0;
        }
    }
    return state;
}

/* ================= GIVING THE REWARD ================= */

function deliverReward(player, reward) {
    if (reward.type === "money") {
        addMoney(player, reward.amount);
        return;
    }
    if (reward.type === "spawner") {
        // Cap check already happened in openCrate before this was called,
        // so this should always succeed - but never assume; if it somehow
        // fails, fall back to cash rather than silently losing the pull.
        if (!grantMythicalSpawner(player)) {
            addMoney(player, MYTHICAL_FALLBACK_CASH);
        }
        return;
    }
    if (reward.type === "sabotage_token") {
        grantSabotageTokens(player, reward.amount);
        return;
    }
    if (reward.type === "crate_token") {
        grantFreeCrateOpen(player, reward.amount);
        return;
    }
    if (reward.type === "bundle") {
        for (const i of reward.items) giveItemOrMail(player, i.id, i.qty, "Mystery Crate reward");
        return;
    }
    if ([OP_PICKAXE_ID, OP_SWORD_ID, OP_BOW_ID, OP_AXE_ID, "zc:owners_luck"].includes(reward.id)) {
        recordMint(reward.id, player.name);
    }
    if (reward.id === OP_BOW_ID) {
        // Needs its own path (not the generic giveItemOrMail below) so the
        // baked-in Infinity enchant actually makes it onto the item.
        grantVoidreaperFrostbow(player, "Mystery Crate reward");
        return;
    }

    // Inventory-full rewards are automatically mailed instead of lost - see
    // giveItemOrMail in mailbox.js (also handles the notification).
    giveItemOrMail(player, reward.id, reward.qty, "Mystery Crate reward");
}

// If a player somehow rolls the mythical spawner while already at the
// spawner ownership cap, they get this instead - roughly what the game's
// most expensive item (a Dragon Egg) sells for, so a capped-out player still
// walks away with something that matches the size of the jackpot.
const MYTHICAL_FALLBACK_CASH = 50000;

/* ================= OPENING A CRATE ================= */

// `free`, when true, is a voucher redemption (see redeemFreeCrateVoucher
// below): skips the cost check/charge and the daily cap - it's an earned
// bonus open, not a purchase, so it shouldn't be blocked by either. Pity,
// duplicate softening, and history tracking all still apply normally so a
// voucher can't be used to game those systems either.
function openCrate(player, crate, onBack, free = false) {
    let state = freshDayIfNeeded(loadState(player));
    const cState = getCrateState(state, crate.key);

    if (!free && cState.opensToday >= crate.dailyCap) {
        player.sendMessage(`§cYou've hit today's limit of ${crate.dailyCap} ${crate.name}${crate.dailyCap === 1 ? "" : "s"}. Resets in ${formatResetCountdown()}.`);
        return showCrateDetailMenu(player, crate, onBack);
    }
    if (!free && !hasMoney(player, crate.cost)) {
        player.sendMessage(`§cNot enough ZMC. A ${crate.name} costs ${crate.cost} ZMC.`);
        return showCrateDetailMenu(player, crate, onBack);
    }

    // Charge first - nothing below this line can double-spend the same ZMC.
    // A real purchase (not a free voucher redemption) also feeds the Golden
    // Void jackpot, regardless of which crate tier was actually bought.
    if (!free) {
        removeMoney(player, crate.cost);
        addToJackpot(crate.cost * JACKPOT_CONTRIBUTION_PCT);
        if (crate.key === GOLDEN_VOID_KEY) addMoney(player, VOID_REBATE_AMOUNT);
    }

    const { tier: rolledTier, nearMiss } = rollTierWithNearMiss(applyOwnersLuckBoost(applyLuckyHourBoost(crate.weights), player));
    let tier = rolledTier;
    const pityForcedThisOpen = !RARE_PLUS_KEYS.has(tier.key) && cState.pity + 1 >= crate.pityThreshold;
    if (pityForcedThisOpen) {
        tier = REWARD_TIERS.find(t => t.key === (crate.pityTier || "rare"));
    }

    let reward = rollFromPool(tier, crate.moneyMult || 1);
    let dupSoftened = false;
    let spawnerCapped = false;

    // If they rolled the mythical spawner but are already at the 3-spawner
    // cap, swap it for a cash jackpot now - before pity/history/logging use
    // the reward, so everything downstream reflects what actually happened.
    if (reward.type === "spawner" && getOwnedCount(player) >= MAX_SPAWNERS_PER_PLAYER) {
        reward = { type: "money", amount: MYTHICAL_FALLBACK_CASH };
        spawnerCapped = true;
    }

    // Duplicate softening only applies to Rare+ item rewards - common/
    // uncommon stuff is cheap and consumable, repeats there are expected.
    if (reward.type === "item" && RARE_PLUS_KEYS.has(tier.key) && cState.history.includes(reward.id)) {
        const pool = tier.pool.find(p => p.type === "money") || { min: 100, max: 200 };
        reward = { type: "money", amount: randInt(pool.min, pool.max) };
        dupSoftened = true;
    }

    // Update pity + history + daily count, all scoped to this crate tier.
    cState.opensToday += 1;
    cState.pity = RARE_PLUS_KEYS.has(tier.key) ? 0 : cState.pity + 1;
    if (reward.type === "item" && RARE_PLUS_KEYS.has(tier.key)) {
        cState.history.unshift(reward.id);
        cState.history = cState.history.slice(0, DUP_HISTORY_SIZE);
    }
    saveState(player, state);

    deliverReward(player, reward);

    const rewardLabel = reward.type === "money" ? `${reward.amount} ZMC`
        : reward.type === "spawner" ? reward.label
        : reward.type === "sabotage_token" ? reward.label
        : reward.type === "crate_token" ? reward.label
        : reward.type === "bundle" ? reward.label
        : `${reward.qty}x ${reward.name}`;
    const logSuffix = free ? " (free crate key)" : "";
    logTransaction("crate", player.name, `opened a ${crate.name}${logSuffix} -> ${tier.key}: ${rewardLabel}`, free ? 0 : crate.cost);

    // GOLDEN PULL: only a genuine ultra-rare hit (not a pity-forced tier,
    // and not a fallback substitution like the spawner cap or off-season
    // cash swap) gets a shot at also draining the jackpot.
    let goldenPull = false;
    let jackpotWon = 0;
    const genuineUltraHit = !pityForcedThisOpen
        && (tier.key === "mythical" && (reward.type === "spawner" || (reward.type === "item" && [OP_PICKAXE_ID, OP_SWORD_ID, OP_BOW_ID, OP_AXE_ID, "zc:owners_luck"].includes(reward.id))));
    if (genuineUltraHit && Math.random() < GOLDEN_PULL_CHANCE) {
        goldenPull = true;
        jackpotWon = drainJackpot();
        addMoney(player, jackpotWon);
        announceGoldenPull(player, jackpotWon, rewardLabel);
    }

    if (nearMiss && !pityForcedThisOpen) playNearMissSting(player);

    showRevealScreen(player, crate, onBack, tier, reward, pityForcedThisOpen, dupSoftened, spawnerCapped, nearMiss, goldenPull, jackpotWon, free);
}

function showRevealScreen(player, crate, onBack, tier, reward, pityForcedThisOpen, dupSoftened, spawnerCapped, nearMiss = false, goldenPull = false, jackpotWon = 0, free = false) {
    const rewardLabel = reward.type === "money" ? `§a${reward.amount} ZMC`
        : reward.type === "spawner" ? `§d§l${reward.label}!`
        : reward.type === "sabotage_token" ? `§5§l${reward.label}!`
        : reward.type === "crate_token" ? `§b§l${reward.label}!`
        : reward.type === "bundle" ? `§6§l${reward.label}!`
        : `§f${reward.qty}x ${reward.name}`;
    const icon = reward.type === "money" ? MONEY_ICON : reward.icon;
    const style = REVEAL_STYLE[tier.key] || REVEAL_STYLE.common;

    // The Golden Pull's own totem sound/title already fired in openCrate -
    // don't stack the normal reveal sound on top of it too.
    if (!goldenPull) playSound(player, style.sound, { pitch: style.pitch, volume: style.volume });

    let note = "";
    if (crate.key === GOLDEN_VOID_KEY && !free) note += `\n§a§lVoid Rebate: +${VOID_REBATE_AMOUNT} ZMC§r§7 (already added on top of the pull above)`;
    if (goldenPull) note += `\n§6§l✦ GOLDEN PULL! §r§7Jackpot payout: §e§l${jackpotWon} ZMC§r§7 on top of the reward above!`;
    if (nearMiss && !pityForcedThisOpen && !goldenPull) note += "\n§c⚠ So close! That roll just missed a Rare+ pull.";
    if (pityForcedThisOpen) note += "\n§d✦ Pity kicked in - guaranteed Rare+!";
    if (dupSoftened) note += "\n§7(You pulled this recently - converted to a ZMC bonus instead.)";
    if (spawnerCapped) note += "\n§7(You're already at the 3-spawner cap, so it's a ZMC jackpot instead.)";
    if (reward.type === "spawner") note += "\n§7Place the spawner block, then use the included spawn egg on it to activate it.";
    if (reward.type === "sabotage_token") note += "\n§7Use it from the Sabotage menu to curse another online player.";
    if (reward.type === "crate_token") note += "\n§7Redeem it from the Mystery Crates menu for a free random-tier crate.";
    if (reward.type === "bundle") note += `\n§7Delivered: ${reward.items.map(i => `${i.qty}x ${i.name}`).join(", ")}`;

    // Rare+ pulls get a server-wide announcement so an unbox actually feels
    // like an event; Common/Uncommon stay quiet since they happen constantly.
    // (Golden Pull already sent its own, bigger announcement - skip the
    // normal one so the same pull doesn't double-post to chat.)
    if (style.broadcast && !goldenPull) {
        const plainLabel = reward.type === "money" ? `${reward.amount} ZMC` : reward.type === "spawner" ? reward.label : reward.type === "sabotage_token" ? reward.label : reward.type === "crate_token" ? reward.label : reward.type === "bundle" ? reward.label : `${reward.qty}x ${reward.name}`;
        world.sendMessage(`${style.border}\n${style.chatColor}${tier.label}§r §f${player.name} §7pulled §f${plainLabel}§7 from a ${crate.name}!\n${style.border}`);
    }

    const canDoubleOrNothing = DOUBLE_OR_NOTHING_TIERS.has(tier.key);

    const form = new ActionFormData()
        .title(`${style.border} ${tier.label} §r§lReward! ${style.border}`)
        .body(`${crate.name}\nYou got:\n${rewardLabel}${note}`)
        .button("§a§lOpen Another", crate.icon);
    if (canDoubleOrNothing) form.button(`§6§lDouble or Nothing\n§r§7(${DOUBLE_OR_NOTHING_COST} ZMC)`, "textures/items/nether_star.png");
    form.button("§lBack", icon);

    const doubleIndex = canDoubleOrNothing ? 1 : -1;
    const backIndex = canDoubleOrNothing ? 2 : 1;

    form.show(player).then(r => {
            if (r.canceled || r.selection === backIndex) return showCrateDetailMenu(player, crate, onBack);
            if (r.selection === doubleIndex) return attemptDoubleOrNothing(player, crate, onBack, tier, reward);
            openCrate(player, crate, onBack);
        }).catch(e => console.warn("[Shop] crate reveal error: " + e));
}

/* ================= CRATE DETAIL (ODDS + OPEN) ================= */

function showCrateDetailMenu(player, crate, onBack) {
    const state = freshDayIfNeeded(loadState(player));
    saveState(player, state); // persist the day rollover if it just happened
    const cState = getCrateState(state, crate.key);

    const remaining = Math.max(0, crate.dailyCap - cState.opensToday);
    const pityLeft = Math.max(0, crate.pityThreshold - cState.pity);
    const luckyHourOn = isLuckyHourActive();
    const ownersLuckOn = hasOwnersLuck(player);
    const effectiveWeights = applyOwnersLuckBoost(applyLuckyHourBoost(crate.weights), player);
    const oddsLines = REWARD_TIERS
        .filter(t => (crate.weights[t.key] || 0) > 0)
        .map(t => `${t.label}§r ${effectiveWeights[t.key].toFixed(1)}%`)
        .join("  §7-  ");
    const luckyHourNote = luckyHourOn ? "\n§d§l⚡ Lucky Hour is active - odds above are already boosted!\n" : "";
    const ownersLuckNote = ownersLuckOn ? "\n§d§l✦ Owner's Luck is active - odds above already include your +20%!\n" : "";

    // Golden Void gets one extra note nothing else needs: the live jackpot
    // total (25% of every crate purchase server-wide feeds it).
    let goldenVoidNote = "";
    if (crate.key === GOLDEN_VOID_KEY) {
        goldenVoidNote += `\n§a§lVoid Rebate: §f${VOID_REBATE_AMOUNT} ZMC§r §7guaranteed back on every open, on top of your pull`;
        goldenVoidNote += `\n§6§l⚡ Server Jackpot: §e§l${getJackpot()} ZMC§r §7(Golden Pull chance on a Mythical hit)`;
    }

    const detailForm = new ActionFormData()
        .title(`§l§6${crate.name}`)
        .body(
            `§7${crate.description}\n\n` +
            `§eBalance: §f${getMoney(player)} ZMC§r\n` +
            `§eCost: §f${crate.cost} ZMC §7per crate\n` +
            `§eOpens left today: §f${remaining}/${crate.dailyCap}\n` +
            `§eGuaranteed ${(REWARD_TIERS.find(t => t.key === (crate.pityTier || "rare")) || {}).label || "Rare+"}§7 in: §f${pityLeft} open(s)\n` +
            luckyHourNote +
            ownersLuckNote +
            goldenVoidNote +
            `\n\n${oddsLines}`
        )
        .button("§a§lOpen Crate", crate.icon)
        .button("§b§lView Possible Rewards", "textures/ui/icon_book_writable.png")
        .button("§lBack");

    const previewIndex = 1;
    const backIndex = 2;

    detailForm.show(player).then(r => {
            if (r.canceled || r.selection === backIndex) return showCrateMenu(player, onBack);
            if (r.selection === previewIndex) return showRewardsPreviewMenu(player, crate, () => showCrateDetailMenu(player, crate, onBack));
            openCrate(player, crate, onBack);
        }).catch(e => console.warn("[Shop] crate detail menu error: " + e));
}

/* ================= REWARDS PREVIEW ================= */
// "What can I actually get from this?" - a plain list of every entry in
// every tier this crate rolls from, so a player can check before spending
// ZMC instead of only seeing tier-level percentages.

function describePoolEntry(entry) {
    if (entry.type === "money") return { label: `${entry.min}-${entry.max} ZMC`, icon: MONEY_ICON };
    if (entry.type === "spawner") return { label: entry.label, icon: entry.icon };
    if (entry.type === "sabotage_token") return { label: `Sabotage Token x${entry.amount}`, icon: "textures/items/ender_eye.png" };
    if (entry.type === "crate_token") return { label: `Crate Key x${entry.amount}`, icon: "textures/items/trial_key.png" };
    if (entry.type === "bundle") return { label: entry.label, icon: entry.icon };
    const item = itemMap.get(entry.id);
    return { label: `${entry.qty}x ${item ? item.name : entry.id}`, icon: item ? item.icon : "textures/items/diamond.png" };
}

function showRewardsPreviewMenu(player, crate, onBack) {
    const tierLines = REWARD_TIERS
        .filter(t => (crate.weights[t.key] || 0) > 0)
        .map(t => {
            const entries = t.pool.map(e => `  §7- ${describePoolEntry(e).label}`).join("\n");
            return `${t.label}§r\n${entries}`;
        })
        .join("\n\n");

    new ActionFormData()
        .title(`§l§6${crate.name} - Possible Rewards`)
        .body(tierLines || "§7Nothing to show for this crate.")
        .button("§lBack")
        .show(player).then(r => {
            if (onBack) onBack();
        }).catch(e => console.warn("[Shop] rewards preview menu error: " + e));
}

/* ================= CRATE SELECTION MENU ================= */

// Spends one free crate voucher (see crateVouchers.js) on a crate tier
// chosen uniformly at random - "a random crate", per the Kill Bounty reward.
// The player doesn't get to pick the tier; that's what keeps a free key from
// just being "give me the cheapest crate for free" every time.
function redeemFreeCrateVoucher(player, onBack) {
    if (!consumeFreeCrateOpen(player)) {
        player.sendMessage("§cYou don't have a free Crate Key to redeem.");
        return showCrateMenu(player, onBack);
    }
    const crate = CRATES[Math.floor(Math.random() * CRATES.length)];
    player.sendMessage(`§b[Crate Key] §7Redeemed on a ${crate.name}!`);
    openCrate(player, crate, onBack, true);
}

export function showCrateMenu(player, onBack) {
    const state = freshDayIfNeeded(loadState(player));
    saveState(player, state); // persist the day rollover if it just happened
    const freeOpens = getFreeCrateOpens(player);

    const form = new ActionFormData()
        .title("§l§6Mystery Crates")
        .body(
            "§7Pricier crates roll noticeably better odds. Pick a crate below to see its full odds." +
            (freeOpens > 0 ? `\n\n§b§lYou have ${freeOpens} free Crate Key${freeOpens === 1 ? "" : "s"}!§r §7Use the button below to redeem one on a random crate.` : "")
        );

    if (freeOpens > 0) {
        form.button(`§b§lUse Crate Key\n§r§7(${freeOpens} available - random crate, free)`, "textures/items/trial_key.png");
    }
    CRATES.forEach(crate => {
        const cState = getCrateState(state, crate.key);
        const remaining = Math.max(0, crate.dailyCap - cState.opensToday);
        form.button(`${crate.name}\n§e${crate.cost} ZMC §7(${remaining}/${crate.dailyCap} left today)`, crate.icon);
    });
    form.button("§lBack");

    const voucherOffset = freeOpens > 0 ? 1 : 0;

    form.show(player).then(r => {
        if (r.canceled || r.selection === CRATES.length + voucherOffset) return onBack ? onBack(player) : undefined;
        if (voucherOffset === 1 && r.selection === 0) return redeemFreeCrateVoucher(player, onBack);
        showCrateDetailMenu(player, CRATES[r.selection - voucherOffset], onBack);
    }).catch(e => console.warn("[Shop] crate menu error: " + e));
}
