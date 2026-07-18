// Chunk-based Land Claims. Players buy a 3x3 block of chunks (48x48, full
// build height) centered on whatever chunk they're standing in when they
// buy - so the claim grows out around them instead of using just their
// single 16x16 chunk. It's still measured in real chunks (floor(x/16),
// floor(z/16)) rather than free-form corners, which keeps claim lookups for
// the bouncer/grief-protection systems a single dynamic property read
// instead of a scan over every claim on the server.
//
// Storage layout:
//   - Each of the 9 member chunks in a claimed plot gets its own WORLD
//     dynamic property ("zc_claim_<dim>_<cx>_<cz>") holding an IDENTICAL
//     copy of the plot's data: { owner, trusted[], name, claimedAt,
//     dimensionId, cx, cz (plot center), y, chunks[] (all 9 member keys) }.
//     Duplicating the record across all 9 keys keeps every lookup a single
//     O(1) property read no matter which of the 9 chunks a player/block is
//     in - the alternative (one canonical record + pointers) would need two
//     reads for 8 of every 9 lookups, which runs constantly in the bouncer.
//   - Each PLAYER also keeps a small "zc_myclaims" property listing the
//     center-chunk key of every plot they own, so "My Claims" doesn't need
//     to scan the whole world's dynamic properties to find them.

import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { getMoney, addMoney, removeMoney, hasMoney, refundMoney } from "./money";
import { isAdmin } from "./admin";
import { logTransaction } from "./transactionLog";
import { mineOverlapsXZ } from "./mine";
import { pickPlayer } from "./playerPicker";

const CLAIM_RADIUS_CHUNKS = 1; // chunks extending outward from the center chunk in each direction
const PLOT_SIZE_CHUNKS = CLAIM_RADIUS_CHUNKS * 2 + 1; // 3 -> a 3x3 grid of chunks
const PLOT_SIZE_BLOCKS = PLOT_SIZE_CHUNKS * 16; // 48 -> a 48x48 plot
export const CLAIM_COST = 5000; // ZMC per plot (3x3 chunks)
const UNCLAIM_REFUND_RATE = 0.5; // fraction of CLAIM_COST refunded on unclaim
export const MAX_CLAIMS = 10; // plots per player
const MY_CLAIMS_KEY = "zc_myclaims";
const CLAIM_PREFIX = "zc_claim_";
const BOUNCE_INTERVAL_TICKS = 5; // ~4x/sec - responsive without being wasteful
const WARN_COOLDOWN_TICKS = 40; // ~2s between "not allowed here" nags per player

/* ================= STORAGE HELPERS ================= */

function chunkCoords(location) {
    return { cx: Math.floor(location.x / 16), cz: Math.floor(location.z / 16) };
}

function claimKey(dimensionId, cx, cz) {
    return `${dimensionId.replace("minecraft:", "")}_${cx}_${cz}`;
}

// All chunk keys belonging to the plot centered on (cx, cz).
function memberChunkKeys(dimensionId, cx, cz) {
    const keys = [];
    for (let dx = -CLAIM_RADIUS_CHUNKS; dx <= CLAIM_RADIUS_CHUNKS; dx++) {
        for (let dz = -CLAIM_RADIUS_CHUNKS; dz <= CLAIM_RADIUS_CHUNKS; dz++) {
            keys.push(claimKey(dimensionId, cx + dx, cz + dz));
        }
    }
    return keys;
}

// Claims made before plots existed only have a single chunk - this keeps
// every function below working the same for old and new data.
function chunksOf(claim, fallbackKey) {
    if (claim && Array.isArray(claim.chunks) && claim.chunks.length) return claim.chunks;
    return [fallbackKey || claimKey(claim.dimensionId, claim.cx, claim.cz)];
}

// Re-saves an already-loaded claim record to every chunk it covers, so an
// edit (rename, trust list change) made from any one of its 9 chunks shows
// up correctly no matter which member chunk a later lookup happens to hit.
function saveClaimAllChunks(claim) {
    chunksOf(claim).forEach(k => saveClaim(k, claim));
}

function deleteClaimAllChunks(claim, fallbackKey) {
    chunksOf(claim, fallbackKey).forEach(k => deleteClaimData(k));
}

