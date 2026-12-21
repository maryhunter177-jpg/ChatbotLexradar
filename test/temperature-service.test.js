import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/infra/json-store.js';
import { BotService } from '../src/services/bot-service.js';
import { TemperatureService } from '../src/services/temperature-service.js';
import { ExpansionService } from '../src/services/expansion-service.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temperature-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir); store.load();
  const temperatureService = new TemperatureService({ store, clock: () => new Date('2026-11-04T12:00:00Z') });
  const bot = new BotService({ store, evolution: {}, temperatureService, dispatchEnabled: false });
  store.update(state => { state.instances.push({ id: 'line', name: 'line', state: 'open', enabled: true }); });
  bot.importLeads([{ schemaVersion: 1, dataMode: 'live', sourceId: 'a', name: 'Ana', phones: ['31999999999'], type: 'infraction', classification: 'Suspensão', sourceFile: 'MG.pdf' }]);
  bot.setLeadPermission(store.state.leads.map(lead => lead.id), 'approved', 'Synthetic fixture');
  const campaign = () => bot.createCampaign({ template: 'Olá {{nome}}', instanceIds: ['line'] });
  return { store, bot, temperatureService, campaign };
}
const rule = (temperature, value = 'suspensao') => ({ name: 'Regra configurada pela equipe', temperature, conditions: [{ field: 'classification', operator: 'equals', value }] });

test('temperature never invents rules or derives interest from the model name', t => {
  const c = fixture(t);
  assert.deepEqual(c.temperatureService.settings().rules, []);
  assert.equal(c.temperatureService.settings().enabled, false);
  assert.equal(c.temperatureService.evaluate({ classification: 'Quente' }), null);
  c.bot.activateCampaign(c.campaign().id, c.store.state.leads.map(lead => lead.id));
  assert.equal(c.store.state.jobs[0].temperature, undefined);
  assert.equal(c.store.state.leads[0].temperature, undefined);
  assert.equal(c.store.state.temperatureHistory, undefined);
});

test('configured rules classify new remittances automatically and retain version, criteria and history', t => {
  const c = fixture(t);
  const settings = c.temperatureService.configure({ enabled: true, expectedVersion: 1, rules: [rule('hot')] }, 'owner');
  assert.equal(settings.version, 2);
  const first = c.campaign(); c.bot.activateCampaign(first.id, c.store.state.leads.map(lead => lead.id));
  const initial = structuredClone(c.store.state.jobs[0]);
  assert.equal(initial.leadSnapshot.temperature, 'hot');
  assert.equal(initial.temperatureEvent.ruleVersion, 2);
  assert.equal(initial.temperatureEvent.ruleIds[0], settings.rules[0].id);
  assert.equal(c.store.state.temperatureHistory[0].previous, 'unclassified');
  assert.equal(c.store.state.leads[0].temperature, 'hot');
  c.temperatureService.configure({ enabled: true, expectedVersion: 2, rules: [rule('cold')] }, 'owner');
  const second = c.campaign(); c.bot.activateCampaign(second.id, c.store.state.leads.map(lead => lead.id));
  assert.equal(c.store.state.jobs[1].temperature, 'cold');
  assert.equal(c.store.state.temperatureHistory[1].previous, 'hot');
  assert.deepEqual(c.store.state.jobs[0], initial, 'new rules do not rewrite prepared remittances');
  assert.equal(c.store.state.jobs[1].temperatureEvent.ruleVersion, 3);
});

test('conflicting rules stop preparation atomically; unmatched data stays explicitly unclassified', t => {
  const c = fixture(t);
  c.temperatureService.configure({ enabled: true, rules: [rule('hot'), rule('cold')] });
  const campaign = c.campaign();
  assert.throws(() => c.bot.activateCampaign(campaign.id, c.store.state.leads.map(lead => lead.id)), error => error.status === 409);
  assert.equal(c.store.state.jobs.length, 0);
  assert.equal(c.store.state.leads[0].temperature, undefined);
  c.temperatureService.configure({ enabled: true, rules: [rule('hot', 'outra categoria')] });
  c.bot.activateCampaign(campaign.id, c.store.state.leads.map(lead => lead.id));
  assert.equal(c.store.state.jobs[0].temperature, 'unclassified');
  assert.equal(c.store.state.jobs[0].temperatureEvent.status, 'unmatched');
});

