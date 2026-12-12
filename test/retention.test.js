import test from 'node:test';
import assert from 'node:assert/strict';
import { auditLog } from '../src/repositories/audit-log.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/infra/json-store.js';
import { RetentionService, RETENTION_CONFIRMATION, tombstoneKeys, receiptForMessage } from '../src/services/retention-service.js';
import { AttendanceService } from '../src/services/attendance-service.js';

function fixture(t, { enabled = true, remove = async () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir); store.load();
  store.update(state => {
    state.instances = [{ id: 'i1', name: 'chip1' }, { id: 'i2', name: 'chip2' }];
    state.leads = [{ id: 'l1', name: 'Contato preservado', phones: ['5511999990001'], contactPermission: 'blocked' }];
    state.jobs = [{ id: 'j1', status: 'sent', campaignId: 'r1', phone: '5511999990001', message: 'Texto da remessa preservado' }];
    state.campaigns = [{ id: 'r1', modelId: 'model1' }]; state.suppressedPhones = ['5511999990001'];
    state.teamAccess = { users: [{ id: 'u1' }] };
    state.attendance = { settings: { autoReplyEnabled: false }, conversations: [
      { id: 'c1', instance: 'chip1', phone: '5511999990001', unread: 3, messages: [
        { id: 'before', direction: 'inbound', originalAt: '2026-11-01T02:59:59.999Z', text: 'Antes' },
        { id: 'start', externalId: 'provider-start', direction: 'inbound', originalAt: '2026-11-01T03:00:00.000Z', at: '2026-11-04T12:00:00Z', text: 'SEGREDO1' },
        { id: 'audio', externalId: 'provider-audio', direction: 'inbound', type: 'audio', originalAt: '2026-11-02T02:59:59.999Z', mediaKey: { id: 'provider-audio' }, text: 'SEGREDO2' },
        { id: 'dispatch', jobId: 'j1', externalId: 'provider-dispatch', direction: 'outbound', originalAt: '2026-11-01T10:00:00Z', text: 'SEGREDO3' },
        { id: 'after', direction: 'inbound', originalAt: '2026-11-02T03:00:00.000Z', text: 'Depois' }
      ] },
      { id: 'c2', instance: 'chip2', phone: '5511999990002', unread: 1, messages: [{ id: 'other-line', direction: 'inbound', originalAt: '2026-11-01T12:00:00Z', text: 'Outra linha' }] }
    ] };
  });
  let time = Date.parse('2026-11-04T18:00:00Z');
  const calls = [];
  const mediaStore = { remove: async (conversation, message) => { calls.push({ conversation, message }); await remove(conversation, message); } };
  const service = new RetentionService({ store, mediaStore, enabled, clock: () => new Date(time) });
  const preview = () => service.preview({ from: '2026-11-01', to: '2026-11-01', instance: 'chip1' }, { actorId: 'admin1' });
  const confirm = plan => service.confirm({ planId: plan.planId, scope: 'panel_only', confirmation: RETENTION_CONFIRMATION }, { actorId: 'admin1' });
  return { store, service, calls, preview, confirm, advance: ms => { time += ms; } };
}

test('prévia é somente leitura, respeita os limites do dia em Brasília e a linha selecionada', t => {
  const c = fixture(t);
  const original = structuredClone(c.store.state);
  const plan = c.preview();
  assert.deepEqual(plan.counts, { messages: 3, media: 1, conversations: 1 });
  assert.equal(plan.from, '2026-11-01T03:00:00.000Z');
  assert.equal(plan.toExclusive, '2026-11-02T03:00:00.000Z');
  assert.equal(plan.deletesWhatsAppMessages, false);
  assert.deepEqual(c.store.state, original);
  assert.equal(c.calls.length, 0);
  assert.throws(() => c.service.preview({ from: '2026-02-31', to: '2026-11-01' }, { actorId: 'admin1' }));
  assert.throws(() => c.service.preview({ from: '2026-11-02', to: '2026-11-01' }, { actorId: 'admin1' }));
});

