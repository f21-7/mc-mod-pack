// Merchant's License - a one-time, tiered ZMC sink that permanently boosts
// how much a player earns from selling shop items. Stacks additively with
// the free level-based Merchant's Touch perk (see leveling.js) - together
// they're the two halves of the personal sell-multiplier system. The global
// Double Cash Hour event (randomEvents.js) is a separate, temporary layer
// that applies on top of both. market.js excludes rare/high-value items
// from all three, same convention Double Cash Hour already uses.
//
// Tier is a single stored number (0-3), not a set of purchased flags -
// buying a higher tier just raises it, and you're only ever charged the
// price of the tier you're buying (not every tier below it too).

import { ActionFormData } from "@minecraft/server-ui";
import { getMoney, removeMoney, hasMoney } from "./money";

const LICENSE_TIER_KEY = "zc_merchant_license_tier";

const LICENSE_TIERS = [
    { tier: 1, cost: 5000, bonus: 0.10, name: "Merchant's License I" },
    { tier: 2, cost: 20000, bonus: 0.20, name: "Merchant's License II" },
    { tier: 3, cost: 100000, bonus: 0.35, name: "Merchant's License III" },
];

export function getMerchantLicenseTier(player) {
    try {
        const raw = player.getDynamicProperty(LICENSE_TIER_KEY);
        return typeof raw === "number" && raw >= 0 && raw <= LICENSE_TIERS.length ? raw : 0;
    } catch (e) {
        return 0;
    }
}

function setMerchantLicenseTier(player, tier) {
    try {
        player.setDynamicProperty(LICENSE_TIER_KEY, tier);
    } catch (e) {
        console.warn("[Shop] failed to save merchant license tier for " + player.name + ": " + e);
    }
}

// Personal ZMC-earned bonus from the purchased license tier (0 if none
// bought yet).
export function getLicenseSellBonus(player) {
    const tier = getMerchantLicenseTier(player);
    if (tier <= 0) return 0;
    return LICENSE_TIERS[tier - 1].bonus;
}

function buyLicenseTier(player, tier) {
    const def = LICENSE_TIERS.find(t => t.tier === tier);
    if (!def) return;
    if (!hasMoney(player, def.cost)) {
        player.sendMessage("§cNot enough ZMC for " + def.name + ".");
        return;
    }
    removeMoney(player, def.cost);
    setMerchantLicenseTier(player, tier);
    player.sendMessage(`§aPurchased ${def.name}! §7+${Math.round(def.bonus * 100)}% ZMC from selling, permanently.`);
    try {
        player.playSound("random.levelup");
    } catch (e) {
        // sound is a nicety, never worth breaking a purchase over
    }
}

export function showMerchantLicenseMenu(player, onBack) {
    const currentTier = getMerchantLicenseTier(player);
    const body = currentTier > 0
        ? `§eBalance: §f${getMoney(player)} ZMC\n§7Current: §a${LICENSE_TIERS[currentTier - 1].name} §7(+${Math.round(LICENSE_TIERS[currentTier - 1].bonus * 100)}% sell)\n\n§7Buying a higher tier replaces your current one - you're never charged twice.`
        : `§eBalance: §f${getMoney(player)} ZMC\n§7Permanently boosts ZMC earned from selling shop items. Stacks with your Merchant's Touch level perk. Doesn't apply to rare/high-value items.`;

    const form = new ActionFormData()
        .title("§l§6Merchant's License")
        .body(body);

    for (const t of LICENSE_TIERS) {
        const owned = currentTier >= t.tier;
        const label = owned
            ? `§a✔ ${t.name}\n§7+${Math.round(t.bonus * 100)}% sell §8- Owned`
            : `${t.name}\n§6${t.cost} ZMC §7- +${Math.round(t.bonus * 100)}% sell`;
        form.button(label, "textures/items/paper.png");
    }
    form.button("§lBack", "textures/ui/arrowRight");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection < LICENSE_TIERS.length) {
            const t = LICENSE_TIERS[r.selection];
            if (currentTier < t.tier) {
                buyLicenseTier(player, t.tier);
            }
            showMerchantLicenseMenu(player, onBack);
            return;
        }
        if (onBack) onBack(player);
    }).catch(e => console.warn("[Shop] merchant license menu error: " + e));
}
