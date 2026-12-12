import test from 'node:test';
import assert from 'node:assert/strict';
import { auditLog } from '../src/repositories/audit-log.js';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHandler } from '../src/app.js';
import { JsonStore } from '../src/infra/json-store.js';
import { BotService } from '../src/services/bot-service.js';
import { AttendanceService } from '../src/services/attendance-service.js';
import { AttendanceMediaStore } from '../src/services/attendance-media.js';
import { TeamAccessService } from '../src/services/team-access-service.js';
import { ExpansionService } from '../src/services/expansion-service.js';
import { TemperatureService } from '../src/services/temperature-service.js';
import { RetentionService } from '../src/services/retention-service.js';
import { ReviewService } from '../src/services/review-service.js';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'expansion-http-'));
  const store = new JsonStore(dir); store.load();
  const providerCalls = [];
  const evolution = { configured: () => true, async sendMedia(...args) { providerCalls.push(args); return { key: { id: 'file-id' } }; } };
  const service = new BotService({ store, evolution, dispatchEnabled: false });
  store.update(state => {
    state.instances.push({ id: 'line', name: 'chip1', enabled: true, state: 'open', role: 'dispatch' });
    state.leads.push({ id: 'lead', name: 'Ana', type: 'infraction', plate: 'ABC1D23', phones: ['5531999999999'], sourceFile: 'MG.pdf', contactPermission: 'approved' });
    state.campaigns.push({ id: 'campaign', name: 'Teste', status: 'active', createdAt: '2026-11-04T12:00:00Z', modelName: 'Modelo' });
    state.jobs.push({ id: 'job', campaignId: 'campaign', leadId: 'lead', instanceId: 'line', phone: '5531999999999', providerMessageId: 'sent-id', status: 'sent', message: 'Texto preparado', createdAt: '2026-11-04T12:00:00Z', sentAt: '2026-11-04T12:01:00Z' });
  });
  const attendance = new AttendanceService({ store, evolution, attendanceEnabled: true });
  const team = new TeamAccessService({ store });
  const mediaStore = new AttendanceMediaStore({ dataDir: dir, evolution });
  const expansion = new ExpansionService({ store, clock: () => new Date('2026-11-04T20:00:00Z') });
  const temperatureService = new TemperatureService({ store });
  const retention = new RetentionService({ store, mediaStore });
  const review = new ReviewService({ store });
  for (const role of ['operator', 'admin']) await team.createUser({ username: role, password: 'synthetic-password-2026', role }, { role: 'root' });
  const config = { adminToken: 'root-test', bridgeToken: 'bridge-test', evolutionWebhookSecret: 'webhook-test' };
  const server = http.createServer(createHandler({ service, config, attendance, team, mediaStore, expansion, temperatureService, retention, review }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); await fs.rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (route, token = '', method = 'GET', body, extra = {}) => fetch(base + route, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = async role => (await (await request('/api/team/login', '', 'POST', { username: role, password: 'synthetic-password-2026' })).json()).token;
  return { store, request, login, providerCalls };
}

test('team can read five-area reports while operator cannot change bot configuration or send campaigns', async t => {
  const { request, login, providerCalls } = await fixture(t);
  const token = await login('operator'); const manager = await login('admin');
  for (const route of ['/api/expansion/dashboard', '/api/expansion/remittances', '/api/expansion/leads', '/api/expansion/remittances/campaign']) {
    assert.equal((await request(route)).status, 401);
    assert.equal((await request(route, token)).status, 200);
  }
  const dashboard = await (await request('/api/expansion/dashboard', token)).json();
  assert.equal(dashboard.totals.contactsApproached, 1);
  assert.equal(dashboard.totals.withoutResponse, 1);
  assert.equal(dashboard.temperatures.unclassified, 1);
  assert.equal((await request('/api/settings', token, 'PUT', { companyName: 'No' })).status, 401);
  assert.equal((await request('/api/campaigns', token, 'POST', {})).status, 403);
  assert.equal((await request('/api/settings', manager, 'PUT', { companyName: 'Empresa' })).status, 200);
  assert.equal((await request('/api/team/users', manager)).status, 403);
  assert.equal((await request('/api/expansion/dashboard?from=invalid', token)).status, 400);
  assert.equal(providerCalls.length, 0);
});

test('read-only metrics create missing sent conversations and context survives claim and read', async t => {
  const { request, login } = await fixture(t);
  const token = await login('operator');
  await request('/api/expansion/dashboard', token);
  const list = await (await request('/api/attendance/conversations?response=unanswered', token)).json();
  assert.equal(list.length, 1); assert.equal(list[0].leadContext.displayName, 'ABC1D23');
  for (const action of ['', '/read', '/claim', '/release']) {
    const result = await request(`/api/attendance/conversations/${list[0].id}${action}`, token, action ? 'POST' : 'GET', action ? {} : undefined);
    assert.equal(result.status, 200);
    const detail = await result.json();
    assert.equal(detail.leadContext.remittanceId, 'campaign');
    assert.equal(detail.messages[0].text, 'Texto preparado');
  }
  const body = { event: 'MESSAGES_UPSERT', instance: 'chip1', data: { key: { id: 'reply', remoteJid: '5531999999999@s.whatsapp.net', fromMe: false }, messageTimestamp: Date.parse('2026-11-04T12:02:00Z') / 1000, message: { conversation: 'Sim' } } };
  for (let i=0;i<2;i++) assert.equal((await request('/webhooks/evolution', '', 'POST', body, { 'x-webhook-secret': 'webhook-test' })).status, 202);
  const dashboard = await (await request('/api/expansion/dashboard', token)).json();
  assert.equal(dashboard.totals.responded, 1);
  assert.equal((await (await request('/api/attendance/conversations?response=responded', token)).json()).length, 1);
});

test('authenticated document upload and download uses no external URL and unauthorized media requests are rejected', async t => {
  const { request, login, providerCalls } = await fixture(t);
  const token = await login('operator');
  const list = await (await request('/api/attendance/conversations', token)).json();
  const attachment = { fileName: '../../contrato.pdf', mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.7\nExample').toString('base64') };
  const response = await request(`/api/attendance/conversations/${list[0].id}/messages`, token, 'POST', { requestId: 'upload-file-0001', attachment });
  assert.equal(response.status, 201);
  const message = await response.json(); assert.equal(message.fileName, 'contrato.pdf');
  assert.equal(providerCalls.length, 1);
  const route = `/api/attendance/conversations/${list[0].id}/messages/${message.id}/media`;
  assert.equal((await request(route)).status, 401);
  const downloaded = await request(route, token);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('content-type'), 'application/pdf');
  assert.match(downloaded.headers.get('content-disposition'), /contrato.pdf/);
  assert.equal(await downloaded.text(), '%PDF-1.7\nExample');
  assert.equal((await request(`/api/attendance/conversations/${list[0].id}/messages/${message.id}/audio`, token)).status, 404);
});

test('temperature rules and history preview require management rights; preview never enables deletion', async t => {
  const { store, request, login } = await fixture(t);
  const operator = await login('operator'); const manager = await login('admin');
  assert.equal((await request('/api/temperature/settings')).status, 401);
  assert.equal((await request('/api/temperature/settings', operator)).status, 403);
  assert.equal((await request('/api/temperature/settings', manager)).status, 200);
  const before = structuredClone(store.state.jobs);
  const body = { from: '2026-11-04', to: '2026-11-04' };
  assert.equal((await request('/api/retention/preview', '', 'POST', body)).status, 401);
  assert.equal((await request('/api/retention/preview', operator, 'POST', body)).status, 403);
  const preview = await (await request('/api/retention/preview', manager, 'POST', body)).json();
  assert.equal(preview.enabled, false);
  assert.equal(preview.canConfirm, false);
  assert.equal((await request('/api/retention/confirm', manager, 'POST', { planId: preview.planId, scope: 'panel_only', confirmation: 'APAGAR HISTÓRICO DO PAINEL', enabled: true })).status, 409);
  assert.deepEqual(store.state.jobs, before);
  const settings = await request('/api/temperature/settings', manager, 'PUT', { enabled: false, expectedVersion: 1, rules: [] });
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).version, 2);
  assert.equal((await request('/api/temperature/settings', manager, 'PUT', { enabled: false, expectedVersion: 1, rules: [] })).status, 409);
});

