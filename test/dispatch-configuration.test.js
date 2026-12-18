import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/infra/json-store.js';
import { BotService } from '../src/services/bot-service.js';

async function fixture(t, leadCount = 3) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-configuration-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new JsonStore(directory); store.load();
  let time = Date.parse('2030-11-04T12:00:00Z');
  const calls = [];
  const evolution = {
    configured: () => true, createInstance: async () => ({}),
    sendText: async (line, phone, message) => { calls.push({ line, phone, message, at: time }); return { key: { id: `accepted-${calls.length}` } }; }
  };
  const clock = () => new Date(time);
  const service = new BotService({ store, evolution, dispatchEnabled: true, clock });
  for (const name of ['line0', 'line1', 'line2']) await service.addInstance(name);
  for (const line of store.state.instances) line.state = 'open';
  service.importLeads(Array.from({ length: leadCount }, (_, index) => ({
    schemaVersion: 1, dataMode: 'live', sourceId: `synthetic-${index}`, name: `Pessoa ${index}`, phones: [`1199999${1000 + index}`],
    plate: `ABC1D${String(20 + index).padStart(2, '0')}`, infractionDescription: 'Dirigir sem equipamento obrigatorio'
  })));
  service.setLeadPermission(store.state.leads.map(lead => lead.id), 'approved', 'Dados sinteticos, sem rede');
  const configuration = (extra = {}) => ({
    template: 'Mensagem {{nome}}', instanceIds: store.state.instances.map(line => line.id),
    routingMode: 'round_robin', minDelayMs: 1000, maxDelayMs: 1000, ...extra
  });
  return { store, service, calls, evolution, clock, configuration, advance: milliseconds => { time += milliseconds; } };
}

test('an edited model blocks stale draft activation; explicit review updates the draft and sends the exact saved preview', async t => {
  const c = await fixture(t);
  const model = c.service.saveModel({ name: 'Mensagem personalizada', type: 'infraction', template: 'Antigo {{nome}}' });
  const draft = c.service.createCampaign(c.configuration({ modelId: model.id, modelVersion: model.version }));
  const saved = c.service.saveModel({ template: 'Olá {{primeiro_nome}}!\n\nPlaca: {{placa}}. Atendente: {{nome_atendente}}.', expectedVersion: model.version }, model.id);
  const leadIds = c.store.state.leads.map(lead => lead.id);
  assert.throws(() => c.service.activateCampaign(draft.id, leadIds, 1), error => error.status === 409 && /rascunho/.test(error.message));
  assert.equal(c.store.state.jobs.length, 0);
  const updated = c.service.updateCampaignDraft(draft.id, c.configuration({
    expectedConfigurationVersion: 1, modelId: saved.id, modelVersion: saved.version, senderName: 'Alexia', minDelayMs: 45000, maxDelayMs: 45000
  }));
  assert.equal(updated.id, draft.id);
  assert.equal(updated.configurationVersion, 2);
  assert.equal(updated.modelVersion, saved.version);
  const preview = c.service.previewMessage(leadIds[0], 'Alexia', '', saved.id, saved.version);
  c.service.activateCampaign(draft.id, leadIds, 2);
  assert.equal(c.store.state.jobs[0].message, preview.message);
  c.service.saveModel({ template: 'Outra edição {{nome}}' }, saved.id);
  assert.equal(await c.service.tick(), true);
  assert.equal(c.calls[0].message, preview.message);
  assert.equal(await c.service.tick(), false);
  c.advance(44999);
  assert.equal(await c.service.tick(), false);
  c.advance(1);
  assert.equal(await c.service.tick(), true);
  assert.deepEqual(c.calls.map(call => call.line), ['line0', 'line1']);
  assert.equal(c.calls[1].at - c.calls[0].at, 45000);
  assert.equal(c.calls[1].message, 'Olá Pessoa!\n\nPlaca: ABC1D21. Atendente: Alexia.');
});

