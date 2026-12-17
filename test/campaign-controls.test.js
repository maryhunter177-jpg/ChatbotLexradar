import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/infra/json-store.js';
import { BotService } from '../src/services/bot-service.js';

async function fixture(t, { lines = 1, leads = 3, dispatchEnabled = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-controls-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new JsonStore(directory); store.load();
  let time = Date.parse('2030-11-04T12:00:00Z');
  const calls = [];
  const evolution = {
    configured: () => true, createInstance: async () => ({}),
    connectionState: async () => ({ instance: { state: 'open' } }),
    connect: async () => ({ base64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1cAAAAASUVORK5CYII=' }),
    sendText: async (...args) => { calls.push(args); return { key: { id: `confirmed-${calls.length}` } }; }
  };
  const service = new BotService({ store, evolution, dispatchEnabled, clock: () => new Date(time) });
  for (let index = 0; index < lines; index++) await service.addInstance(`line${index}`);
  for (const line of store.state.instances) { line.state = 'open'; line.phoneNumber = '5511999998888'; }
  service.importLeads(Array.from({ length: leads }, (_, index) => ({ schemaVersion: 1, dataMode: 'live', sourceId: `lead-${index}`, name: `Cliente ${index}`, plate: `ABC${index}D23`, phones: [`1199999${String(1000 + index)}`], sourceFile: 'origin.csv', sourceBatchId: 'origin-batch' })));
  service.setLeadPermission(store.state.leads.map(lead => lead.id), 'approved', 'Local fixture');
  const campaign = lines ? service.createCampaign({ template: 'Olá {{nome}}', instanceIds: store.state.instances.map(line => line.id), minDelayMs: 1000, maxDelayMs: 1000 }) : null;
  return { directory, store, service, evolution, calls, campaign, advance: (ms = 1000) => { time += ms; }, clock: () => new Date(time) };
}

test('pause and resume use existing pending jobs without regenerating messages or bypassing cooldown', async t => {
  const c = await fixture(t);
  c.service.activateCampaign(c.campaign.id, c.store.state.leads.map(lead => lead.id));
  assert.equal(await c.service.tick(), true);
  const jobsBefore = c.store.state.jobs.map(job => ({ id: job.id, message: job.message }));
  const cooldown = c.campaign.nextDispatchAt;
  c.service.pauseCampaign(c.campaign.id);
  assert.equal(await c.service.tick(), false);
  const result = c.service.resumeCampaign(c.campaign.id);
  assert.equal(result.queued, 2);
  assert.equal(result.campaign.status, 'active');
  assert.equal(c.campaign.nextDispatchAt, cooldown);
  assert.equal(await c.service.tick(), false);
  assert.deepEqual(c.store.state.jobs.map(job => ({ id: job.id, message: job.message })), jobsBefore);
  c.advance();
  assert.equal(await c.service.tick(), true);
  c.advance();
  assert.equal(await c.service.tick(), true);
  assert.equal(c.calls.length, 3);
  assert.equal(new Set(c.calls.map(call => call[1])).size, 3);
  assert.equal(c.campaign.status, 'completed');
  assert.equal(c.campaign.completionStatus, 'completed');
  assert.throws(() => c.service.resumeCampaign(c.campaign.id), /pausada/);
});

test('resume refuses drafts, active campaigns and paused campaigns without queued work', async t => {
  const c = await fixture(t, { leads: 1 });
  assert.throws(() => c.service.resumeCampaign(c.campaign.id), /pausada/);
  c.service.activateCampaign(c.campaign.id, [c.store.state.leads[0].id]);
  assert.throws(() => c.service.resumeCampaign(c.campaign.id), /pausada/);
  c.service.pauseCampaign(c.campaign.id);
  c.store.state.jobs[0].status = 'unknown';
  assert.throws(() => c.service.resumeCampaign(c.campaign.id), /pendentes/);
  assert.equal(c.store.state.jobs.length, 1);
  assert.equal(c.store.state.jobs[0].status, 'unknown');
});

test('terminal uncertain campaign closes its queue with attention flag and never resends', async t => {
  const c = await fixture(t, { leads: 1 });
  c.service.activateCampaign(c.campaign.id, [c.store.state.leads[0].id]);
  let attempts = 0;
  c.evolution.sendText = async () => { attempts++; throw new Error('timeout'); };
  assert.equal(await c.service.tick(), true);
  assert.equal(c.campaign.status, 'completed');
  assert.equal(c.campaign.completionStatus, 'attention_required');
  assert.equal(c.store.state.jobs[0].status, 'unknown');
  c.advance(86400000);
  assert.equal(await c.service.tick(), false);
  assert.equal(attempts, 1);
});

test('restart closes an interrupted queue with attention while preserving disabled sending', async t => {
  const c = await fixture(t, { leads: 1 });
  c.service.activateCampaign(c.campaign.id, [c.store.state.leads[0].id]);
  const job = c.store.state.jobs[0]; job.status = 'sending'; c.store.save();
  const reloaded = new JsonStore(c.directory); reloaded.load();
  const service = new BotService({ store: reloaded, evolution: c.evolution, dispatchEnabled: false, clock: c.clock });
  assert.equal(reloaded.state.jobs[0].status, 'unknown');
  assert.equal(reloaded.state.campaigns[0].status, 'completed');
  assert.equal(reloaded.state.campaigns[0].completionStatus, 'attention_required');
  assert.equal(await service.tick(), false);
  assert.equal(c.calls.length, 0);
});

test('prepared snapshots and sender identity survive lead changes and phone replacement', async t => {
  const c = await fixture(t, { leads: 1 });
  const lead = c.store.state.leads[0]; lead.temperature = 'hot';
  c.service.activateCampaign(c.campaign.id, [lead.id]);
  const expected = { ...c.store.state.jobs[0].leadSnapshot };
  lead.name = 'Changed later'; lead.plate = 'ZZZ9Z99'; lead.sourceFile = 'different.csv'; lead.temperature = 'cold';
  assert.equal(await c.service.tick(), true);
  const job = c.store.state.jobs[0];
  c.store.state.instances[0].phoneNumber = '5511999997777';
  c.store.state.instances[0].name = 'renamed-line';
  assert.deepEqual(job.leadSnapshot, expected);
  assert.equal(job.leadSnapshot.name, 'Cliente 0');
  assert.equal(job.leadSnapshot.temperature, 'hot');
  assert.equal(job.instanceName, 'line0');
  assert.equal(job.senderPhone, '5511999998888');
  assert.equal(job.message, 'Olá Cliente 0');
});

test('deleting a line disconnects only that line and preserves historical records',async t=>{
  const c=await fixture(t,{lines:2});let connection='open';const deleted=[];
  c.evolution.connectionState=async()=>({instance:{state:connection}});
  c.evolution.logout=async()=>{connection='close';};
  c.evolution.deleteInstance=async name=>{deleted.push(name);};
  const target=c.store.state.instances[0],other=structuredClone(c.store.state.instances[1]);
  const jobs=structuredClone(c.store.state.jobs);
  const result=await c.service.deleteInstance(target.id);
  assert.equal(result.deleted,true);assert.deepEqual(deleted,[target.name]);
  assert.equal(c.service.status().instances.length,1);assert.deepEqual(c.store.state.instances[1],other);
  assert.ok(c.store.state.instances[0].deletedAt);assert.deepEqual(c.store.state.jobs,jobs);
  assert.throws(()=>c.service.updateInstance(target.id,{enabled:true}),/encontrada/);
  await assert.rejects(c.service.qr(target.name),/encontrada/);
});

test('deletion refuses queued work and test messages in flight without deleting the provider instance',async t=>{
  const c=await fixture(t,{leads:1});let deletions=0;c.evolution.deleteInstance=async()=>{deletions++;};c.evolution.logout=async()=>({});
  c.service.activateCampaign(c.campaign.id,[c.store.state.leads[0].id]);
  await assert.rejects(c.service.deleteInstance(c.store.state.instances[0].id),/pendentes/);
  assert.equal(deletions,0);
  c.store.state.jobs=[];c.store.state.testMessages=[{instanceId:c.store.state.instances[0].id,status:'sending'}];
  await assert.rejects(c.service.deleteInstance(c.store.state.instances[0].id),/andamento/);
  assert.equal(deletions,0);assert.equal(c.store.state.instances[0].deletedAt,undefined);
});

test('a provider deletion failure leaves the line visible, paused and retryable',async t=>{
  const c=await fixture(t);c.evolution.connectionState=async()=>({instance:{state:'close'}});c.evolution.logout=async()=>({});
  c.evolution.deleteInstance=async()=>{throw Error('provider details');};
  await assert.rejects(c.service.deleteInstance(c.store.state.instances[0].id),/permanece pausada/);
  assert.equal(c.service.status().instances.length,1);assert.equal(c.store.state.instances[0].enabled,false);
  assert.equal(c.store.state.instances[0].deletingAt,undefined);
  c.evolution.deleteInstance=async()=>({});await c.service.deleteInstance(c.store.state.instances[0].id);
  assert.equal(c.service.status().instances.length,0);
});

test('connection events update the stored connection and phone and cached reads avoid duplicate provider checks',async t=>{
  const c=await fixture(t);let calls=0;c.evolution.connectionState=async()=>{calls++;return {instance:{state:'open'}};};
  await c.service.refreshInstances({maxAgeMs:10000});await c.service.refreshInstances({maxAgeMs:10000});
  assert.equal(calls,1);
  c.service.recordWebhook('unique-connection-close', {event:'connection.update',instance:'line0',data:{state:'close'}});
  assert.equal(c.store.state.instances[0].state,'close');
  await c.service.refreshInstances({maxAgeMs:10000});assert.equal(calls,2);
  c.service.recordWebhook('unique-connection-open', {event:'CONNECTION_UPDATE',instance:'line0',data:{state:'open',ownerJid:'5531999991234@s.whatsapp.net'}});
  assert.equal(c.store.state.instances[0].phoneNumber,'5531999991234');
});

test('refresh checks at most four lines concurrently, shares inflight refresh and preserves order/configuration', async t => {
  const c = await fixture(t, { lines: 24 });
  let active = 0; let maxActive = 0; let healthCalls = 0; let providerCalls = 0;
  c.evolution.fetchInstances = async () => { providerCalls++; return c.store.state.instances.map(line => ({ name: line.name, ownerJid: '5511999991234@s.whatsapp.net' })); };
  c.evolution.connectionState = async name => {
    healthCalls++; active++; maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, name === 'line0' ? 12 : 2));
    active--;
    if (name === 'line8') throw new Error('offline');
    return { instance: { state: 'open' } };
  };
  const first = c.service.refreshInstances();
  const second = c.service.refreshInstances();
  c.service.updateInstance(c.store.state.instances[3].id, { label: 'Edited during refresh', dailyLimit: 75 });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(maxActive, 4);
  assert.equal(healthCalls, 24);
  assert.equal(providerCalls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a.map(line => line.name), Array.from({ length: 24 }, (_, index) => `line${index}`));
  assert.equal(a[8].state, 'unavailable');
  assert.equal(c.store.state.instances[3].label, 'Edited during refresh');
  assert.equal(c.store.state.instances[3].dailyLimit, 75);
  assert.equal(c.store.state.instances[3].phoneNumber, '5511999991234');
});

test('concurrent creation of the same instance makes one provider call and releases failed operation', async t => {
  const c = await fixture(t, { lines: 0 });
  let providerCalls = 0; let finish;
  c.evolution.createInstance = () => { providerCalls++; return new Promise(resolve => { finish = resolve; }); };
  const first = c.service.addInstance('same-line');
  const second = c.service.addInstance('same-line');
  finish({ created: true });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(providerCalls, 1);
  assert.equal(a.instance.id, b.instance.id);
  assert.equal(c.store.state.instances.length, 1);
  c.evolution.createInstance = async () => { throw new Error('provider down'); };
  await assert.rejects(c.service.addInstance('retry-line'), /provider down/);
  c.evolution.createInstance = async () => ({});
  await c.service.addInstance('retry-line');
  assert.equal(c.store.state.instances.length, 2);
});

test('explicit logout pauses the same line, verifies close and preserves queued and historical jobs', async t => {
  const c = await fixture(t, { leads: 2 });
  c.service.activateCampaign(c.campaign.id, c.store.state.leads.map(lead => lead.id));
  await c.service.tick();
  const identity = c.store.state.instances[0].id;
  const jobs = c.store.state.jobs.map(job => job.id);
  let state = 'open'; let logoutCalls = 0;
  c.evolution.connectionState = async () => ({ instance: { state } });
  c.evolution.logout = async () => { logoutCalls++; state = 'close'; return { status: 'SUCCESS' }; };
  await assert.rejects(c.service.qr('line0'), /conectada/);
  const result = await c.service.disconnectInstance(identity);
  assert.equal(result.disconnected, true);
  assert.equal(logoutCalls, 1);
  assert.equal(result.instance.id, identity);
  assert.equal(result.instance.enabled, false);
  assert.equal(result.instance.operationalMode, 'paused');
  assert.equal(result.instance.phoneNumber, '');
  assert.deepEqual(c.store.state.jobs.map(job => job.id), jobs);
  assert.equal(c.store.state.jobs[0].senderPhone, '5511999998888');
  const qr = await c.service.qr('line0');
  assert.equal(qr.status, 'qr');
  assert.match(qr.base64, /^data:image\/png;base64,/);
  c.advance();
  assert.equal(await c.service.tick(), false);
  assert.equal(c.calls.length, 1);
});

test('logout fails safely while campaign or attendance messages are in flight', async t => {
  const c = await fixture(t, { leads: 1 });
  c.service.activateCampaign(c.campaign.id, [c.store.state.leads[0].id]);
  let finish; let logoutCalls = 0;
  c.evolution.sendText = () => new Promise(resolve => { finish = resolve; });
  c.evolution.logout = async () => { logoutCalls++; };
  const sending = c.service.tick();
  await assert.rejects(c.service.disconnectInstance(c.store.state.instances[0].id), /envio em andamento/);
  finish({ key: { id: 'sent' } }); await sending;
  c.store.state.attendance = { conversations: [{ instance: 'line0', messages: [{ status: 'sending' }] }] };
  await assert.rejects(c.service.disconnectInstance(c.store.state.instances[0].id), /envio em andamento/);
  assert.equal(logoutCalls, 0);
});

test('provider logout errors only count as success after independent close confirmation', async t => {
  const c = await fixture(t);
  let state = 'open';
  c.evolution.connectionState = async () => ({ instance: { state } });
  c.evolution.logout = async () => { state = 'close'; throw Object.assign(new Error('provider failure after close'), { status: 500 }); };
  assert.equal((await c.service.disconnectInstance(c.store.state.instances[0].id)).disconnected, true);
  state = 'open';
  c.evolution.logout = async () => { throw new Error('provider unavailable'); };
  await assert.rejects(c.service.disconnectInstance(c.store.state.instances[0].id), /permanece pausada/);
  assert.equal(c.store.state.instances[0].enabled, false);
  assert.equal(c.store.state.instances[0].state, 'unavailable');
});