test('review pagination and bulk selection remain administrative and never disclose unmasked phones', async t => {
  const { request, login } = await fixture(t);
  const operator = await login('operator'); const manager = await login('admin');
  for (const route of ['/api/review/leads', '/api/review/selection']) {
    assert.equal((await request(route)).status, 401);
    assert.equal((await request(route, operator)).status, 403);
    assert.equal((await request(route, manager)).status, 200);
  }
  const page = await (await request('/api/review/leads?pageSize=1', manager)).json();
  assert.equal(page.pagination.total, 1);
  assert.equal(page.items.length, 1);
  assert.notEqual(page.items[0].phones[0], '5531999999999');
  const selection = await (await request('/api/review/selection', manager)).json();
  assert.deepEqual(selection.ids, ['lead']);
  assert.equal(JSON.stringify(selection).includes('5531999999999'), false);
  assert.equal((await request('/api/review/leads?pageSize=201', manager)).status, 400);
  assert.equal((await request('/api/review/leads?sourceKey=invalid', manager)).status, 400);
});

test('attendance pages bound list and history responses and invalid cursors never mutate read or assignment state', async t => {
  const { store, request, login, providerCalls } = await fixture(t);
  const token = await login('operator');
  const created = await (await request('/api/attendance/conversations', token)).json();
  const id = created[0].id;
  store.update(state => {
    const conversation = state.attendance.conversations.find(item => item.id === id);
    conversation.unread = 7;
    conversation.messages.push(...Array.from({ length: 104 }, (_, index) => ({ id: `history-${index}`, direction: 'inbound', type: 'text', text: `Mensagem ${index}`, at: new Date(Date.parse('2026-11-04T12:02:00Z') + index * 1000).toISOString(), status: 'received' })));
    state.attendance.conversations.push({ id: 'other', instance: 'chip1', phone: '5531999998888', name: 'Outro contato', unread: 0, updatedAt: '2026-11-04T12:00:00Z', messages: [] });
  });
  const listRoute = '/api/attendance/conversations?page=1&pageSize=1';
  assert.equal((await request(listRoute)).status, 401);
  const firstPage = await (await request(listRoute, token)).json();
  assert.equal(firstPage.items.length, 1);
  assert.equal(firstPage.pagination.total, 2);
  assert.equal(firstPage.items[0].messages, undefined);
  const first = await (await request(`/api/attendance/conversations/${id}?limit=50`, token)).json();
  assert.equal(first.messages.length, 50);
  assert.equal(first.messagePagination.total, 105);
  assert.equal(first.messagePagination.hasMore, true);
  assert.equal(first.leadContext.remittanceId, 'campaign');
  const second = await (await request(`/api/attendance/conversations/${id}?limit=50&before=${encodeURIComponent(first.messagePagination.nextBefore)}`, token)).json();
  const third = await (await request(`/api/attendance/conversations/${id}?limit=50&before=${encodeURIComponent(second.messagePagination.nextBefore)}`, token)).json();
  assert.equal(second.messages.length, 50);
  assert.equal(third.messages.length, 5);
  assert.equal(third.messagePagination.hasMore, false);
  const allIds = [...third.messages, ...second.messages, ...first.messages].map(item => item.id);
  assert.equal(new Set(allIds).size, 105);
  assert.deepEqual(allIds, store.state.attendance.conversations.find(item => item.id === id).messages.map(item => item.id));
  for (const action of ['read', 'claim', 'release']) {
    assert.equal((await request(`/api/attendance/conversations/${id}/${action}?limit=0`, token, 'POST', {})).status, 400);
    assert.equal((await request(`/api/attendance/conversations/${id}/${action}?limit=50&before=removed-id`, token, 'POST', {})).status, 409);
  }
  assert.equal(store.state.attendance.conversations.find(item => item.id === id).unread, 7);
  assert.equal(store.state.attendance.conversations.find(item => item.id === id).assignment, undefined);
  for (const action of ['read', 'claim', 'release']) {
    const response = await request(`/api/attendance/conversations/${id}/${action}?limit=50`, token, 'POST', {});
    assert.equal(response.status, 200);
    const data = await response.json(); assert.equal(data.messages.length, 50); assert.equal(data.messagePagination.total, 105);
  }
  assert.equal((await request('/api/attendance/conversations?pageSize=201', token)).status, 400);
  store.update(state => { state.instances[0].role = 'attendance'; });
  const opened = await request('/api/attendance/conversations?limit=20', token, 'POST', { instance: 'chip1', phone: '5531999999999' });
  assert.equal(opened.status, 201);
  const openedBody = await opened.json(); assert.equal(openedBody.messages.length, 20); assert.equal(openedBody.messagePagination.total, 105);
  assert.equal((await request('/api/attendance/conversations?limit=201', token, 'POST', { instance: 'chip1', phone: '5531999997777' })).status, 400);
  assert.equal(store.state.attendance.conversations.length, 2);
  assert.equal(providerCalls.length, 0);
});