function loadClaim(key) {
    try {
        const raw = world.getDynamicProperty(CLAIM_PREFIX + key);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveClaim(key, data) {
    try {
        world.setDynamicProperty(CLAIM_PREFIX + key, JSON.stringify(data));
    } catch (e) {
        console.warn("[Shop] failed to save claim " + key + ": " + e);
    }
}

function deleteClaimData(key) {
    try {
        world.setDynamicProperty(CLAIM_PREFIX + key, undefined);
    } catch (e) {
        console.warn("[Shop] failed to delete claim " + key + ": " + e);
    }
}

function loadMyClaims(player) {
    try {
        const raw = player.getDynamicProperty(MY_CLAIMS_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) {
        return [];
    }
}

function saveMyClaims(player, list) {
    try {
        player.setDynamicProperty(MY_CLAIMS_KEY, JSON.stringify(list));
    } catch (e) {
        console.warn("[Shop] failed to save claim list for " + player.name + ": " + e);
    }
}

function dimensionShortName(dimensionId) {
    if (dimensionId.includes("nether")) return "Nether";
    if (dimensionId.includes("end")) return "End";
    return "Overworld";
}

/* ================= PERMISSION CHECKS ================= */

// Unclaimed land has no restriction from this system - normal survival rules
// apply. Only a *claimed* chunk gates access.
function canAccess(player, claim) {
    if (!claim) return true;
    if (isAdmin(player)) return true;
    if (claim.owner === player.name) return true;
    if (Array.isArray(claim.trusted) && claim.trusted.includes(player.name)) return true;
    return false;
}

function claimAt(dimensionId, location) {
    const { cx, cz } = chunkCoords(location);
    const key = claimKey(dimensionId, cx, cz);
    return { key, cx, cz, claim: loadClaim(key) };
}

// Pre-teleport gate: other systems (homes.js, tpa.js) call this before
// actually moving a player, so an unauthorized teleport into a claim is
// refused outright instead of landing the player inside for a moment and
// relying on the bouncer to yank them back out afterward.
export function canEnterLocation(player, dimensionId, location) {
    const claim = claimAt(dimensionId, location).claim;
    return canAccess(player, claim);
}

export function claimOwnerAt(dimensionId, location) {
    const claim = claimAt(dimensionId, location).claim;
    return claim ? claim.owner : null;
}

/* ================= BOUNCER (keeps intruders out) ================= */
// Tracks the last location each player was legitimately standing in, so an
// unauthorized player who steps into a claim gets snapped straight back to
// where they came from instead of drifting further in.

const lastSafeLocation = new Map(); // player.id -> {x,y,z,dimensionId}
const warnCooldown = new Map(); // player.id -> tick of last warning

function plotBounds(cx, cz) {
    return {
        minX: (cx - CLAIM_RADIUS_CHUNKS) * 16,
        maxX: (cx + CLAIM_RADIUS_CHUNKS) * 16 + 15,
        minZ: (cz - CLAIM_RADIUS_CHUNKS) * 16,
        maxZ: (cz + CLAIM_RADIUS_CHUNKS) * 16 + 15
    };
}

function pushOutOfPlot(location, claim, cx, cz) {
    // Use the claim's own center if we have it (covers the 3x3 plot); fall
    // back to just the single chunk under the player if there's no claim
    // record to reason about (shouldn't normally happen here).
    const centerCx = claim ? claim.cx : cx;
    const centerCz = claim ? claim.cz : cz;
    const { minX, maxX, minZ, maxZ } = plotBounds(centerCx, centerCz);
    const distLeft = location.x - minX, distRight = maxX - location.x;
    const distBack = location.z - minZ, distFront = maxZ - location.z;
    const min = Math.min(distLeft, distRight, distBack, distFront);
    let x = location.x, z = location.z;
    if (min === distLeft) x = minX - 2;
    else if (min === distRight) x = maxX + 2;
    else if (min === distBack) z = minZ - 2;
    else z = maxZ + 2;
    return { x, y: location.y, z };
}

function warnPlayer(player, claim) {
    const now = system.currentTick;
    const last = warnCooldown.get(player.id) || 0;
    if (now - last < WARN_COOLDOWN_TICKS) return;
    warnCooldown.set(player.id, now);
    const ownerName = (claim && claim.owner) || "someone";
    try {
        player.onScreenDisplay.setActionBar(`§c⛔ This is ${ownerName}'s land - you're not allowed here.`);
    } catch (e) {
        // non-fatal, action bar is a nicety
    }
    try {
        player.playSound("mob.villager.no", { volume: 0.6 });
    } catch (e) {
        // non-fatal
    }
}

function tickBouncer() {
    for (const player of world.getAllPlayers()) {
        try {
            const loc = player.location;
            const dimensionId = player.dimension.id;
            const { cx, cz } = chunkCoords(loc);
            const key = claimKey(dimensionId, cx, cz);
            const claim = loadClaim(key);

            if (canAccess(player, claim)) {
                lastSafeLocation.set(player.id, { x: loc.x, y: loc.y, z: loc.z, dimensionId });
                continue;
            }

            const safe = lastSafeLocation.get(player.id);
            if (safe && safe.dimensionId === dimensionId) {
                player.teleport({ x: safe.x, y: safe.y, z: safe.z }, { dimension: player.dimension });
            } else {
                player.teleport(pushOutOfPlot(loc, claim, cx, cz), { dimension: player.dimension });
            }
            warnPlayer(player, claim);
        } catch (e) {
            // one player's bad state (e.g. mid-respawn) shouldn't stop the sweep
        }
    }
}

export function startClaimBouncer() {
    system.runInterval(tickBouncer, BOUNCE_INTERVAL_TICKS);
}


try {
    world.afterEvents.playerLeave.subscribe(e => {
        lastSafeLocation.delete(e.playerId);
        warnCooldown.delete(e.playerId);
    });
} catch (err) {
    console.warn("[Shop] claims playerLeave cleanup failed to register: " + err);
}

/* ================= GRIEF PREVENTION EVENTS ================= */

try {
    world.beforeEvents.playerBreakBlock.subscribe(e => {
        const claim = claimAt(e.dimension.id, e.block.location).claim;
        if (claim && !canAccess(e.player, claim)) {
            e.cancel = true;
            warnPlayer(e.player, claim);
        }
    });
} catch (err) {
    console.warn("[Shop] claims playerBreakBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerPlaceBlock.subscribe(e => {
        const claim = claimAt(e.dimension.id, e.block.location).claim;
        if (claim && !canAccess(e.player, claim)) {
            e.cancel = true;
            warnPlayer(e.player, claim);
        }
    });
} catch (err) {
    console.warn("[Shop] claims playerPlaceBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerInteractWithBlock.subscribe(e => {
        const claim = claimAt(e.dimension.id, e.block.location).claim;
        if (claim && !canAccess(e.player, claim)) {
            e.cancel = true;
            warnPlayer(e.player, claim);
        }
    });
} catch (err) {
    console.warn("[Shop] claims playerInteractWithBlock hook failed to register: " + err);
}

try {
    world.beforeEvents.playerInteractWithEntity.subscribe(e => {
        const claim = claimAt(e.player.dimension.id, e.target.location).claim;
        if (claim && !canAccess(e.player, claim)) {
            e.cancel = true;
            warnPlayer(e.player, claim);
        }
    });
} catch (err) {
    console.warn("[Shop] claims playerInteractWithEntity hook failed to register: " + err);
}

// Claims are TNT/creeper-proof outright (owner included) - simplest rule
// that can't be gamed by "whoever lit it owns the blast", and it means a
// claim is a genuinely safe place to keep builds and animals.
try {
    world.beforeEvents.explosion.subscribe(e => {
        const blocks = e.getImpactedBlocks();
        const spared = blocks.filter(b => !claimAt(e.dimension.id, b.location).claim);
        if (spared.length !== blocks.length) e.setImpactedBlocks(spared);
    });
} catch (err) {
    console.warn("[Shop] claims explosion hook failed to register: " + err);
}

/* ================= PURCHASE / UNCLAIM ================= */

function purchaseClaim(player, dimensionId, cx, cz, onBack) {
    const centerKey = claimKey(dimensionId, cx, cz);
    const memberKeys = memberChunkKeys(dimensionId, cx, cz);
    const myClaims = loadMyClaims(player);

    if (myClaims.includes(centerKey)) {
        player.sendMessage("§cYou already own this area.");
        return showClaimsMenu(player, onBack);
    }
    if (myClaims.length >= MAX_CLAIMS) {
        player.sendMessage(`§cYou can only own ${MAX_CLAIMS} claims. Unclaim one first.`);
        return showClaimsMenu(player, onBack);
    }
    const taken = memberKeys.find(k => loadClaim(k));
    if (taken) {
        player.sendMessage("§cPart of this area overlaps another player's claim - try a spot further away.");
        return showClaimsMenu(player, onBack);
    }
    const { minX, maxX, minZ, maxZ } = plotBounds(cx, cz);
    if (mineOverlapsXZ(dimensionId, minX, maxX, minZ, maxZ)) {
        player.sendMessage("§cThis area overlaps the mine - try a spot further away.");
        return showClaimsMenu(player, onBack);
    }
    if (!hasMoney(player, CLAIM_COST)) {
        player.sendMessage(`§cYou need ${CLAIM_COST} ZMC to claim this area.`);
        return showClaimsMenu(player, onBack);
    }

    // Ownership is tracked by name, not entity id - entity ids are only
    // valid for the current session and aren't safe to persist for an
    // owner who may be offline for weeks.
    removeMoney(player, CLAIM_COST);
    const claim = {
        owner: player.name,
        trusted: [],
        name: null,
        claimedAt: Date.now(),
        dimensionId,
        cx,
        cz,
        y: Math.round(player.location.y),
        chunks: memberKeys
    };
    memberKeys.forEach(k => saveClaim(k, claim));
    myClaims.push(centerKey);
    saveMyClaims(player, myClaims);
    player.sendMessage(`§aClaimed a ${PLOT_SIZE_BLOCKS}x${PLOT_SIZE_BLOCKS} area for ${CLAIM_COST} ZMC, centered on you. Only you and trusted players can build or interact here.`);
    logTransaction("market", player.name, `claimed plot ${centerKey}`, CLAIM_COST);
    showClaimsMenu(player, onBack);
}

function confirmUnclaim(player, key, onBack) {
    const claim = loadClaim(key);
    if (!claim || claim.owner !== player.name) {
        player.sendMessage("§cYou don't own this claim.");
        return showClaimsMenu(player, onBack);
    }
    const refund = Math.floor(CLAIM_COST * UNCLAIM_REFUND_RATE);
    new ActionFormData()
        .title("§lUnclaim This Area")
        .body(`Give up this ${PLOT_SIZE_BLOCKS}x${PLOT_SIZE_BLOCKS} claim?\n§7You'll be refunded §f${refund} ZMC§7 (${Math.round(UNCLAIM_REFUND_RATE * 100)}% of the claim cost).\n\n§cAnyone will be able to build here afterward.`)
        .button("§c§lUnclaim")
        .button("§lCancel")
        .show(player).then(r => {
            if (r.canceled || r.selection === 1) return showClaimsMenu(player, onBack);
            const centerKey = claimKey(claim.dimensionId, claim.cx, claim.cz);
            deleteClaimAllChunks(claim, key);
            const myClaims = loadMyClaims(player).filter(k => k !== centerKey);
            saveMyClaims(player, myClaims);
            refundMoney(player, refund);
            player.sendMessage(`§7Claim released. Refunded §f${refund} ZMC§7.`);
            logTransaction("market", player.name, `unclaimed plot ${centerKey}`, refund);
            showClaimsMenu(player, onBack);
        }).catch(e => console.warn("[Shop] confirm unclaim error: " + e));
}

/* ================= TRUSTED PLAYERS ================= */

function showTrustedMenu(player, key, onBack) {
    const claim = loadClaim(key);
    if (!claim || claim.owner !== player.name) {
        player.sendMessage("§cYou don't own this claim.");
        return showClaimsMenu(player, onBack);
    }
    const trusted = Array.isArray(claim.trusted) ? claim.trusted : [];

    const form = new ActionFormData()
        .title("§lTrusted Players")
        .body(trusted.length === 0
            ? "§7Nobody is trusted here yet. Trusted players can build and interact freely."
            : "§7Tap a name to remove their access.");
    trusted.forEach(name => form.button(`§c${name}\n§7Tap to remove`, "textures/items/name_tag.png"));
    form.button("§a+ Add Trusted Player", "textures/ui/plus");
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled) return;
        if (r.selection === trusted.length + 1) return showClaimsMenu(player, onBack);
        if (r.selection === trusted.length) return promptAddTrusted(player, key, onBack);
        const name = trusted[r.selection];
        claim.trusted = trusted.filter(n => n !== name);
        saveClaimAllChunks(claim);
        player.sendMessage(`§7Removed §f${name}§7 from this claim.`);
        showTrustedMenu(player, key, onBack);
    }).catch(e => console.warn("[Shop] trusted menu error: " + e));
}

