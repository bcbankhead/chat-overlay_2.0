// The chat's look-back gate (TDF-0090). Pure: which history a page load shows, decided from the
// room's last-alive heartbeat and each line's time. A load within RECONNECT_S of the room's last
// live moment is a reconnect: it shows what that session saw, plus the server backlog sent during
// the gap, and none of the backlog sent before it. Any other load is a first login: the server
// backlog arrives in its collapsed block, and stored lines in no such block older than OPEN_S sit
// behind a collapsed 'Earlier messages' block. Nothing older than MAX_AGE_S is shown at all.

/** How long after the room's last live moment a load still counts as a reconnect, in seconds. */
export const RECONNECT_S = 300;

/** On a first login, stored lines in no server-history block older than this sit behind the
 * Earlier messages block, in seconds. */
export const OPEN_S = 300;

/** The rolling look-back maximum: nothing older is shown, collapsed or not, in seconds. */
export const MAX_AGE_S = 3 * 60 * 60;

/**
 * Whether this load reconnects to a session, and how long that session was gone.
 * @typedef {object} Session
 * @property {boolean} reconnect  the room was live within RECONNECT_S before this load
 * @property {number} gapMs  ms from the last live moment to this load; 0 on a first login
 */

/** @type {Readonly<Session>} */
const FIRST_LOGIN = Object.freeze({ reconnect: false, gapMs: 0 });

/**
 * Whether a load at `installAtMs` reconnects to the session last alive at `lastAliveMs`. A
 * missing, non-finite or future heartbeat (the clock moved back) reads as a first login.
 * @param {number | null | undefined} lastAliveMs  epoch ms of the room's last heartbeat
 * @param {number} installAtMs  epoch ms of this load
 * @returns {Readonly<Session>}
 */
export function session(lastAliveMs, installAtMs) {
  if (typeof lastAliveMs !== 'number' || !Number.isFinite(lastAliveMs) || !Number.isFinite(installAtMs)) {
    return FIRST_LOGIN;
  }
  const gapMs = installAtMs - lastAliveMs;
  if (gapMs < 0 || gapMs > RECONNECT_S * 1000) return FIRST_LOGIN;
  return { reconnect: true, gapMs };
}

/**
 * The server-clock second the disconnect began, or null on a first login.
 * @param {number} loadCutoffS  server-clock epoch seconds of this load
 * @param {Readonly<Session>} current
 * @returns {number | null}
 */
export function gapStart(loadCutoffS, current) {
  return current.reconnect ? loadCutoffS - Math.ceil(current.gapMs / 1000) : null;
}

/**
 * What a server-backlog line (sent before this load) becomes: `drop` never reaches the engine,
 * `gap` draws expanded as a missed line, `block` draws in this load's server-history block.
 * @typedef {'drop' | 'gap' | 'block'} BacklogFate
 */

/**
 * The display fate of a server line sent before this load.
 * @param {number} mTimeS  the line's server time, epoch seconds
 * @param {number} loadCutoffS  server-clock epoch seconds of this load
 * @param {number | null} gapStartS  from gapStart(); null on a first login
 * @returns {BacklogFate}
 */
export function backlogFate(mTimeS, loadCutoffS, gapStartS) {
  if (!(mTimeS >= loadCutoffS - MAX_AGE_S)) return 'drop';
  if (gapStartS === null) return 'block';
  // Before the gap the session was live: a line it saw is replayed from storage, and one it
  // never saw is not look-back.
  return mTimeS >= gapStartS ? 'gap' : 'drop';
}

/**
 * The fields of a stored record the replay gate reads.
 * @typedef {object} ReplayRecord
 * @property {string} mTime  server epoch seconds, '' when the server never returned it
 * @property {number} receivedAt  epoch ms first seen in this browser
 * @property {string} [source]  'backlog' when first stored from a history poll
 * @property {string} [backlogBlock]  the page-load id of its server-history block; a
 *   reconnect's gap line has none
 */

/**
 * What a stored record becomes at replay: `drop` is not shown, `older` sits in this load's
 * collapsed Earlier messages block, `own` shows as it is (in its own server-history block, if
 * it has one).
 * @typedef {'drop' | 'older' | 'own'} ReplayFate
 */

/**
 * The display fate of a stored record replayed at load. Its time is its mTime, else when it was
 * first seen.
 * @param {ReplayRecord} record
 * @param {number} nowS  epoch seconds of this load
 * @param {boolean} reconnect  from session()
 * @returns {ReplayFate}
 */
export function replayFate(record, nowS, reconnect) {
  const mTime = Number(record.mTime);
  const t = mTime > 0 ? mTime : record.receivedAt / 1000;
  if (!(t >= nowS - MAX_AGE_S)) return 'drop';
  if (record.source === 'backlog' && record.backlogBlock) return 'own';
  // On a reconnect the session's lines stay open whatever their age, its stored gap lines too.
  return !reconnect && t < nowS - OPEN_S ? 'older' : 'own';
}

/** The block id prefix of a load's Earlier messages block, whose state is never stored. */
export const OLDER_BLOCK_PREFIX = 'older:';

/**
 * Whether a block id is a load's Earlier messages block.
 * @param {string} id
 */
export const isOlderBlock = (id) => id.startsWith(OLDER_BLOCK_PREFIX);