test('an import between selection and confirmation blocks stale approval and queue creation', async t => {
  const { store, request, login, providerCalls } = await fixture(t);
  const manager = await login('admin');
  const sourceKey = JSON.stringify(['', 'MG.pdf']);
  const page = await (await request('/api/review/leads?sourceKey=' + encodeURIComponent(sourceKey), manager)).json();
  const review = { importRevision: page.importRevision, sourceKey, infractionCode: '' };
  const first = await request('/api/leads/permission', manager, 'POST', { ids: ['lead'], permission: 'approved', reason: 'Conferido pela equipe', review });
  assert.equal(first.status, 200);
  store.update(state => {
    state.leads[0].sourceBatchId = 'outro-lote'; state.leads[0].contactPermission = 'pending_review';
    auditLog.append(state, { id: 'import-after-selection', action: 'leads.imported', at: '2026-11-04T12:03:00Z' });
  });
  assert.equal((await request('/api/leads/permission', manager, 'POST', { ids: ['lead'], permission: 'approved', reason: 'Seleção anterior', review })).status, 409);
  const jobsBefore = structuredClone(store.state.jobs);
  assert.equal((await request('/api/campaigns/campaign/activate', manager, 'POST', { leadIds: ['lead'], review })).status, 409);
  assert.equal(store.state.leads[0].contactPermission, 'pending_review');
  assert.deepEqual(store.state.jobs, jobsBefore);
  const current = await (await request('/api/review/leads', manager)).json();
  const wrongFilter = { ...review, importRevision: current.importRevision };
  assert.equal((await request('/api/leads/permission', manager, 'POST', { ids: ['lead'], permission: 'approved', reason: 'Arquivo incorreto', review: wrongFilter })).status, 409);
  assert.equal((await request('/api/leads/permission', manager, 'POST', { ids: ['lead'], permission: 'approved', reason: 'Inválido', review: {} })).status, 400);
  assert.equal(providerCalls.length, 0);
});

