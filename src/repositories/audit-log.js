import { createBoundedLog } from './bounded-log.js';

export const AUDIT_LIMIT = 2000;
export const AUDIT_TRIM_BATCH = 200;

const log = createBoundedLog({ field: 'audit', orderField: 'auditOrder', limit: AUDIT_LIMIT, trimBatch: AUDIT_TRIM_BATCH });

export const auditLog = {
  ...log,

  /** The newest entry with the given action, or undefined. */
  latestAction(state, action) {
    return log.latest(state, entry => entry?.action === action);
  }
};
