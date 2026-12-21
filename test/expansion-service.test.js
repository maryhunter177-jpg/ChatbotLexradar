import test from 'node:test';
import assert from 'node:assert/strict';
import { ExpansionService } from '../src/services/expansion-service.js';

function fixture() {
  const state = {
    instances: [{ id: 'line-1', name: 'chip1' }, { id: 'line-2', name: 'chip2' }],
    leads: [
      { id: 'ana', name: 'Ana', phones: ['5511999990001'], plate: 'ABC1D23', type: 'infraction', classification: 'Quente', sourceFile: 'MG.pdf', sourceBatchId: 'mg' },
      { id: 'bia', name: 'Bia Silva', phones: ['5511999990002'], type: 'process', processNumber: '123456', temperature: 'morno', sourceFile: 'SP.pdf', sourceBatchId: 'sp' },
      { id: 'carla', name: 'Carla', phones: ['5511999990003'], type: 'infraction', plate: 'XYZ9A12', temperature: 'hot', sourceFile: 'MG.pdf', sourceBatchId: 'mg' }
    ],
    campaigns: [
      { id: 'r1', name: 'Primeira', status: 'active', createdAt: '2026-11-01T11:00:00Z', modelId: 'model1', modelName: 'Teste', modelVersion: 2 },
      { id: 'r2', name: 'Segunda', status: 'active', createdAt: '2026-11-02T11:00:00Z', modelId: 'deleted-model', modelName: 'Modelo anterior', modelVersion: 1 },
      { id: 'r3', name: 'Preparando', status: 'active', createdAt: '2026-11-03T11:00:00Z' }
    ],
    jobs: [
      { id: 'j1', campaignId: 'r1', leadId: 'ana', phone: '5511999990001', instanceId: 'line-1', status: 'sent', createdAt: '2026-11-01T11:00:00Z', sentAt: '2026-11-01T12:00:00Z', message: 'Olá Ana, texto original', deliveryStatus: 'read' },
      { id: 'j2', campaignId: 'r1', leadId: 'bia', phone: '5511999990002', instanceId: 'line-2', status: 'sent', createdAt: '2026-11-01T11:00:00Z', sentAt: '2026-11-01T13:00:00Z', message: 'Olá Bia' },
      { id: 'j3', campaignId: 'r2', leadId: 'ana', phone: '5511999990001', instanceId: 'line-1', status: 'sent', createdAt: '2026-11-02T11:00:00Z', sentAt: '2026-11-02T12:00:00Z', message: 'Texto da segunda remessa' },
      { id: 'j4', campaignId: 'r3', leadId: 'carla', phone: '5511999990003', status: 'queued', createdAt: '2026-11-03T12:00:00Z', message: 'Olá Carla' },
      { id: 'j5', campaignId: 'r3', leadId: 'ana', phone: '5511999990001', status: 'failed', createdAt: '2026-11-03T12:00:00Z', message: 'Não enviado' }
    ],
    attendance: { conversations: [{ id: 'c1', instance: 'chip1', phone: '5511999990001', name: 'Ana', updatedAt: '2026-11-04T10:00:00Z', messages: [
      { id: 'prior', externalId: 'prior', direction: 'inbound', originalAt: '2026-10-31T10:00:00Z', at: '2026-11-04T10:00:00Z', text: 'Mensagem anterior a qualquer remessa' },
      { id: 'reply', externalId: 'reply', direction: 'inbound', originalAt: '2026-11-02T13:00:00Z', at: '2026-11-04T10:00:00Z', text: 'Sim' },
      { id: 'reply-duplicate', externalId: 'reply', direction: 'inbound', originalAt: '2026-11-02T13:00:00Z', at: '2026-11-04T10:00:00Z', text: 'Sim' }
    ] }] }
  };
  const service = new ExpansionService({ store: { state }, clock: () => new Date('2026-11-04T18:00:00Z') });
  return { state, service };
}

test('dashboard reconcilia contatos únicos, mensagens e temperaturas sem inventar classificação', () => {
  const { state, service } = fixture();
  const original = structuredClone(state);
  const result = service.dashboard({ period: 7 });
  assert.deepEqual(result.totals, { contactsApproached: 2, responded: 1, withoutResponse: 1, responseRate: 50, hotLeads: 0, messagesSent: 3, unclassified: 1 });
  assert.deepEqual(result.temperatures, { cold: 0, warm: 1, hot: 0, unclassified: 1 });
  assert.equal(result.series.reduce((sum, row) => sum + row.contactsApproached, 0), result.totals.contactsApproached);
  assert.equal(result.series.reduce((sum, row) => sum + row.responded, 0), result.totals.responded);
  assert.equal(result.seriesBasis, 'first_send_per_contact');
  assert.deepEqual(state, original, 'consultas não alteram estado nem atribuem temperatura');
});