test('partial cleanup keeps the conversation visible and a full cleanup hides only cleared history', async t => {
  const c = fixture(t);
  const attendance = new AttendanceService({ store: c.store, evolution: {} });
  await c.confirm(c.preview());
  assert.equal(attendance.list().length, 2);
  assert.equal(c.store.state.attendance.conversations[0].historyRevision, 1);
  assert.equal(c.store.state.attendance.conversations[0].historyClearedAt, undefined);
  const plan = c.service.preview({ from: '2026-10-01', to: '2026-11-03', instance: 'chip1' }, { actorId: 'admin1' });
  await c.confirm(plan);
  assert.equal(c.store.state.attendance.conversations[0].historyRevision, 2);
  assert.ok(c.store.state.attendance.conversations[0].historyClearedAt);
  assert.deepEqual(attendance.list().map(item => item.id), ['c2']);
  assert.equal(attendance.listPage({ instance: 'chip1' }).pagination.total, 0);
  c.store.update(state => { state.instances[0].role = 'attendance'; });
  const reopened = attendance.startConversation({ instance: 'chip1', phone: '11999990001' });
  assert.equal(reopened.id, 'c1');
  assert.equal(reopened.messages.length, 0);
  assert.equal(attendance.list().length, 2);
});

test('confirmação é vinculada ao usuário, exige frase exata e só pode ser utilizada uma vez', async t => {
  const c = fixture(t); const plan = c.preview();
  await assert.rejects(c.service.confirm({ planId: plan.planId, scope: 'panel_only', confirmation: RETENTION_CONFIRMATION }, { actorId: 'admin2' }), error => error.status === 403);
  await assert.rejects(c.service.confirm({ planId: plan.planId, scope: 'panel_only', confirmation: 'sim' }, { actorId: 'admin1' }), /Confirme digitando/);
  assert.equal(c.store.state.attendance.conversations[0].messages.length, 5);
  const result = await c.confirm(plan);
  assert.deepEqual(result.deleted, { messages: 3, media: 1, conversations: 0 });
  assert.equal(result.affectedConversations, 1);
  await assert.rejects(c.confirm(plan), error => error.status === 410);
  assert.equal(c.calls.length, 1);
});

test('escopo pendente e configuração padrão desabilitada nunca apagam mensagens ou mídia', async t => {
  const c = fixture(t, { enabled: false }); const original = structuredClone(c.store.state); const plan = c.preview();
  assert.equal(plan.canConfirm, false);
  await assert.rejects(c.confirm(plan), error => error.status === 409);
  assert.deepEqual(c.store.state, original); assert.equal(c.calls.length, 0);
  const defaultService = new RetentionService({ store: c.store });
  assert.equal(defaultService.enabled, false);
  const enabled = fixture(t); const enabledPlan = enabled.preview();
  await assert.rejects(enabled.service.confirm({ planId: enabledPlan.planId, scope: 'whatsapp', confirmation: RETENTION_CONFIRMATION }, { actorId: 'admin1' }), error => error.status === 409);
  assert.equal(enabled.store.state.attendance.conversations[0].messages.length, 5);
});

test('prévia expira após cinco minutos e o conjunto em memória é limitado a 32 planos', async t => {
  const c = fixture(t); const plan = c.preview();
  c.advance(300001);
  await assert.rejects(c.confirm(plan), error => error.status === 410);
  for (let i = 0; i < 32; i++) c.preview();
  assert.equal(c.service.plans.size, 32);
  assert.throws(() => c.preview(), error => error.status === 429);
  c.advance(300001); c.preview();
  assert.equal(c.service.plans.size, 1);
});

