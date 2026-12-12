import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditLog, AUDIT_LIMIT, AUDIT_TRIM_BATCH } from '../src/repositories/audit-log.js';
import { SQLiteStore } from '../src/infra/sqlite-store.js';

const entry = (index, action = 'event') => ({ id: `a${index}`, at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), action });

test('novas entradas ficam no fim e são lidas da mais nova para a mais antiga', () => {
  const state = { audit: [] };
  for (let index = 1; index <= 3; index++) auditLog.append(state, entry(index));
  assert.deepEqual(state.audit.map(item => item.id), ['a1', 'a2', 'a3']);
  assert.deepEqual(auditLog.recent(state, 2).map(item => item.id), ['a3', 'a2']);
  assert.deepEqual(auditLog.recent(state).map(item => item.id), ['a3', 'a2', 'a1']);
});

test('estado antigo, com a mais nova primeiro, é lido sem alteração e convertido na primeira gravação', () => {
  const state = { audit: [entry(3, 'leads.imported'), entry(2), entry(1, 'leads.imported')] };
  assert.equal(auditLog.latestAction(state, 'leads.imported').id, 'a3');
  assert.deepEqual(auditLog.recent(state, 2).map(item => item.id), ['a3', 'a2']);
  assert.equal(state.auditOrder, undefined, 'leitura não altera o estado');
  auditLog.append(state, entry(4));
  assert.equal(state.auditOrder, 'append');
  assert.deepEqual(state.audit.map(item => item.id), ['a1', 'a2', 'a3', 'a4']);
  assert.deepEqual(auditLog.recent(state, 3).map(item => item.id), ['a4', 'a3', 'a2']);
  assert.equal(auditLog.latestAction(state, 'leads.imported').id, 'a3');
});

test('estado sem auditoria é tratado como vazio', () => {
  assert.deepEqual(auditLog.recent({}), []);
  assert.equal(auditLog.latestAction({}, 'leads.imported'), undefined);
  const state = {};
  auditLog.append(state, entry(1));
  assert.deepEqual(state.audit.map(item => item.id), ['a1']);
});

test('o histórico é cortado em lotes e mantém as entradas mais novas', () => {
  const state = { audit: [] };
  for (let index = 1; index <= AUDIT_LIMIT + AUDIT_TRIM_BATCH; index++) auditLog.append(state, entry(index));
  assert.equal(state.audit.length, AUDIT_LIMIT + AUDIT_TRIM_BATCH, 'ainda dentro da folga do lote');
  auditLog.append(state, entry(AUDIT_LIMIT + AUDIT_TRIM_BATCH + 1));
  assert.equal(state.audit.length, AUDIT_LIMIT);
  assert.equal(auditLog.recent(state, 1)[0].id, `a${AUDIT_LIMIT + AUDIT_TRIM_BATCH + 1}`);
  assert.equal(state.audit[0].id, `a${AUDIT_TRIM_BATCH + 2}`);
});

test('no SQLite, uma nova entrada grava uma linha em vez de reescrever o histórico', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-log-'));
  const store = new SQLiteStore(dir); store.load();
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  store.update(state => { for (let index = 1; index <= 1500; index++) auditLog.append(state, entry(index)); });
  store.update(state => { auditLog.append(state, entry(1501)); });
  assert.equal(store.lastSaveCounts.recordsWritten, 1);
  assert.equal(store.lastSaveCounts.deleted, 0);
  store.close();
  const reopened = new SQLiteStore(dir); reopened.load();
  t.after(() => reopened.close());
  assert.deepEqual(auditLog.recent(reopened.state, 2).map(item => item.id), ['a1501', 'a1500']);
});
