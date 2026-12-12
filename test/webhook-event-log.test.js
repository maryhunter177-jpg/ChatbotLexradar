import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { webhookEventLog, WEBHOOK_EVENT_LIMIT, WEBHOOK_EVENT_TRIM_BATCH } from '../src/repositories/webhook-event-log.js';
import { SQLiteStore } from '../src/infra/sqlite-store.js';
import { BotService } from '../src/services/bot-service.js';

const event = index => ({ id: `e${index}`, at: '2026-12-12T00:00:00.000Z', event: 'messages.update', instance: 'chip1' });

test('eventos repetidos são reconhecidos em estado antigo e depois da conversão', () => {
  const state = { webhookEvents: [event(2), event(1)] };
  assert.equal(webhookEventLog.has(state, 'e1'), true);
  assert.equal(webhookEventLog.has(state, 'e3'), false);
  webhookEventLog.append(state, event(3));
  assert.equal(state.webhookEventsOrder, 'append');
  assert.deepEqual(state.webhookEvents.map(item => item.id), ['e1', 'e2', 'e3']);
  for (const id of ['e1', 'e2', 'e3']) assert.equal(webhookEventLog.has(state, id), true);
});

test('o corte em lotes descarta os eventos mais antigos', () => {
  const state = { webhookEvents: [] };
  const total = WEBHOOK_EVENT_LIMIT + WEBHOOK_EVENT_TRIM_BATCH + 1;
  for (let index = 1; index <= total; index++) webhookEventLog.append(state, event(index));
  assert.equal(state.webhookEvents.length, WEBHOOK_EVENT_LIMIT);
  assert.equal(webhookEventLog.has(state, 'e1'), false);
  assert.equal(webhookEventLog.has(state, `e${total}`), true);
});

test('no SQLite, um webhook grava poucas linhas e o repetido é ignorado', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhook-event-log-'));
  const store = new SQLiteStore(dir); store.load();
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const service = new BotService({ store, evolution: { configured: () => false } });
  for (let index = 1; index <= 1000; index++) {
    const raw = JSON.stringify({ event: 'messages.update', instance: 'chip1', data: { keyId: `k${index}` } });
    service.recordWebhook(raw, JSON.parse(raw));
  }
  const raw = JSON.stringify({ event: 'messages.update', instance: 'chip1', data: { keyId: 'k1001' } });
  assert.deepEqual(service.recordWebhook(raw, JSON.parse(raw)), { duplicate: false, optOut: null });
  assert.equal(store.lastSaveCounts.recordsWritten, 2, 'um evento de webhook e uma entrada de auditoria');
  assert.equal(store.lastSaveCounts.deleted, 0);
  assert.deepEqual(service.recordWebhook(raw, JSON.parse(raw)), { duplicate: true });
});