function promptAddTrusted(player, key, onBack) {
    pickPlayer(player, onBack, "§lAdd Trusted Player", "§7Choose a player to trust on this claim.", (target, name) => {
        const claim = loadClaim(key);
        if (!claim || claim.owner !== player.name) return showClaimsMenu(player, onBack);
        if (!name) {
            player.sendMessage("§cEnter a player name.");
            return showTrustedMenu(player, key, onBack);
        }
        if (name.toLowerCase() === player.name.toLowerCase()) {
            player.sendMessage("§cYou already own this claim.");
            return showTrustedMenu(player, key, onBack);
        }
        const trusted = Array.isArray(claim.trusted) ? claim.trusted : [];
        if (trusted.some(n => n.toLowerCase() === name.toLowerCase())) {
            player.sendMessage("§cThat player is already trusted here.");
            return showTrustedMenu(player, key, onBack);
        }
        trusted.push(name);
        claim.trusted = trusted;
        saveClaimAllChunks(claim);
        player.sendMessage(`§aAdded §f${name}§a as trusted on this claim.`);
        showTrustedMenu(player, key, onBack);
    });
}

function promptRenameClaim(player, key, onBack) {
    const claim = loadClaim(key);
    if (!claim || claim.owner !== player.name) return showClaimsMenu(player, onBack);
    new ModalFormData()
        .title("Rename Claim")
        .textField("Claim name", "e.g. Home Base", claim.name || "")
        .show(player).then(r => {
            if (r.canceled) return showClaimsMenu(player, onBack);
            const name = (r.formValues[0] || "").trim().slice(0, 24);
            const fresh = loadClaim(key);
            if (!fresh || fresh.owner !== player.name) return showClaimsMenu(player, onBack);
            fresh.name = name || null;
            saveClaimAllChunks(fresh);
            player.sendMessage(name ? `§aClaim renamed to §f${name}§a.` : "§7Claim name cleared.");
            showClaimsMenu(player, onBack);
        }).catch(e => console.warn("[Shop] rename claim error: " + e));
}