test('apaga somente IDs previstos e preserva mensagens chegadas após a prévia, remessas e bloqueios', async t => {
  const c = fixture(t); const plan = c.preview();
  const preserved = { leads: structuredClone(c.store.state.leads), jobs: structuredClone(c.store.state.jobs), campaigns: structuredClone(c.store.state.campaigns), suppressedPhones: [...c.store.state.suppressedPhones], teamAccess: structuredClone(c.store.state.teamAccess) };
  c.store.update(state => { state.attendance.conversations[0].messages.push({ id: 'new-arrival', direction: 'inbound', originalAt: '2026-11-01T12:00:00Z', text: 'Chegou depois da prévia' }); });
  const result = await c.confirm(plan);
  assert.equal(result.deleted.messages, 3);
  assert.deepEqual(c.store.state.attendance.conversations[0].messages.map(message => message.id), ['before', 'after', 'new-arrival']);
  assert.equal(c.store.state.attendance.conversations[1].messages[0].id, 'other-line');
  for (const [key, value] of Object.entries(preserved)) assert.deepEqual(c.store.state[key], value);
});

test('recibos e tombstones preservam metadados para estatísticas e evitam ressuscitar conteúdo', async t => {
  const c = fixture(t); const before = c.store.state.attendance.conversations[0].messages;
  const inbound = before.find(message => message.id === 'start'); const outbound = before.find(message => message.jobId === 'j1');
  const expectedReceipt = receiptForMessage('chip1', '5511999990001', inbound);
  const keys = tombstoneKeys('chip1', '5511999990001', outbound);
  await c.confirm(c.preview());
  assert.equal(c.store.state.responseReceipts.length, 2);
  assert.deepEqual(c.store.state.responseReceipts.find(item => item.id === expectedReceipt.id), expectedReceipt);
  assert.equal(receiptForMessage('chip1', '5511999990001', outbound), null);
  const tombstones = new Set(c.store.state.messageTombstones.map(item => item.id));
  for (const id of keys) assert.equal(tombstones.has(id), true);
  assert.equal(tombstoneKeys('chip1', '5511999990001', { externalId: 'provider-dispatch' }).some(key => tombstones.has(key)), true);
  assert.equal(tombstoneKeys('chip1', '5511999990001', { jobId: 'j1' }).some(key => tombstones.has(key)), true);
  assert.equal(tombstoneKeys('other', '5511999990001', { externalId: 'provider-dispatch' }).some(key => tombstones.has(key)), false);
  const metadata = JSON.stringify({ receipts: c.store.state.responseReceipts, tombstones: c.store.state.messageTombstones, audit: c.store.state.audit });
  assert.equal(metadata.includes('SEGREDO'), false);
  assert.equal(auditLog.recent(c.store.state)[0].actorId, 'admin1');
});

test('falha de mídia depois do commit mantém fila pendente sem desfazer nem ocultar a exclusão', async t => {
  const c = fixture(t, { remove: async (_conversation, message) => { if (message.id === 'audio') throw new Error('cache ocupado'); } });
  c.store.update(state => { state.attendance.conversations[0].messages.push({ id: 'pdf', direction: 'inbound', type: 'document', originalAt: '2026-11-01T18:00:00Z', mediaKey: { id: 'pdf-provider' }, text: 'SEGREDO4' }); });
  const result = await c.confirm(c.preview());
  assert.equal(result.deleted.media, 2);
  assert.deepEqual(result.cleanup, { removed: 1, pending: 1, bookkeepingPending: false });
  assert.equal(c.store.state.mediaCleanupPending.length, 1);
  assert.equal(c.store.state.mediaCleanupPending[0].messageId, 'audio');
  assert.equal(JSON.stringify(c.store.state.mediaCleanupPending).includes('SEGREDO'), false);
  assert.equal(c.store.state.attendance.conversations[0].messages.some(message => message.id === 'audio' || message.id === 'pdf'), false);
});

test('falha no commit não apaga mídia e restaura o estado persistente', async t => {
  const c = fixture(t); const plan = c.preview(); const original = structuredClone(c.store.state);
  const save = c.store.save.bind(c.store); c.store.save = () => { throw new Error('disco indisponível'); };
  await assert.rejects(c.confirm(plan), /disco indisponível/);
  assert.deepEqual(c.store.state, original); assert.equal(c.calls.length, 0);
  c.store.save = save;
  await assert.rejects(c.confirm(plan), error => error.status === 410);
});

