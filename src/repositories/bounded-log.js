const APPEND_ORDER = 'append';

/**
 * Creates a repository for a bounded, append-only list kept in the state.
 * New entries go to the end of the list, and the oldest are trimmed in
 * batches. Lists from older states, stored newest first, are read as they
 * are and converted on the first append.
 *
 * @param {{ field: string, orderField: string, limit: number, trimBatch: number }} options
 */
export function createBoundedLog({ field, orderField, limit, trimBatch }) {
  const entries = state => (Array.isArray(state?.[field]) ? state[field] : []);
  const newestFirst = state => state?.[orderField] !== APPEND_ORDER;

  function ensureAppendOrder(state) {
    if (!Array.isArray(state[field])) state[field] = [];
    if (newestFirst(state)) {
      state[field].reverse();
      state[orderField] = APPEND_ORDER;
    }
  }

  return {
    limit,
    trimBatch,

    /** Records an entry. Call inside a store.update mutator or before save(). */
    append(state, entry) {
      ensureAppendOrder(state);
      const list = state[field];
      list.push(entry);
      if (list.length > limit + trimBatch) list.splice(0, list.length - limit);
      return entry;
    },

    /** The latest entries, newest first. */
    recent(state, count = limit) {
      const list = entries(state);
      const size = Math.max(0, Math.min(count, list.length));
      return newestFirst(state) ? list.slice(0, size) : list.slice(list.length - size).reverse();
    },

    /** The newest entry matching the predicate, or undefined. */
    latest(state, predicate) {
      const list = entries(state);
      if (newestFirst(state)) return list.find(predicate);
      for (let index = list.length - 1; index >= 0; index--) if (predicate(list[index])) return list[index];
      return undefined;
    },

    /** Whether any entry matches the predicate. */
    some(state, predicate) {
      return entries(state).some(predicate);
    }
  };
}