/* ================= MY CLAIMS ================= */

function showMyClaimsMenu(player, onBack) {
    const myClaims = loadMyClaims(player);
    const valid = [];
    myClaims.forEach(key => {
        const claim = loadClaim(key);
        if (claim && claim.owner === player.name) valid.push({ key, claim });
    });
    // Prune any stale keys (claim deleted some other way) so the list stays accurate.
    if (valid.length !== myClaims.length) saveMyClaims(player, valid.map(v => v.key));

    const form = new ActionFormData()
        .title("§l§2My Claims")
        .body(valid.length === 0
            ? "§7You don't own any claimed areas yet."
            : `§7You own ${valid.length}/${MAX_CLAIMS} claims.`);
    valid.forEach(({ claim }) => {
        const label = claim.name || `Plot ${claim.cx}, ${claim.cz}`;
        form.button(`§l${label}\n§7${dimensionShortName(claim.dimensionId)}`, "textures/items/compass_item.png");
    });
    form.button("§lBack");

    form.show(player).then(r => {
        if (r.canceled || r.selection === valid.length) return showClaimsMenu(player, onBack);
        showClaimDetail(player, valid[r.selection].key, onBack);
    }).catch(e => console.warn("[Shop] my claims menu error: " + e));
}

function showClaimDetail(player, key, onBack) {
    const claim = loadClaim(key);
    if (!claim || claim.owner !== player.name) {
        player.sendMessage("§cThat claim no longer exists.");
        return showMyClaimsMenu(player, onBack);
    }
    const label = claim.name || `Plot ${claim.cx}, ${claim.cz}`;
    new ActionFormData()
        .title(`§l${label}`)
        .body(`§7${dimensionShortName(claim.dimensionId)}  |  Trusted: ${(claim.trusted || []).length}`)
        .button("§a§lTeleport", "textures/items/ender_pearl.png")
        .button("§e§lRename", "textures/items/book_enchanted.png")
        .button("§b§lManage Trusted", "textures/items/name_tag.png")
        .button("§c§lUnclaim", "textures/entity/shield.png")
        .button("§lBack")
        .show(player).then(r => {
            if (r.canceled || r.selection === 4) return showMyClaimsMenu(player, onBack);
            if (r.selection === 0) return teleportToClaim(player, claim, onBack);
            if (r.selection === 1) return promptRenameClaim(player, key, () => showMyClaimsMenu(player, onBack));
            if (r.selection === 2) return showTrustedMenu(player, key, () => showMyClaimsMenu(player, onBack));
            if (r.selection === 3) return confirmUnclaim(player, key, () => showMyClaimsMenu(player, onBack));
        }).catch(e => console.warn("[Shop] claim detail error: " + e));
}

