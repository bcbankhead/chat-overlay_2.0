// INV: `granted` is the only state in which the browser has agreed not to evict the site's data.
// GOTCHA: persistence does not stop the user, an extension or the site itself from clearing the data.

/** @typedef {{ persisted: () => Promise<boolean>, persist: () => Promise<boolean> }} PersistApi */
/** @typedef {{ state: 'granted' | 'refused' | 'unavailable' } | { state: 'failed', error: unknown }} KeepResult */

/**
 * SIDE: asks the browser for persistent storage unless it is already granted; Firefox prompts the user.
 * INV: never rejects.
 * @param {{ readonly storage?: Partial<PersistApi> }} nav
 * @returns {Promise<KeepResult>}
 */
export async function keepStorage(nav) {
  try {
    const { storage } = nav;
    if (typeof storage?.persisted !== 'function' || typeof storage.persist !== 'function') return { state: 'unavailable' };
    if (await storage.persisted()) return { state: 'granted' };
    return { state: (await storage.persist()) ? 'granted' : 'refused' };
  } catch (error) {
    return { state: 'failed', error };
  }
}
