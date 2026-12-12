import { createBoundedLog } from './bounded-log.js';

export const WEBHOOK_EVENT_LIMIT = 5000;
export const WEBHOOK_EVENT_TRIM_BATCH = 500;

const log = createBoundedLog({ field: 'webhookEvents', orderField: 'webhookEventsOrder', limit: WEBHOOK_EVENT_LIMIT, trimBatch: WEBHOOK_EVENT_TRIM_BATCH });

export const webhookEventLog = {
  ...log,

  /** Whether an event with this id was already recorded. */
  has(state, eventId) {
    return log.some(state, entry => entry?.id === eventId);
  }
};