test('validation blocks missing criteria, stale updates, unsupported conditions and excessive rules', t => {
  const c = fixture(t);
  assert.throws(() => c.temperatureService.configure({ enabled: true, rules: [] }));
  assert.throws(() => c.temperatureService.configure({ enabled: true, rules: [{ ...rule('hot'), conditions: [{ field: '__proto__', operator: 'equals', value: 'a' }] }] }));
  assert.throws(() => c.temperatureService.configure({ enabled: true, rules: Array.from({ length: 51 }, () => rule('hot')) }));
  c.temperatureService.configure({ enabled: false, rules: [] });
  assert.throws(() => c.temperatureService.configure({ enabled: true, expectedVersion: 1, rules: [rule('hot')] }), error => error.status === 409);
  assert.equal(c.temperatureService.settings().enabled, false);
});

test('missing historical temperature is not backfilled from a later live classification', t => {
  const c = fixture(t);
  c.bot.activateCampaign(c.campaign().id, c.store.state.leads.map(lead => lead.id));
  c.store.update(state => { state.leads[0].temperature = 'hot'; });
  const expansion = new ExpansionService({ store: c.store });
  assert.equal(expansion.leads({ periodDays: 'all' }).items[0].temperature, 'unclassified');
});

test('formatted infraction codes use the same comparison as the codes shown in the panel', t => {
  const c = fixture(t);
  c.temperatureService.configure({ enabled: true, rules: [{ name: 'Código escolhido pela equipe', temperature: 'warm', conditions: [{ field: 'infractionCode', operator: 'equals', value: '501-00' }] }] });
  assert.equal(c.temperatureService.evaluate({ infractionCode: '50100' }).temperature, 'warm');
  assert.equal(c.temperatureService.evaluate({ infractionCode: '501-00' }).temperature, 'warm');
  assert.equal(c.temperatureService.evaluate({ infractionCode: '' }).temperature, 'unclassified');
  assert.throws(() => c.temperatureService.configure({ enabled: true, rules: [{ name: 'Inválida', temperature: 'hot', conditions: [{ field: 'infractionCode', operator: 'equals', value: 'abc' }] }] }));
});

test('explicit source Quente is frozen without requiring classification rules or guessing from a model',t=>{
  const c=fixture(t);c.store.update(s=>s.leads[0].classification='Quente');
  const campaign=c.campaign();c.bot.activateCampaign(campaign.id,c.store.state.leads.map(lead=>lead.id));
  const job=c.store.state.jobs[0];assert.equal(job.leadSnapshot.temperature,'hot');assert.equal(job.leadSnapshot.classification,'Quente');
  c.store.update(s=>{s.jobs[0].status='sent';s.jobs[0].sentAt='2026-11-04T12:00:00Z';s.leads[0].classification='Frio';});
  const expansion=new ExpansionService({store:c.store,clock:()=>new Date('2026-11-04T13:00:00Z')});
  assert.equal(expansion.dashboard().totals.hotLeads,1);assert.equal(expansion.remittance(campaign.id).items[0].temperature,'hot');
  assert.equal(c.store.state.temperatureHistory,undefined,'reading source classification does not invent a rule history');
});

test('legacy snapshots can display an explicit source classification while explicit historical unclassified wins',t=>{
  const c=fixture(t);c.bot.activateCampaign(c.campaign().id,c.store.state.leads.map(lead=>lead.id));
  const expansion=new ExpansionService({store:c.store});
  c.store.update(s=>{delete s.jobs[0].leadSnapshot.temperature;delete s.jobs[0].leadSnapshot.classification;s.leads[0].classification='Quente';});
  assert.equal(expansion.leads({periodDays:'all'}).items[0].temperature,'hot');
  c.store.update(s=>s.jobs[0].temperature='unclassified');
  assert.equal(expansion.leads({periodDays:'all'}).items[0].temperature,'unclassified');
});