function teleportToClaim(player, claim, onBack) {
    try {
        const dimension = world.getDimension(claim.dimensionId);
        const x = claim.cx * 16 + 8;
        const z = claim.cz * 16 + 8;
        player.teleport({ x, y: claim.y || 100, z }, { dimension });
        player.sendMessage(`§aTeleported to §f${claim.name || "your claim"}§a.`);
    } catch (e) {
        player.sendMessage("§cCouldn't teleport there right now - try again in a moment.");
        console.warn("[Shop] claim teleport error: " + e);
    }
    showMyClaimsMenu(player, onBack);
}

/* ================= MAIN MENU ================= */

export function showClaimsMenu(player, onBack) {
    const loc = player.location;
    const dimensionId = player.dimension.id;
    const { key, cx, cz, claim } = claimAt(dimensionId, loc);
    const myClaims = loadMyClaims(player);

    const isOwner = claim && claim.owner === player.name;
    const isTrusted = claim && Array.isArray(claim.trusted) && claim.trusted.includes(player.name);

    let statusLine;
    if (!claim) statusLine = "§7This spot is §funclaimed§7.";
    else if (isOwner) statusLine = "§7This spot is inside §a§lyour claim§7.";
    else if (isTrusted) statusLine = `§7This spot belongs to §f${claim.owner}§7 - §byou're trusted here§7.`;
    else statusLine = `§7This spot is claimed by §f${claim.owner}§7.`;

    const form = new ActionFormData()
        .title("§l§2Land Claims")
        .body(`${statusLine}\n§7Balance: §f${getMoney(player)} ZMC§7  |  Claims: §f${myClaims.length}/${MAX_CLAIMS}`);

    const actions = [];

    if (!claim) {
        form.button(`§a§lClaim This Area\n§7${PLOT_SIZE_BLOCKS}x${PLOT_SIZE_BLOCKS}, centered on you - ${CLAIM_COST} ZMC`, "textures/items/compass_item.png");
        actions.push(() => purchaseClaim(player, dimensionId, cx, cz, onBack));
    } else if (isOwner) {
        form.button("§b§lManage Trusted Players", "textures/items/name_tag.png");
        actions.push(() => showTrustedMenu(player, key, onBack));
        form.button("§e§lRename Claim", "textures/items/book_enchanted.png");
        actions.push(() => promptRenameClaim(player, key, onBack));
        form.button(`§c§lUnclaim This Area\n§7Refund: ${Math.floor(CLAIM_COST * UNCLAIM_REFUND_RATE)} ZMC`, "textures/entity/shield.png");
        actions.push(() => confirmUnclaim(player, key, onBack));
    }

    form.button("§d§lMy Claims", "textures/items/diamond.png");
    actions.push(() => showMyClaimsMenu(player, onBack));
    form.button("§lBack");
    actions.push(() => (onBack ? onBack(player) : undefined));

    form.show(player).then(r => {
        if (r.canceled) return;
        const action = actions[r.selection];
        if (action) action();
    }).catch(e => console.warn("[Shop] claims menu error: " + e));
}
