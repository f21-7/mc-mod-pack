// Passive income: small automatic ZMC rewards for mining valuable ore and
// harvesting mature crops - on top of whatever the player chooses to sell
// at the shop. Also feeds the "blocks mined" / "crops harvested" stats used
// by achievements.js and profile.js. (Fishing income was removed - see note
// at the bottom of this file.)

import { world } from "@minecraft/server";
import { addMoney, incrementBlocksMined, incrementCropsHarvested } from "./money";
import { checkAchievements } from "./achievements";
import { incrementQuestProgress } from "./dailyQuests";

/* ================= MINING ================= */
// Only valuable/ore blocks pay out - stone/dirt/etc. would make this an
// infinite-money exploit. Values are deliberately modest since players can
// still sell the raw materials at the shop on top of this.
const ORE_REWARDS = {
    "minecraft:coal_ore": 1,
    "minecraft:deepslate_coal_ore": 1,
    "minecraft:copper_ore": 1,
    "minecraft:deepslate_copper_ore": 1,
    "minecraft:iron_ore": 2,
    "minecraft:deepslate_iron_ore": 2,
    "minecraft:gold_ore": 3,
    "minecraft:deepslate_gold_ore": 3,
    "minecraft:nether_gold_ore": 2,
    "minecraft:redstone_ore": 2,
    "minecraft:deepslate_redstone_ore": 2,
    "minecraft:lapis_ore": 2,
    "minecraft:deepslate_lapis_ore": 2,
    "minecraft:diamond_ore": 6,
    "minecraft:deepslate_diamond_ore": 6,
    "minecraft:emerald_ore": 7,
    "minecraft:deepslate_emerald_ore": 7,
    "minecraft:nether_quartz_ore": 2,
    "minecraft:ancient_debris": 12,
};

// Mature-age crops that pay out on harvest. age_7 crops use growth === 7,
// beetroot/nether wart cap at 3. Bamboo/melons/pumpkins/sugar cane don't use
// an age state the same way, so they're intentionally left out of this list
// (still fully sellable at the shop as normal).
const CROP_MAX_AGE = {
    "minecraft:wheat": 7,
    "minecraft:carrots": 7,
    "minecraft:potatoes": 7,
    "minecraft:beetroot": 3,
    "minecraft:nether_wart": 3,
};
const CROP_REWARD = 1;

// Blocks mined stat counts everything (for the "blocks mined" leaderboard
// stat), regardless of whether it paid out ZMC.
world.afterEvents.playerBreakBlock.subscribe(event => {
    try {
        const { player, brokenBlockPermutation } = event;
        const typeId = brokenBlockPermutation.type.id;

        incrementBlocksMined(player);
        incrementQuestProgress(player, "mine", 1);

        const oreReward = ORE_REWARDS[typeId];
        if (oreReward) {
            addMoney(player, oreReward);
            player.onScreenDisplay.setActionBar(`§a+${oreReward} ZMC §7(mining)`);
        }

        const maxAge = CROP_MAX_AGE[typeId];
        if (maxAge !== undefined) {
            const age = brokenBlockPermutation.getState("growth");
            if (age === maxAge) {
                incrementCropsHarvested(player);
                incrementQuestProgress(player, "farm", 1);
                addMoney(player, CROP_REWARD);
                player.onScreenDisplay.setActionBar(`§a+${CROP_REWARD} ZMC §7(farming)`);
            }
        }

        checkAchievements(player);
    } catch (e) {
        // non-fatal, passive income is a bonus feature
    }
});

/* ================= FISHING (removed) ================= */
// Fishing passive income was removed - it relied on a proximity heuristic
// (nearby dropped item + holding a rod = "catch") that could misfire and
// hand out free ZMC without an actual catch. The "fish caught" stat and its
// achievements (achievements.js: fish_5 ... fish_750) are left in place but
// will simply stay at 0 / unobtainable unless a real catch event is wired
// back up later. incrementFishCaught is still exported from money.js in
// case that happens.
