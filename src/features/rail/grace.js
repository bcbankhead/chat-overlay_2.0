// Online grace (TDF-0089): the engine drops an idle user from its list without the server
// sending an exit line, and they come back with a message. A user who leaves the list with no
// exit line stays online here for GRACE_MS from when they were last listed or last heard. An exit
// line newer than their last return (re-listing, or a message) ends the grace at once.
//
// Kept per tab in sessionStorage, so a reload keeps its graced rows from the first render.
// Pure: the clock and the storage are passed in.

/** How long a user who left the list with no exit line stays online, ms. */
export const GRACE_MS = 300000;

/** The sessionStorage key the grace state is kept under. */
export const GRACE_KEY = 'tdfChat2Grace';

/**
 * A listed user, as the rail read their row: the same shape as rowParse.js's RailUser, which a
 * graced row is drawn from.
 * @typedef {object} GraceUser
 * @property {string} uuID
 * @property {string} name
 * @property {string} rawName
 * @property {string} roomID
 * @property {string} userID
 * @property {string} avatar
 * @property {string} block
 * @property {string} ip
 * @property {string} statusText
 */

/**
 * What grace knows of one user in one room.
 * @typedef {object} GraceEntry
 * @property {GraceUser} user       their row as last listed
 * @property {number} index         their position in the room's list when last listed
 * @property {number} lastSeenMs    when they were last known listed, server-clock epoch ms
 * @property {number} lastReturnMs  when they last appeared in the list after being absent from it
 * @property {number} heardMs       their newest message time seen while absent, ms, or 0 for none
 * @property {boolean} listed       whether the latest listing had them
 */

/**
 * The newest entry or exit line of a user, as presence keeps it.
 * @typedef {object} GraceLine
 * @property {string} uuID
 * @property {'entry' | 'exit'} kind
 * @property {string} mTime server unix time, seconds
 */

/**
 * @typedef {object} GracedUser
 * @property {GraceUser} user
 * @property {number} index
 */

/**
 * @typedef {object} GraceResult
 * @property {GracedUser[]} users   graced users, ascending by their last index
 * @property {number | null} nextExpiryMs when the first of them leaves grace, or null for none
 */

/**
 * @typedef {object} GraceStorage
 * @property {(key: string) => string | null} getItem
 * @property {(key: string, value: string) => void} setItem
 */

/**
 * @typedef {object} Grace
 * @property {(roomID: string, users: readonly GraceUser[]) => void} observe record a listing of
 *   the room
 * @property {(roomID: string, online: ReadonlySet<string>, lines: readonly GraceLine[],
 *   lastHeard: (uuID: string) => number | undefined) => GraceResult} graced the room's users
 *   absent from every listed room and still within grace
 * @property {() => void} flush stamp the last observed room's listed users as seen now, and save
 */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The GraceUser fields, as rowParse.js reads them; rail.test.js pins the two equal. */
export const USER_FIELDS = /** @type {const} */ (['uuID', 'name', 'rawName', 'roomID', 'userID', 'avatar', 'block', 'ip', 'statusText']);

/**
 * A stored entry, or null when it is malformed.
 * @param {unknown} raw
 * @returns {GraceEntry | null}
 */
function readEntry(raw) {
  if (!isObject(raw) || !isObject(raw.user)) return null;
  const u = raw.user;
  if (!USER_FIELDS.every((f) => typeof u[f] === 'string')) return null;
  const { index, lastSeenMs, lastReturnMs, heardMs, listed } = raw;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return null;
  if (typeof lastSeenMs !== 'number' || !Number.isFinite(lastSeenMs)) return null;
  if (typeof lastReturnMs !== 'number' || !Number.isFinite(lastReturnMs)) return null;
  if (typeof heardMs !== 'number' || !Number.isFinite(heardMs)) return null;
  if (typeof listed !== 'boolean') return null;
  /** @type {GraceUser} */
  const user = {
    uuID: String(u.uuID),
    name: String(u.name),
    rawName: String(u.rawName),
    roomID: String(u.roomID),
    userID: String(u.userID),
    avatar: String(u.avatar),
    block: String(u.block),
    ip: String(u.ip),
    statusText: String(u.statusText),
  };
  return { user, index, lastSeenMs, lastReturnMs, heardMs, listed };
}

/**
 * A fresh grace state, read once from `storage`.
 * @param {{
 *   now: () => number,
 *   ready?: () => boolean,
 *   storage?: GraceStorage | null,
 *   onError?: (err: unknown) => void,
 * }} deps `now` is epoch ms on the server's clock, the clock exit lines are timed by. Until
 *   `ready` answers true, `now` is not yet on that clock: nothing is stamped or expired, and
 *   stored graced rows are shown as saved. Without `storage`, grace lives in memory only; a
 *   storage that throws is reported and grace goes on in memory.
 * @returns {Grace}
 */