test('sixteen selected recipients remain valid through identical imports from two bases and enqueue only once', async t => {
  const { store, request, login, providerCalls } = await fixture(t);
  const manager = await login('admin');
  store.update(state => { state.leads = []; state.jobs = []; state.campaigns = []; });
  const batch = (count, group, firstPhone) => Array.from({ length: count }, (_, index) => ({ schemaVersion: 1, dataMode: 'live', sourceId: `${group}-${index}`, sourceBatchId: group, sourceFile: `${group}.pdf`, type: 'infraction', name: `Contato ${index}`, phones: [`1199999${firstPhone + index}`], plate: `TST${String(index).padStart(4, '0')}`, infractionCode: '50100', sourceUpdatedAt: '2026-11-04T12:00:00Z' }));
  const selectedBase = batch(16, 'selected-base', 1000);
  const otherBase = batch(49, 'other-base', 2000);
  const importBase = async items => {
    const response = await request('/api/v1/leads/import', 'bridge-test', 'POST', { leads: items });
    assert.equal(response.status, 200);
    return response.json();
  };
  await importBase(otherBase); await importBase(selectedBase);
  const sourceKey = JSON.stringify(['selected-base', 'selected-base.pdf']);
  const route = '/api/review/leads?sourceKey=' + encodeURIComponent(sourceKey);
  const page = await (await request(route, manager)).json();
  assert.equal(page.pagination.total, 16); assert.equal(store.state.leads.length, 65);
  const ids = page.items.map(item => item.id);
  const review = { importRevision: page.importRevision, sourceKey, infractionCode: '' };
  for (let cycle = 0; cycle < 2; cycle++) {
    assert.equal((await importBase(otherBase)).updated, 49);
    assert.equal((await importBase(selectedBase)).updated, 16);
  }
  const approved = await request('/api/leads/permission', manager, 'POST', { ids, permission: 'approved', reason: 'Conferido', review });
  assert.equal(approved.status, 200); assert.equal((await approved.json()).changed, 16);
  await importBase(otherBase);
  await importBase(selectedBase.map(item => ({ ...item, sourceUpdatedAt: '2026-11-04T12:05:00Z' })));
  assert.equal((await (await request(route, manager)).json()).importRevision, review.importRevision);
  const creation = await request('/api/campaigns', manager, 'POST', { name: 'Remessa de dezesseis', template: 'Olá {{nome}}. Placa {{placa}}.', instanceIds: ['line'], routingMode: 'round_robin', minDelayMs: 1000, maxDelayMs: 1000 });
  assert.equal(creation.status, 201);
  const campaign = await creation.json();
  const activated = await request(`/api/campaigns/${campaign.id}/activate`, manager, 'POST', { leadIds: ids, review });
  assert.equal(activated.status, 200); assert.equal((await activated.json()).created, 16);
  assert.equal(store.state.jobs.length, 16);
  assert.deepEqual(new Set(store.state.jobs.map(job => job.leadId)), new Set(ids));
  assert.equal(store.state.jobs.every(job => job.status === 'queued'), true);
  assert.equal(store.state.leads.filter(lead => lead.contactPermission === 'approved').length, 16);
  await importBase(otherBase); await importBase(selectedBase);
  const jobsBefore = structuredClone(store.state.jobs);
  const repeated = await request(`/api/campaigns/${campaign.id}/activate`, manager, 'POST', { leadIds: ids, review });
  assert.equal(repeated.status, 400, 'não há novos destinatários para esta campanha; não é um conflito de revisão');
  assert.match((await repeated.json()).error, /Nenhum lead aprovado e inedito/);
  assert.deepEqual(store.state.jobs, jobsBefore);
  assert.equal(providerCalls.length, 0);
});

