// "Crate Key" vouchers - a free random-tier crate open, earned as a reward
// (currently only from the Kill Bounty event in randomEvents.js) rather than
// bought. Kept in its own module instead of living in gacha.js so that
// randomEvents.js (which needs to grant one) and gacha.js (which needs to
// read/redeem one) don't end up importing each other.

const VOUCHER_KEY = "zc_free_crate_opens";

export function getFreeCrateOpens(player) {
    const raw = player.getDynamicProperty(VOUCHER_KEY);
    return typeof raw === "number" && raw > 0 ? raw : 0;
}

export function grantFreeCrateOpen(player, amount = 1) {
    try {
        const current = getFreeCrateOpens(player);
        player.setDynamicProperty(VOUCHER_KEY, current + amount);
    } catch (e) {
        console.warn("[Shop] failed to grant crate voucher: " + e);
    }
}

// Spends one voucher if available. Returns true if one was consumed, false
// if the player had none - callers must check the return value before
// treating the open as free.
export function consumeFreeCrateOpen(player) {
    const current = getFreeCrateOpens(player);
    if (current <= 0) return false;
    try {
        player.setDynamicProperty(VOUCHER_KEY, current - 1);
        return true;
    } catch (e) {
        console.warn("[Shop] failed to consume crate voucher: " + e);
        return false;
    }
}