test('prévia não seleciona envio em andamento e purge não interfere na confirmação nem recria eco', async t => {
  const c = fixture(t);
  c.store.update(state => { state.instances[1].state = 'open'; });
  let finish;
  const attendance = new AttendanceService({ store: c.store, attendanceEnabled: true, evolution: { sendText: () => new Promise(resolve => { finish = resolve; }) } });
  const sending = attendance.send('c2', { text: 'Envio controlado da fixture', requestId: 'request-inflight', actorId: 'admin1' });
  const message = c.store.state.attendance.conversations[1].messages.find(item => item.requestId === 'request-inflight');
  assert.equal(message.status, 'sending');
  const at = Date.parse(message.at);
  const plan = c.service.preview({ from: new Date(at - 1000).toISOString(), to: new Date(at + 1000).toISOString(), instance: 'chip2' }, { actorId: 'admin1' });
  assert.equal(plan.skippedInFlight, 1);
  assert.equal(plan.counts.messages, 0);
  const result = await c.confirm(plan);
  assert.equal(result.deleted.messages, 0);
  assert.equal(result.skippedInFlight, 1);
  assert.equal(c.store.state.attendance.conversations[1].messages.some(item => item.id === message.id), true);
  finish({ key: { id: 'confirmed-inflight' } });
  assert.equal((await sending).status, 'sent');
  await attendance.receive({ event: 'messages.upsert', instance: 'chip2', data: { key: { id: 'confirmed-inflight', remoteJid: '5511999990002@s.whatsapp.net', fromMe: true }, message: { conversation: 'Envio controlado da fixture' } } });
  assert.equal(c.store.state.attendance.conversations[1].messages.filter(item => item.externalId === 'confirmed-inflight').length, 1);
});

test('confirmação reavalia andamento/incerteza e não relata exclusões que não fez', async t => {
  const c = fixture(t); const plan = c.preview();
  c.store.update(state => {
    const messages = state.attendance.conversations[0].messages;
    messages.find(message => message.id === 'dispatch').status = 'sending';
    const unknown = messages.find(message => message.id === 'audio');
    unknown.direction = 'outbound'; unknown.status = 'unknown'; unknown.requestId = 'unknown-after-preview'; delete unknown.externalId;
  });
  const result = await c.confirm(plan);
  assert.equal(result.skippedInFlight, 1); assert.equal(result.skippedUnconfirmed, 1);
  assert.equal(result.deleted.messages, 1); assert.equal(result.deleted.media, 0);
  const remaining = c.store.state.attendance.conversations[0].messages;
  assert.equal(remaining.some(message => message.id === 'dispatch'), true);
  assert.equal(remaining.some(message => message.id === 'audio'), true);
  assert.equal(c.calls.length, 0);
});

test('tentativa incerta sem identificador do provedor fica explícita e requestId também gera tombstone', async t => {
  const c = fixture(t);
  c.store.update(state => { state.attendance.conversations[0].messages.push({ id: 'uncertain', direction: 'outbound', status: 'unknown', requestId: 'request-unknown', originalAt: '2026-11-01T15:00:00Z' }); });
  const plan = c.preview();
  assert.equal(plan.skippedUnconfirmed, 1);
  assert.equal(plan.counts.messages, 3);
  await c.confirm(plan);
  assert.equal(c.store.state.attendance.conversations[0].messages.some(message => message.id === 'uncertain'), true);
  const message = { id: 'known', direction: 'outbound', status: 'sent', requestId: 'request-preserved', externalId: 'provider-known', originalAt: '2026-11-01T15:00:00Z' };
  c.store.update(state => { state.attendance.conversations[0].messages.push(message); });
  await c.confirm(c.preview());
  const hashes = new Set(c.store.state.messageTombstones.map(item => item.id));
  assert.equal(tombstoneKeys('chip1', '5511999990001', { requestId: message.requestId }).some(key => hashes.has(key)), true);
  assert.equal(tombstoneKeys('chip2', '5511999990001', { requestId: message.requestId }).some(key => hashes.has(key)), false);
});