test('real recipient or message changes still reject stale approval and activation without modifying permission or jobs', async t => {
  const { store, request, login, providerCalls } = await fixture(t);
  const manager = await login('admin');
  const original = { ...structuredClone(store.state.leads[0]), phones: ['5531999999999', '5531999998888'], contactPermission: 'pending_review' };
  const sourceKey = JSON.stringify(['', 'MG.pdf']);
  const cases = [
    { phones: ['5531988889999', '5531999998888'] }, // Same public phone mask, different recipient.
    { phones: [...original.phones].reverse() },
    { name: 'Nome corrigido depois da seleção' },
    { plate: 'XYZ9A99' },
    { sourceBatchId: 'outro-lote' }
  ];
  for (const change of cases) {
    store.update(state => { state.leads[0] = structuredClone(original); });
    const page = await (await request('/api/review/leads?sourceKey=' + encodeURIComponent(sourceKey), manager)).json();
    const review = { importRevision: page.importRevision, sourceKey, infractionCode: '' };
    store.update(state => { Object.assign(state.leads[0], change); });
    const jobsBefore = structuredClone(store.state.jobs);
    const permission = await request('/api/leads/permission', manager, 'POST', { ids: ['lead'], permission: 'approved', reason: 'Seleção antiga', review });
    assert.equal(permission.status, 409, `aprovação bloqueada para ${Object.keys(change).join(',')}`);
    const activation = await request('/api/campaigns/campaign/activate', manager, 'POST', { leadIds: ['lead'], review });
    assert.equal(activation.status, 409, `ativação bloqueada para ${Object.keys(change).join(',')}`);
    assert.equal(store.state.leads[0].contactPermission, 'pending_review');
    assert.deepEqual(store.state.jobs, jobsBefore);
  }
  assert.equal(providerCalls.length, 0);
});