test('resposta pertence só à última remessa confirmada antes do evento, sem multiplicar webhook repetido', () => {
  const { service } = fixture();
  const rows = service.leads({ periodDays: 'all' }).items;
  assert.equal(rows.find(row => row.jobId === 'j1').responded, false);
  assert.equal(rows.find(row => row.jobId === 'j3').responded, true);
  assert.equal(rows.find(row => row.jobId === 'j3').repliedAt, '2026-11-02T13:00:00.000Z');
  assert.equal(rows.find(row => row.jobId === 'j5').responded, false, 'falha posterior não recebe atribuição');
  const filtered = service.leads({ from: '2026-11-01', to: '2026-11-01' });
  assert.equal(filtered.items.find(row => row.jobId === 'j1').responded, false, 'filtro não reatribui resposta da remessa posterior');
  assert.equal(service.remittance('r1').responded, 0);
  assert.equal(service.remittance('r2').responded, 1);
});

test('evento atrasado usa horário original e exige telefone e linha de origem', () => {
  const { state, service } = fixture();
  state.attendance.conversations[0].messages = [{ direction: 'inbound', originalAt: '2026-11-01T14:00:00Z', at: '2026-11-04T10:00:00Z' }];
  assert.equal(service.remittance('r1').responded, 1);
  assert.equal(service.remittance('r2').responded, 0);
  state.attendance.conversations[0].instance = 'chip2';
  assert.equal(service.dashboard().totals.responded, 0);
  state.attendance.conversations[0].instance = 'chip1';
  state.attendance.conversations[0].phone = '5511999990099';
  assert.equal(service.dashboard().totals.responded, 0);
});

test('remessas agregam antes da paginação e preservam texto, modelo, progresso e contexto', () => {
  const { state, service } = fixture();
  const first = service.remittances({ limit: 1 });
  assert.equal(first.items.length, 1);
  assert.deepEqual(first.totals, { remittances: 3, contacts: 5, responded: 1, withoutResponse: 2, failed: 1, pending: 1 });
  assert.equal(first.pagination.total, 3);
  const r1 = service.remittance('r1');
  assert.equal(r1.status, 'completed', 'fila esgotada conclui visualização mesmo se campaign.status ainda active');
  assert.deepEqual(r1.model, { id: 'model1', name: 'Teste', version: 2 });
  assert.equal(r1.items.find(row => row.jobId === 'j1').message, 'Olá Ana, texto original');
  const r3 = service.remittance('r3');
  assert.equal(r3.status, 'sending');
  assert.equal(r3.progress.sent, 0); assert.equal(r3.progress.pending, 1); assert.equal(r3.progress.failed, 1);
  assert.equal(r3.progress.percent, 50);
  assert.equal(r3.withoutResponse, 0, 'não enviado não deve ser contado como sem resposta');
  state.jobs.find(job => job.id === 'j4').status = 'unknown';
  assert.equal(service.remittance('r3').status, 'attention');
  assert.equal(service.remittance('r3').progress.unknown, 1);
  assert.equal(service.context('c1').remittanceId, 'r2');
  assert.equal(service.context('c1').responded, true);
});

test('failure and pending summary totals cover all filtered remittances before pagination', () => {
  const { state, service } = fixture();
  const first = service.remittances({ pageSize: 1 });
  const second = service.remittances({ pageSize: 1, page: 2 });
  assert.equal(first.totals.failed, 1);
  assert.equal(first.totals.pending, 1);
  assert.deepEqual(first.totals, second.totals);
  const completed = service.remittances({ status: 'completed' });
  assert.equal(completed.totals.failed, 0);
  assert.equal(completed.totals.pending, 0);
  state.jobs.find(job => job.id === 'j4').status = 'sending';
  assert.equal(service.remittances().totals.pending, 1, 'in-flight messages remain pending until confirmed');
  state.jobs.find(job => job.id === 'j4').status = 'failed';
  assert.equal(service.remittances().totals.failed, 2);
  assert.equal(service.remittances().totals.pending, 0);
});

test('leads usam identidade por ocorrência, placa/nome e filtros coerentes com totais', () => {
  const { service } = fixture();
  const all = service.leads({ pageSize: 2 });
  assert.equal(all.items.length, 2); assert.equal(all.pagination.total, 5);
  const next = service.leads({ offset: 2, limit: 2 });
  assert.equal(next.items.length, 2);
  assert.equal(all.items.some(row => next.items.some(other => other.id === row.id)), false);
  const plate = service.leads({ search: 'ABC1D23', status: 'responded' });
  assert.equal(plate.items.length, 1); assert.equal(plate.items[0].displayName, 'ABC1D23');
  const process = service.leads({ type: 'process', temperature: 'warm', source: 'SP.pdf' });
  assert.equal(process.items[0].displayName, 'Bia Silva');
  assert.equal(process.items[0].lastReturn, 'Sem resposta');
  assert.equal(service.dashboard({ type: 'process', temperature: 'warm', source: 'SP.pdf' }).totals.contactsApproached, 1);
  const remittances = service.remittances({ type: 'process', temperature: 'warm', source: 'SP.pdf' });
  assert.equal(remittances.totals.contacts, 2, 'filtro seleciona a remessa e preserva todos os seus destinatários');
  assert.equal(remittances.items[0].matchingRecipients, 1);
});