test('reviewed draft rejects stale configuration versions and cannot rewrite any existing queue', async t => {
  const c = await fixture(t);
  const draft = c.service.createCampaign(c.configuration());
  assert.throws(() => c.service.updateCampaignDraft(draft.id, c.configuration({ expectedConfigurationVersion: 0 })), error => error.status === 409);
  assert.equal(draft.template, 'Mensagem {{nome}}');
  const createdAt = draft.createdAt;
  const updated = c.service.updateCampaignDraft(draft.id, c.configuration({ expectedConfigurationVersion: 1, template: 'Revisado {{nome}}' }));
  assert.equal(updated.createdAt, createdAt);
  assert.equal(c.store.state.campaigns.length, 1);
  assert.throws(() => c.service.activateCampaign(draft.id, [c.store.state.leads[0].id], 1), error => error.status === 409);
  c.service.activateCampaign(draft.id, [c.store.state.leads[0].id], 2);
  const jobs = structuredClone(c.store.state.jobs);
  c.service.pauseCampaign(draft.id);
  assert.throws(() => c.service.updateCampaignDraft(draft.id, c.configuration({ expectedConfigurationVersion: 2, template: 'Não substituir' })), error => error.status === 409);
  assert.deepEqual(c.store.state.jobs, jobs);
  c.store.state.campaigns[0].status = 'draft';
  assert.throws(() => c.service.updateCampaignDraft(draft.id, c.configuration({ expectedConfigurationVersion: 2 })), error => error.status === 409);
  assert.deepEqual(c.store.state.jobs, jobs);
  assert.equal(c.calls.length, 0);
});

test('deleted models require explicit draft review; routing edits invalidate an already reviewed version', async t => {
  const c = await fixture(t);
  const model = c.service.saveModel({ name: 'Modelo descartado', type: 'infraction', template: 'Olá {{nome}}' });
  const draft = c.service.createCampaign(c.configuration({ modelId: model.id }));
  c.service.deleteModel(model.id);
  assert.throws(() => c.service.activateCampaign(draft.id, [c.store.state.leads[0].id]), error => error.status === 409);
  c.service.updateCampaignDraft(draft.id, c.configuration({ expectedConfigurationVersion: 1, template: 'Texto revisto {{nome}}' }));
  assert.equal(c.store.state.campaigns[0].modelId, undefined);
  c.service.setCampaignRouting(draft.id, { routingMode: 'primary' });
  assert.throws(() => c.service.activateCampaign(draft.id, [c.store.state.leads[0].id], 2), error => error.status === 409);
  assert.equal(c.store.state.jobs.length, 0);
});

test('round-robin reserves the next line before an ambiguous send and retains it after restart', async t => {
  const c = await fixture(t);
  const draft = c.service.createCampaign(c.configuration());
  c.service.activateCampaign(draft.id, c.store.state.leads.map(lead => lead.id));
  const sendText = c.evolution.sendText;
  c.evolution.sendText = async (...args) => { await sendText(...args); throw new Error('Tempo limite depois do envio'); };
  assert.equal(await c.service.tick(), true);
  assert.equal(c.store.state.jobs[0].status, 'unknown');
  assert.equal(draft.routingCursor, 1);
  c.evolution.sendText = sendText;
  const loaded = new JsonStore(c.store.dataDir); loaded.load();
  const restarted = new BotService({ store: loaded, evolution: c.evolution, dispatchEnabled: true, clock: c.clock });
  assert.equal(await restarted.tick(), false);
  c.advance(1000);
  assert.equal(await restarted.tick(), true);
  c.advance(1000);
  assert.equal(await restarted.tick(), true);
  assert.deepEqual(c.calls.map(call => call.line), ['line0', 'line1', 'line2']);
  assert.equal(new Set(c.calls.map(call => call.phone)).size, 3, 'unknown message was not retried');
});

