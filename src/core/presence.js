// Who was recently in each room, read from the entry and exit lines the server sends in its
// polls (TDF-0058). In memory for this page load only: every load re-reads the history poll, so
// nothing is stored. The engine hook ingests every poll's lines, drawn or not; the rail reads them.
// It also keeps when each user last sent anything else (TDF-0089): a message proves a user is
// still here, so the rail's online grace reads it beside the user list.

/**
 * One entry or exit line, as the hook read it from a server record.
 * @typedef {object} PresenceLine
 * @property {string} uuID  the sender's chat id, the record's field [1]
 * @property {string} name  the sender's name, decoded
 * @property {string} rawName the sender's name as the record carries it, still encoded: the form
 *   the engine passes to viewProfile
 * @property {'entry' | 'exit'} kind
 * @property {string} mTime server unix time, seconds
 */

/**
 * A non-presence record the hook read from a poll: who sent it, and when.
 * @typedef {object} HeardRecord
 * @property {string} uuID the sender's chat id, the record's field [1]
 * @property {string} mTime server unix time, seconds
 */

/**
 * @typedef {object} Presence
 * @property {(roomID: string, lines: readonly PresenceLine[]) => void} ingest keep each user's
 *   newest line; subscribers are told when anything changed
 * @property {(roomID: string) => PresenceLine[]} seen the room's users, newest line first
 * @property {(roomID: string, records: readonly HeardRecord[]) => void} heard keep each sender's
 *   newest message time; subscribers are not told, as a message changes no row by itself
 * @property {(roomID: string, uuID: string) => number | undefined} lastHeard the sender's newest
 *   message time, epoch ms on the server's clock, or undefined when none was heard this load
 * @property {(fn: () => void) => () => void} subscribe returns unsubscribe
 * @property {(ms: number) => void} setServerOffset record `server clock - device clock` (ms), as
 *   the hook read it from a poll's Date header (TDF-0066); a non-finite value is ignored. The
 *   first one tells subscribers, as times read before it were on the device clock
 * @property {() => boolean} serverClockKnown whether an offset has been set this load
 * @property {() => number} serverNow epoch ms on the server's clock: the device clock moved by
 *   the recorded offset, which is 0 until one is set
 */

/**
 * Whether a message kind is an entry or exit line: the kind presence reads, and the one the chat
 * shows live only (TDF-0066).
 * @param {unknown} kind
 * @returns {kind is 'entry' | 'exit'}
 */
export const isPresenceKind = (kind) => kind === 'entry' || kind === 'exit';

/**
 * @param {string} mTime
 * @returns {number}
 */
const seconds = (mTime) => {
  const n = Number(mTime);
  return Number.isFinite(n) ? n : 0;
};

/**
 * A fresh store. A user's newest line of either kind decides their place (TDF-0058 Locked
 * decisions, Recency). A line older than the one kept is ignored; at the same second the later
 * one ingested wins, as polls list lines oldest first.
 * @returns {Presence}
 */
export function createPresence() {
  /** @type {Map<string, Map<string, PresenceLine>>} roomID → uuID → newest line */
  const rooms = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Map<string, Map<string, number>>} roomID → uuID → newest message time, seconds */
  const heardRooms = new Map();
  let serverOffset = 0;
  let clockKnown = false;

  return {
    setServerOffset(ms) {
      if (!Number.isFinite(ms)) return;
      serverOffset = ms;
      if (clockKnown) return;
      clockKnown = true;
      for (const fn of [...listeners]) fn();
    },
    serverClockKnown() {
      return clockKnown;
    },
    serverNow() {
      return Date.now() + serverOffset;
    },
    ingest(roomID, lines) {
      let room = rooms.get(roomID);
      let changed = false;
      for (const line of lines) {
        if (!line.uuID) continue;
        if (!room) {
          room = new Map();
          rooms.set(roomID, room);
        }
        const kept = room.get(line.uuID);
        if (kept && seconds(kept.mTime) > seconds(line.mTime)) continue;
        if (kept && kept.mTime === line.mTime && kept.kind === line.kind && kept.name === line.name && kept.rawName === line.rawName) continue;
        room.set(line.uuID, { ...line });
        changed = true;
      }
      if (!changed) return;
      for (const fn of [...listeners]) fn();
    },
    heard(roomID, records) {
      for (const record of records) {
        if (!record.uuID) continue;
        const at = Number(record.mTime);
        if (!Number.isFinite(at)) continue;
        let room = heardRooms.get(roomID);
        if (!room) {
          room = new Map();
          heardRooms.set(roomID, room);
        }
        const kept = room.get(record.uuID);
        if (kept === undefined || at > kept) room.set(record.uuID, at);
      }
    },
    lastHeard(roomID, uuID) {
      const at = heardRooms.get(roomID)?.get(uuID);
      return at === undefined ? undefined : at * 1000;
    },
    seen(roomID) {
      const room = rooms.get(roomID);
      if (!room) return [];
      return [...room.values()].map((l) => ({ ...l })).sort((a, b) => seconds(b.mTime) - seconds(a.mTime));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

/** The page's store: the hook writes it from install, so the rail reads what came before it mounted. */
export const presence = createPresence();
