export const AUDIT_LIMIT = 2000;
export const AUDIT_TRIM_BATCH = 200;
const APPEND_ORDER = 'append';

const entries = state => (Array.isArray(state?.audit) ? state.audit : []);
const newestFirst = state => state?.auditOrder !== APPEND_ORDER;

function ensureAppendOrder(state) {
  if (!Array.isArray(state.audit)) state.audit = [];
  if (newestFirst(state)) {
    state.audit.reverse();
    state.auditOrder = APPEND_ORDER;
  }
}

export const auditLog = {
  /** Records an entry. Call inside a store.update mutator or before save(). */
  append(state, entry) {
    ensureAppendOrder(state);
    state.audit.push(entry);
    if (state.audit.length > AUDIT_LIMIT + AUDIT_TRIM_BATCH) state.audit.splice(0, state.audit.length - AUDIT_LIMIT);
    return entry;
  },

  /** The latest entries, newest first. */
  recent(state, limit = AUDIT_LIMIT) {
    const list = entries(state);
    const count = Math.max(0, Math.min(limit, list.length));
    return newestFirst(state) ? list.slice(0, count) : list.slice(list.length - count).reverse();
  },

  /** The newest entry matching the predicate, or undefined. */
  latest(state, predicate) {
    const list = entries(state);
    if (newestFirst(state)) return list.find(predicate);
    for (let index = list.length - 1; index >= 0; index--) if (predicate(list[index])) return list[index];
    return undefined;
  },

  /** The newest entry with the given action, or undefined. */
  latestAction(state, action) {
    return this.latest(state, entry => entry?.action === action);
  }
};