test('a failed durable reservation does not advance round-robin or send a message', async t => {
  const c = await fixture(t);
  const draft = c.service.createCampaign(c.configuration());
  c.service.activateCampaign(draft.id, c.store.state.leads.map(lead => lead.id));
  const save = c.store.save.bind(c.store);
  c.store.save = () => { throw new Error('Disco indisponivel'); };
  await assert.rejects(c.service.tick(), /Disco/);
  assert.equal(c.calls.length, 0);
  assert.equal(c.store.state.campaigns[0].routingCursor, 0);
  assert.equal(c.store.state.jobs[0].status, 'queued');
  c.store.save = save;
  assert.equal(await c.service.tick(), true);
  assert.equal(c.calls[0].line, 'line0');
});

async function pendingFixture(t) {
  const c = await fixture(t, 30);
  const model = c.service.saveModel({ name: 'Modelo da remessa', type: 'infraction', template: 'Antigo {{nome}}' });
  const campaign = c.service.createCampaign(c.configuration({ modelId: model.id, modelVersion: model.version, instanceIds: [c.store.state.instances[0].id] }));
  c.service.activateCampaign(campaign.id, c.store.state.leads.map(lead => lead.id));
  const timestamp = c.clock().toISOString();
  for (const [index, job] of c.store.state.jobs.entries()) {
    if (index < 5) Object.assign(job, { status: 'sent', attempts: 1, sentAt: timestamp, providerMessageId: `historical-${index}` });
    else if (index < 8) Object.assign(job, { status: 'failed', attempts: 1, error: 'Falha historica preservada' });
  }
  campaign.nextDispatchAt = new Date(c.clock().getTime() + 90000).toISOString();
  c.service.pauseCampaign(campaign.id);
  const updated = c.service.saveModel({ template: 'Olá {{nome}}!\n\nPlaca: {{placa}}. Atendente: {{nome_atendente}}.\n{{descricao_infracao}}', expectedVersion: model.version }, model.id);
  const input = c.configuration({ expectedConfigurationVersion: 1, modelId: updated.id, modelVersion: updated.version, senderName: 'Alexia', minDelayMs: 60000, maxDelayMs: 120000 });
  return { ...c, campaign, input };
}

test('pending timing review saves a fixed 120-second interval without schedule restrictions or changing processed history', async t => {
  const c = await pendingFixture(t);
  const history = structuredClone(c.store.state.jobs.filter(job => job.status !== 'queued'));
  const ids = c.store.state.jobs.map(job => job.id);
  const input = { ...c.input, minDelayMs: 120000, maxDelayMs: 120000, deliverySchedule: { enabled: false } };
  const preview = c.service.previewPendingCampaign(c.campaign.id, input);
  assert.equal(preview.next.minDelayMs, 120000);
  assert.equal(preview.next.maxDelayMs, 120000);
  assert.equal(preview.next.deliverySchedule.enabled, false);
  const result = c.service.updatePendingCampaign(c.campaign.id, { ...input, reviewToken: preview.reviewToken, confirmed: true });
  assert.equal(result.campaign.status, 'paused');
  assert.equal(result.campaign.minDelayMs, 120000);
  assert.equal(result.campaign.maxDelayMs, 120000);
  assert.equal(result.campaign.deliverySchedule.enabled, false);
  assert.deepEqual(c.store.state.jobs.map(job => job.id), ids);
  assert.deepEqual(c.store.state.jobs.filter(job => job.status !== 'queued'), history);
  assert.equal(await c.service.tick(), false);
  assert.equal(c.calls.length, 0);
});

test('inverted or invalid campaign intervals are rejected instead of silently clamped', async t => {
  const c = await pendingFixture(t);
  const before = structuredClone(c.store.state);
  for (const [minDelayMs, maxDelayMs] of [[240000,120000],[0,120000],[1000,86400001],[1000.5,120000]]) {
    assert.throws(() => c.service.previewPendingCampaign(c.campaign.id, { ...c.input, minDelayMs, maxDelayMs }), /Intervalos/);
    assert.deepEqual(c.store.state, before);
  }
});

