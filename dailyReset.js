// Shared "daily reset" clock used by every daily-cap system in the addon:
// PvE kill rewards, PvP steal cap, rare item buy/sell caps, and the gacha
// crate. All of them used to boundary-align on raw UTC midnight, which for
// a server running on US Central time meant resets landed at 7PM/6PM local
// (depending on daylight saving) instead of actual midnight - confusing for
// players trying to figure out when they can go again.
//
// This shifts the boundary to US Central Time (America/Chicago, covers
// Laredo TX) using plain Date/UTC math - deliberately NOT using
// Intl.DateTimeFormat's timeZone option, since that support isn't guaranteed
// across all platforms Minecraft's script engine runs on. DST is computed
// manually from the real US rule (2nd Sunday of March -> 1st Sunday of
// November) so this stays correct year-round without manual updates.

const MS_PER_MINUTE = 60000;
const MS_PER_HOUR = 3600000;
const MS_PER_DAY = 86400000;

function nthSundayOfMonthUTC(year, monthIndex, n) {
    const d = new Date(Date.UTC(year, monthIndex, 1));
    const firstDay = d.getUTCDay(); // 0 = Sunday
    const firstSunday = 1 + ((7 - firstDay) % 7);
    return new Date(Date.UTC(year, monthIndex, firstSunday + (n - 1) * 7));
}

function isCentralDST(nowMs) {
    const year = new Date(nowMs).getUTCFullYear();
    // DST starts 2nd Sunday of March at 2AM CST (= 8AM UTC)
    const dstStart = nthSundayOfMonthUTC(year, 2, 2);
    dstStart.setUTCHours(8, 0, 0, 0);
    // DST ends 1st Sunday of November at 2AM CDT (= 7AM UTC)
    const dstEnd = nthSundayOfMonthUTC(year, 10, 1);
    dstEnd.setUTCHours(7, 0, 0, 0);
    return nowMs >= dstStart.getTime() && nowMs < dstEnd.getTime();
}

// -6h (CST) most of the year, -5h (CDT) during daylight saving.
function centralOffsetMs(nowMs) {
    return isCentralDST(nowMs) ? -5 * MS_PER_HOUR : -6 * MS_PER_HOUR;
}

// The day number every daily cap should key off of. Same shape as the old
// per-file `Math.floor(Date.now() / 86400000)`, just boundary-aligned to
// Central Time midnight instead of UTC midnight.
export function dayNumber(nowMs = Date.now()) {
    return Math.floor((nowMs + centralOffsetMs(nowMs)) / MS_PER_DAY);
}

// Milliseconds until the next Central Time midnight, i.e. until every daily
// cap in the addon resets.
export function msUntilReset(nowMs = Date.now()) {
    const offset = centralOffsetMs(nowMs);
    const shifted = nowMs + offset;
    const nextBoundary = (Math.floor(shifted / MS_PER_DAY) + 1) * MS_PER_DAY;
    return nextBoundary - shifted;
}

// Human-readable "Xh Ym" (or just "Ym" under an hour) countdown, for
// dropping straight into a menu body or chat message.
export function formatResetCountdown(nowMs = Date.now()) {
    const totalMinutes = Math.max(1, Math.ceil(msUntilReset(nowMs) / MS_PER_MINUTE));
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
