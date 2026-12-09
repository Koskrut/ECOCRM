/** Last heartbeat within this window counts as reachable (team map + monitoring). */
export const PRESENCE_ONLINE_THRESHOLD_MS = 180 * 1000;

/** GPS sample older than this is considered stale on the team map (~10 min). */
export const GPS_STALE_THRESHOLD_MS = 10 * 60 * 1000;

/** GPS sample older than this is treated as dead/none on the team map (~30 min). */
export const GPS_NONE_THRESHOLD_MS = 30 * 60 * 1000;

/**
 * Max age of last accepted sample to still show as "stationary" (on site) when the
 * tracker life-signal is fresh. Beyond this → stale (suspicious).
 */
export const GPS_STATIONARY_MAX_MS = 4 * 60 * 60 * 1000;