test('explicit paused-queue review changes exactly 22 never-attempted messages and preserves five sent and three failed records', async t => {
  const c = await pendingFixture(t);
  const before = structuredClone(c.store.state);
  const history = before.jobs.filter(job => job.status !== 'queued');
  const queuedBefore = before.jobs.filter(job => job.status === 'queued');
  const preview = c.service.previewPendingCampaign(c.campaign.id, c.input);
  assert.deepEqual(c.store.state, before, 'dry-run changes no persistent state');
  assert.equal(preview.pendingCount, 22);
  assert.equal(preview.changedMessages, 22);
  assert.deepEqual(preview.historicalCounts, { sent: 5, failed: 3 });
  assert.match(preview.previous.templateHash, /^[a-f0-9]{64}$/);
  assert.match(preview.next.templateHash, /^[a-f0-9]{64}$/);
  assert.notEqual(preview.previous.templateHash, preview.next.templateHash);
  assert.equal(preview.preview.leadId, queuedBefore[0].leadId);
  assert.match(preview.preview.message, /Olá Pessoa 8!/);
  assert.equal(Date.parse(preview.expiresAt) - c.clock().getTime(), 300000);
  assert.throws(() => c.service.updatePendingCampaign(c.campaign.id, { ...c.input, reviewToken: preview.reviewToken }), error => error.status === 409);
  const result = c.service.updatePendingCampaign(c.campaign.id, { ...c.input, reviewToken: preview.reviewToken, confirmed: true });
  assert.equal(result.updated, 22);
  assert.equal(result.changedMessages, 22);
  assert.equal(result.historicalUntouched, 8);
  assert.equal(result.campaign.status, 'paused');
  assert.equal(result.campaign.configurationVersion, 2);
  assert.equal(result.campaign.instanceIds.length, 3);
  assert.equal(result.campaign.minDelayMs, 60000);
  assert.equal(result.campaign.maxDelayMs, 120000);
  assert.equal(result.campaign.nextDispatchAt, before.campaigns[0].nextDispatchAt, 'review cannot shorten a previous cooldown');
  assert.deepEqual(c.store.state.jobs.filter(job => job.status !== 'queued'), history);
  const queued = c.store.state.jobs.filter(job => job.status === 'queued');
  for (const [index, job] of queued.entries()) {
    const original = queuedBefore[index];
    for (const field of ['id', 'phone', 'status', 'attempts', 'idempotencyKey', 'createdAt', 'availableAt']) assert.deepEqual(job[field], original[field]);
    assert.equal(job.configurationVersion, 2);
    assert.equal(job.modelVersion, c.input.modelVersion);
    assert.equal(job.templateHash, preview.next.templateHash);
    assert.match(job.message, /Atendente: Alexia/);
  }
  const entry = c.store.state.audit.find(item => item.action === 'campaign.pending-reviewed');
  assert.equal(entry.jobs, 22);
  assert.equal(entry.previousTemplateHash, preview.previous.templateHash);
  assert.equal(entry.templateHash, preview.next.templateHash);
  assert.equal(JSON.stringify(entry).includes('Pessoa'), false);
  assert.equal(JSON.stringify(entry).includes('1199999'), false);
  assert.equal(await c.service.tick(), false, 'review never resumes the campaign');
  assert.equal(c.calls.length, 0);
  assert.throws(() => c.service.updatePendingCampaign(c.campaign.id, { ...c.input, reviewToken: preview.reviewToken, confirmed: true }), error => error.status === 409);
  c.service.resumeCampaign(c.campaign.id, 2);
  assert.equal(c.store.state.campaigns[0].status, 'active');
  assert.equal(c.calls.length, 0, 'resume itself sends nothing');
});