export function createGrace({ now, ready = () => true, storage = null, onError = () => {} }) {
  /** @type {Map<string, Map<string, GraceEntry>>} roomID → uuID → entry */
  const rooms = new Map();
  /** Rooms observed this load: a stored entry's drop is timed by its saved lastSeen, not now. */
  const observed = new Set();
  /** @type {string | null} */
  let lastRoom = null;

  /** When the entry leaves grace: GRACE_MS after it was last listed or last heard. @param {GraceEntry} e */
  const expiresAt = (e) => Math.max(e.lastSeenMs, e.heardMs) + GRACE_MS;
  /** @param {GraceEntry} e @param {number} t */
  const expired = (e, t) => t >= expiresAt(e);

  // Read once: a malformed record is dropped, and an expired one when the clock is known; before
  // it is, graced() drops it once it is.
  try {
    const text = storage?.getItem(GRACE_KEY) ?? null;
    /** @type {unknown} */
    let parsed = null;
    if (text !== null) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // A truncated or foreign value under the key is only lost grace state: start empty.
        parsed = null;
      }
    }
    if (isObject(parsed) && parsed.v === 1 && isObject(parsed.rooms)) {
      const t = ready() ? now() : -Infinity;
      for (const [roomID, raw] of Object.entries(parsed.rooms)) {
        if (!isObject(raw)) continue;
        /** @type {Map<string, GraceEntry>} */
        const room = new Map();
        for (const [uuID, rawEntry] of Object.entries(raw)) {
          const entry = readEntry(rawEntry);
          if (!entry || entry.user.uuID !== uuID || expired(entry, t)) continue;
          room.set(uuID, entry);
        }
        if (room.size > 0) rooms.set(roomID, room);
      }
    }
  } catch (err) {
    onError(err);
  }

  function save() {
    if (!storage) return;
    /** @type {Record<string, Record<string, GraceEntry>>} */
    const out = {};
    for (const [roomID, room] of rooms) {
      if (room.size > 0) out[roomID] = Object.fromEntries(room);
    }
    try {
      storage.setItem(GRACE_KEY, JSON.stringify({ v: 1, rooms: out }));
    } catch (err) {
      onError(err);
    }
  }

  return {
    observe(roomID, users) {
      // Stamped on a device clock that is not the server's, a time would mis-order against exit
      // lines and mis-expire stored rows.
      if (!ready()) return;
      const t = now();
      let changed = false;
      if (lastRoom !== null && lastRoom !== roomID) {
        // Left for another room: its listing is no longer read, so who was listed there is
        // unlisted as of their last observation, and a return there starts afresh.
        const left = rooms.get(lastRoom);
        if (left) {
          for (const [uuID, e] of left) {
            if (!e.listed) continue;
            left.set(uuID, { ...e, listed: false });
            changed = true;
          }
        }
        observed.delete(lastRoom);
      }
      const first = !observed.has(roomID);
      observed.add(roomID);
      lastRoom = roomID;
      let room = rooms.get(roomID);
      if (!room) {
        room = new Map();
        rooms.set(roomID, room);
      }
      /** @type {Set<string>} */
      const listedNow = new Set();
      users.forEach((user, index) => {
        listedNow.add(user.uuID);
        const prev = room.get(user.uuID);
        const returned = !prev || !prev.listed;
        if (returned || prev.index !== index) changed = true;
        room.set(user.uuID, {
          user: { ...user },
          index,
          lastSeenMs: t,
          // Listed on the room's first read with nothing stored, they returned at some unknown
          // time before it: 0, so an exit line already seen (the list lags them) is newer.
          lastReturnMs: !prev ? (first ? 0 : t) : returned ? t : prev.lastReturnMs,
          heardMs: prev?.heardMs ?? 0,
          listed: true,
        });
      });
      for (const [uuID, e] of room) {
        if (listedNow.has(uuID) || !e.listed) continue;
        // The list re-renders only on changes, so a quiet user's lastSeen is stale: the drop is
        // the time they were last seen. A stored entry's was saved at the last page's flush.
        room.set(uuID, { ...e, lastSeenMs: first ? e.lastSeenMs : t, listed: false });
        changed = true;
      }
      // Expiry is left to graced(): only it knows when the user was last heard.
      if (changed) save();
    },
    graced(roomID, online, lines, lastHeard) {
      const known = ready();
      const t = known ? now() : -Infinity;
      const room = rooms.get(roomID);
      /** @type {GracedUser[]} */
      const users = [];
      /** @type {number | null} */
      let nextExpiryMs = null;
      if (!room) return { users, nextExpiryMs };
      /** @type {Map<string, GraceLine>} */
      const newest = new Map();
      for (const line of lines) {
        const kept = newest.get(line.uuID);
        if (!kept || Number(line.mTime) > Number(kept.mTime)) newest.set(line.uuID, line);
      }
      let changed = false;
      for (const [uuID, e] of room) {
        if (online.has(uuID)) continue;
        let entry = e;
        const heard = lastHeard(uuID);
        if (known && heard !== undefined && Number.isFinite(heard) && heard > entry.heardMs) {
          entry = { ...entry, heardMs: heard };
          room.set(uuID, entry);
          changed = true;
        }
        const expiresMs = expiresAt(entry);
        if (t >= expiresMs) {
          if (!entry.listed) {
            room.delete(uuID);
            changed = true;
          }
          continue;
        }
        // The list lags exit lines, so an exit is weighed against the last return, not the last
        // listing: an exit after they came back ends the grace; one before it does not.
        const line = newest.get(uuID);
        const exitMs = line?.kind === 'exit' ? Number(line.mTime) * 1000 : NaN;
        if (Number.isFinite(exitMs) && exitMs >= Math.max(entry.lastReturnMs, entry.heardMs)) continue;
        users.push({ user: { ...entry.user }, index: entry.index });
        // Before the clock is known no expiry is scheduled: learning it re-renders.
        if (known) nextExpiryMs = nextExpiryMs === null ? expiresMs : Math.min(nextExpiryMs, expiresMs);
      }
      if (room.size === 0) rooms.delete(roomID);
      if (changed) save();
      users.sort((a, b) => a.index - b.index);
      return { users, nextExpiryMs };
    },
    flush() {
      if (!ready()) return;
      const t = now();
      const room = lastRoom === null ? undefined : rooms.get(lastRoom);
      if (room) {
        for (const [uuID, e] of room) if (e.listed) room.set(uuID, { ...e, lastSeenMs: t });
      }
      save();
    },
  };
}