test('datas respeitam dia de Brasília e período vazio não divide por zero', () => {
  const { state, service } = fixture();
  state.jobs[0].sentAt = '2026-11-02T02:59:59Z';
  assert.equal(service.leads({ from: '2026-11-01', to: '2026-11-01' }).items.some(row => row.jobId === 'j1'), true);
  state.jobs[0].sentAt = '2026-11-02T03:00:00Z';
  assert.equal(service.leads({ from: '2026-11-01', to: '2026-11-01' }).items.some(row => row.jobId === 'j1'), false);
  const empty = service.dashboard({ from: '2026-10-01', to: '2026-10-02' });
  assert.equal(empty.totals.responseRate, 0); assert.equal(empty.totals.contactsApproached, 0); assert.deepEqual(empty.series, []);
  for (const query of [{ from: '2026-02-31' }, { periodDays: 0 }, { page: -1 }, { pageSize: 201 }, { temperature: 'talvez' }, { from: '2026-11-04', to: '2026-11-01' }]) assert.throws(() => service.dashboard(query));
});

test('snapshot do job preserva origem e identificação histórica mesmo após alteração do cadastro', () => {
  const { state, service } = fixture();
  state.jobs[0].leadSnapshot = { name: 'Ana original', plate: 'OLD1A23', sourceFile: 'Antigo.pdf', sourceBatchId: 'antigo', type: 'infraction', temperature: 'cold' };
  state.leads[0].name = 'Nome alterado'; state.leads[0].plate = 'NEW9A12';
  const row = service.remittance('r1').items.find(item => item.jobId === 'j1');
  assert.equal(row.displayName, 'OLD1A23'); assert.equal(row.sourceFile, 'Antigo.pdf'); assert.equal(row.temperature, 'cold');
});

test('remessa iniciada antes do período mantém 100 destinatários e dez pendências no progresso', () => {
  const { state, service } = fixture();
  state.campaigns = [{ ...state.campaigns[0], createdAt: '2026-10-20T12:00:00Z' }];
  const original = state.jobs[0];
  state.jobs = Array.from({ length: 100 }, (_, i) => ({ ...original, id: `volume-${i}`, phone: `55119999${String(10000 + i)}`, createdAt: '2026-10-20T12:00:00Z', status: i < 90 ? 'sent' : 'queued', sentAt: i < 90 ? '2026-11-04T12:00:00Z' : '' }));
  state.attendance.conversations = [];
  const list = service.remittances({ periodDays: 7 });
  assert.equal(list.items.length, 1); assert.equal(list.totals.contacts, 100);
  const remittance = list.items[0];
  assert.equal(remittance.recipients, 100); assert.equal(remittance.matchingRecipients, 90);
  assert.equal(remittance.progress.sent, 90); assert.equal(remittance.progress.pending, 10);
  assert.equal(remittance.progress.percent, 90); assert.equal(remittance.status, 'sending');
  assert.equal(list.filterBasis, 'remittances_with_activity_in_period');
  const detail = service.remittance('r1', { periodDays: 7 });
  assert.equal(detail.pagination.total, 90, 'lista de destinatários mantém o recorte solicitado');
  assert.equal(detail.progress.total, 100, 'progresso continua sendo da remessa inteira');
  assert.equal(detail.progress.pending, 10); assert.equal(detail.status, 'sending');
});

test('filtro de origem ou tipo seleciona remessas sem esconder outros destinatários e pendências', () => {
  const { service } = fixture();
  const list = service.remittances({ source: 'SP.pdf', type: 'process' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].recipients, 2);
  assert.equal(list.items[0].matchingRecipients, 1);
  assert.deepEqual(list.items[0].sourceFiles, ['MG.pdf', 'SP.pdf']);
  assert.equal(list.items[0].progress.total, service.remittance('r1').progress.total);
});

test('temperatura do dashboard é consolidada antes do filtro e não ressuscita classificação antiga', () => {
  const { state, service } = fixture();
  state.jobs = [
    { ...state.jobs[0], sentAt: '2026-11-02T12:00:00Z', temperature: 'cold' },
    { ...state.jobs[2], sentAt: '2026-11-03T12:00:00Z', temperature: 'hot' }
  ];
  assert.deepEqual(service.dashboard().temperatures, { cold: 0, warm: 0, hot: 1, unclassified: 0 });
  const cold = service.dashboard({ temperature: 'cold' });
  assert.equal(cold.totals.contactsApproached, 0); assert.equal(cold.totals.messagesSent, 0);
  const hot = service.dashboard({ temperature: 'hot' });
  assert.equal(hot.totals.contactsApproached, 1);
  assert.equal(hot.totals.messagesSent, 2, 'inclui todos os envios no período ao contato do segmento atual');
  assert.equal(hot.filterBasis.temperature, 'latest_confirmed_dispatch_in_period');
  const historical = service.dashboard({ from: '2026-11-02', to: '2026-11-02', temperature: 'cold' });
  assert.equal(historical.totals.contactsApproached, 1, 'recorte histórico usa a última classificação daquele período');
  assert.equal(historical.totals.messagesSent, 1);
});