test('paused-queue review refuses uncertain, in-flight, previously attempted, suppressed or changed-phone messages atomically', async t => {
  const cases = [
    ['in flight', c => { c.store.state.jobs[8].status = 'sending'; }],
    ['uncertain', c => { c.store.state.jobs[8].status = 'unknown'; }],
    ['attempted', c => { c.store.state.jobs[8].attempts = 1; }],
    ['started', c => { c.store.state.jobs[8].startedAt = c.clock().toISOString(); }],
    ['provider acknowledgement', c => { c.store.state.jobs[8].providerMessageId = 'already-accepted'; }],
    ['permission withdrawn', c => { c.store.state.leads[8].contactPermission = 'blocked'; }],
    ['changed phone', c => { c.store.state.leads[8].phones = ['5511999999999']; }],
    ['suppressed', c => { c.store.state.suppressedPhones.push(c.store.state.jobs[8].phone); }],
    ['missing model variable', c => { c.store.state.leads[8].plate = ''; }]
  ];
  for (const [name, change] of cases) await t.test(name, async inner => {
    const c = await pendingFixture(inner);
    change(c);
    const before = structuredClone(c.store.state);
    assert.throws(() => c.service.previewPendingCampaign(c.campaign.id, c.input));
    assert.deepEqual(c.store.state, before);
    assert.equal(c.calls.length, 0);
  });
});

test('paused-queue review token expires, detects changed messages and rendered source data, and cannot be reused after restart', async t => {
  for (const mutation of ['expiry', 'message', 'lead', 'restart']) await t.test(mutation, async inner => {
    const c = await pendingFixture(inner);
    const preview = c.service.previewPendingCampaign(c.campaign.id, c.input);
    let service = c.service;
    if (mutation === 'expiry') c.advance(300000);
    if (mutation === 'message') c.store.state.jobs[8].message = 'Outro texto alterado por um operador';
    if (mutation === 'lead') c.store.state.leads[8].name = 'Pessoa corrigida';
    if (mutation === 'restart') service = new BotService({ store: c.store, evolution: c.evolution, dispatchEnabled: true, clock: c.clock });
    const before = structuredClone(c.store.state);
    assert.throws(() => service.updatePendingCampaign(c.campaign.id, { ...c.input, reviewToken: preview.reviewToken, confirmed: true }), error => error.status === 409);
    assert.deepEqual(c.store.state, before);
    assert.equal(c.calls.length, 0);
  });
});

test('paused-queue review rolls back every message and the campaign when durable persistence fails', async t => {
  const c = await pendingFixture(t);
  const preview = c.service.previewPendingCampaign(c.campaign.id, c.input);
  const before = structuredClone(c.store.state);
  c.store.save = () => { throw new Error('Disco indisponivel'); };
  assert.throws(() => c.service.updatePendingCampaign(c.campaign.id, { ...c.input, reviewToken: preview.reviewToken, confirmed: true }), /Disco/);
  assert.deepEqual(c.store.state, before);
  assert.equal(c.calls.length, 0);
});

test('resuming an outdated model requires explicit frozen-text acknowledgement and never rewrites its queued messages', async t => {
  const c = await pendingFixture(t);
  const messages = c.store.state.jobs.map(job => job.message);
  assert.throws(() => c.service.resumeCampaign(c.campaign.id), error => error.status === 409 && /modelo/.test(error.message));
  assert.equal(c.store.state.campaigns[0].status, 'paused');
  assert.throws(() => c.service.resumeCampaign(c.campaign.id, 2, true), error => error.status === 409);
  c.service.resumeCampaign(c.campaign.id, 1, true);
  assert.deepEqual(c.store.state.jobs.map(job => job.message), messages);
  assert.equal(c.store.state.campaigns[0].status, 'active');
  assert.equal(c.calls.length, 0);
  assert.equal(c.store.state.audit[1].action, 'campaign.frozen-model-acknowledged');
});
