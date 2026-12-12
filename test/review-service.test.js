import test from 'node:test';
import assert from 'node:assert/strict';
import { auditLog } from '../src/repositories/audit-log.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReviewService } from '../src/services/review-service.js';
import { BotService, publicLead } from '../src/services/bot-service.js';
import { JsonStore } from '../src/infra/json-store.js';

function fixture() {
  const state = { revision: 1, leads: [
    { id: 'a', name: 'Ana', phones: ['5511999990001'], sourceFile: 'Diário.pdf', sourceBatchId: 'batch-a', infractionCode: '50100', contactPermission: 'pending_review' },
    { id: 'b', name: 'Bia', phones: ['5511999990002'], sourceFile: 'Diário.pdf', sourceBatchId: 'batch-b', infractionCode: '501-00', contactPermission: 'pending_review' },
    { id: 'c', name: 'Carla', phones: ['5511999990003'], sourceFile: 'Diário.pdf', sourceBatchId: 'batch-a', infractionCode: '50020', contactPermission: 'pending_review' },
    { id: 'd', name: 'Dora', phones: ['5511999990004'], sourceFile: '', sourceBatchId: '', infractionCode: '', contactPermission: 'pending_review' }
  ] };
  const service = new ReviewService({ store: { state } });
  return { state, service };
}

test('revisão de 10001 registros formata apenas a página de cinquenta e mantém telefones mascarados', () => {
  const leads = Array.from({ length: 10001 }, (_, i) => ({ id: `lead-${i}`, name: `Contato ${i}`, phones: ['5511999990001'], infractionCode: '50100', sourceFile: 'Diário.pdf', sourceBatchId: 'batch' }));
  let formatted = 0;
  const service = new ReviewService({ store: { state: { revision: 1, leads } }, formatter: lead => { formatted++; return publicLead(lead); } });
  const result = service.page();
  assert.equal(result.items.length, 50); assert.equal(formatted, 50);
  assert.deepEqual(result.pagination, { page: 1, pageSize: 50, total: 10001, totalPages: 201 });
  assert.equal(result.facets.sources[0].count, 10001);
  assert.equal(result.facets.codes[0].count, 10001);
  assert.equal(JSON.stringify(result).includes('5511999990001'), false);
  const last = service.page({ page: 201 });
  assert.equal(last.items.length, 1); assert.equal(last.items[0].id, 'lead-10000');
  assert.equal(formatted, 51);
});

test('arquivo de mesmo nome em lotes diferentes não mistura contatos; código combina com origem', () => {
  const { service } = fixture();
  const aKey = JSON.stringify(['batch-a', 'Diário.pdf']);
  const a = service.page({ sourceKey: aKey });
  assert.deepEqual(a.items.map(lead => lead.id), ['a', 'c']);
  const combined = service.page({ sourceKey: aKey, infractionCode: '501-00' });
  assert.deepEqual(combined.items.map(lead => lead.id), ['a']);
  assert.equal(combined.pagination.total, 1);
  assert.equal(combined.facets.sources.length, 3, 'facetas abrangem a base inteira');
  assert.equal(combined.facets.codes.find(item => item.code === '501-00').count, 2);
  assert.deepEqual(service.page({ sourceKey: JSON.stringify(['', '']) }).items.map(lead => lead.id), ['d']);
});

test('seleção usa todas as páginas do filtro, não formata nem expõe telefones, e nunca aprova', () => {
  const { state } = fixture(); const original = structuredClone(state);
  const service = new ReviewService({ store: { state }, formatter: () => { throw new Error('Seleção não deve formatar dados'); } });
  const selected = service.selection({ sourceKey: JSON.stringify(['batch-a', 'Diário.pdf']), pageSize: 1 });
  assert.deepEqual(selected, { ids: ['a', 'c'], total: 2 });
  assert.equal(JSON.stringify(selected).includes('5511'), false);
  assert.deepEqual(service.selection({ sourceKey: JSON.stringify(['batch-a', 'Diário.pdf']), infractionCode: '50100' }), { ids: ['a'], total: 1 });
  assert.deepEqual(state, original);
});

test('revisão invalida cache após importação ou rollback e preserva ordem da origem', () => {
  const { state, service } = fixture();
  const sourceKey = JSON.stringify(['batch-a', 'Diário.pdf']);
  assert.deepEqual(service.selection({ sourceKey }).ids, ['a', 'c']);
  state.leads[0].sourceBatchId = 'batch-b'; state.revision++;
  assert.deepEqual(service.selection({ sourceKey }).ids, ['c'], 'IDs movidos de arquivo saem da seleção');
  const replaced = structuredClone(state); replaced.leads.reverse();
  service.store.state = replaced;
  assert.deepEqual(service.page().items.map(lead => lead.id), ['d', 'c', 'b', 'a']);
});

test('filtros malformados são rejeitados e coleções ausentes são tratadas sem expor dados', () => {
  const { service } = fixture();
  for (const query of [{ sourceKey: '{}' }, { sourceKey: 'not-json' }, { sourceKey: '[1,2]' }, { sourceKey: '["x"]' }, { sourceKey: JSON.stringify(['x'.repeat(201), 'file']) }, { sourceKey: JSON.stringify(['batch', 'x'.repeat(501)]) }, { page: 0 }, { page: 1.5 }, { page: Number.MAX_SAFE_INTEGER, pageSize: 200 }, { pageSize: 201 }, { infractionCode: [] }, { infractionCode: 'a\nb' }]) assert.throws(() => service.page(query), error => error.status === 400);
  const empty = new ReviewService({ store: {} });
  assert.deepEqual(empty.page().items, []); assert.deepEqual(empty.selection(), { ids: [], total: 0 });
  const malformed = new ReviewService({ store: { state: { leads: [null, {}, { id: 'valid' }] } } });
  assert.deepEqual(malformed.page().items[0].phones, []);
  assert.deepEqual(malformed.selection().ids, ['valid']);
});

test('reimportação idêntica mantém a seleção mesmo com nova auditoria, horários técnicos e recarga', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-import-revision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir); store.load();
  const bot = new BotService({ store, evolution: { configured: () => false } });
  const review = new ReviewService({ store });
  const lead = { schemaVersion: 1, dataMode: 'live', sourceId: 'source', sourceBatchId: 'batch', sourceFile: 'Diário.pdf', name: 'Contato', phones: ['11999990001'], infractionCode: '50100' };
  const sameTimestamp = '2026-11-04T12:00:00.000Z';
  bot.importLeads([lead]);
  store.update(state => { auditLog.latestAction(state, 'leads.imported').at = sameTimestamp; });
  const firstId = auditLog.latestAction(store.state, 'leads.imported').id;
  const first = review.page().importRevision;
  assert.equal(typeof first, 'string'); assert.equal(first.startsWith('review:'), true);
  bot.importLeads([lead]);
  store.update(state => { auditLog.latestAction(state, 'leads.imported').at = sameTimestamp; });
  const secondId = auditLog.latestAction(store.state, 'leads.imported').id;
  assert.notEqual(secondId, firstId, 'auditoria atribui ID próprio a cada importação');
  const second = review.page().importRevision;
  assert.equal(second, first, 'importação sem mudança nos dados não invalida a seleção');
  bot.importLeads([{ ...lead, sourceUpdatedAt: '2026-11-04T12:05:00.000Z' }]);
  bot.setLeadPermission([store.state.leads[0].id], 'approved', 'Conferido');
  store.update(state => {
    auditLog.append(state, { id: 'delivery-event', action: 'message.sent', at: sameTimestamp });
    state.leads[0].updatedAt = '2026-11-04T12:06:00.000Z';
  });
  assert.equal(review.page().importRevision, first, 'carimbos técnicos, aprovação e entrega não alteram os dados conferidos');
  const reloaded = new JsonStore(dir); reloaded.load();
  assert.equal(new ReviewService({ store: reloaded }).page().importRevision, first);
  bot.importLeads([{ ...lead, name: 'Nome corrigido' }]);
  store.update(state => { auditLog.latestAction(state, 'leads.imported').at = sameTimestamp; });
  assert.notEqual(review.page().importRevision, first, 'mudança real permanece detectável mesmo no mesmo timestamp');
});

test('mudanças nos destinatários e dados do modelo invalidam a seleção mesmo sem novo evento de importação', () => {
  const { state, service } = fixture();
  const original = { ...state.leads[0], sourceId: 'source-a', sourceKey: 'lexradar:source-a', dataMode: 'live', type: 'infraction', phones: ['5511999990001', '5511999990002'], classification: 'Origem', infractionDescription: 'Descrição original', processNumber: 'PROCESSO-1', plate: 'ABC1D23', noticeNumber: 'AIT-1', fineAmount: '100,00', infractionDate: '01/11/2026', infractionTime: '14:00', publicationDate: '02/11/2026', processType: 'Administrativo', deadline: '20/11/2026' };
  state.leads[0] = structuredClone(original);
  const baseline = service.page().importRevision;
  const changes = {
    name: 'Nome corrigido', type: 'process', sourceBatchId: 'outro-lote', sourceFile: 'Outro.pdf',
    infractionCode: '50020', classification: 'Outro critério', infractionDescription: 'Descrição corrigida',
    processNumber: 'PROCESSO-2', plate: 'XYZ9A99', noticeNumber: 'AIT-2', fineAmount: '200,00',
    infractionDate: '03/11/2026', infractionTime: '15:00', publicationDate: '04/11/2026',
    processType: 'Judicial', deadline: '21/11/2026',
    phones: ['5511988880001', '5511999990002']
  };
  assert.equal(publicLead(original).phones[0], publicLead({ ...original, phones: changes.phones }).phones[0], 'os telefones diferentes deste caso têm a mesma máscara pública');
  for (const [field, value] of Object.entries(changes)) {
    state.leads[0] = { ...structuredClone(original), [field]: value }; state.revision++;
    assert.notEqual(service.page().importRevision, baseline, `alteração de ${field} exige nova conferência`);
  }
  state.leads[0] = { ...structuredClone(original), phones: [...original.phones].reverse() }; state.revision++;
  assert.notEqual(service.page().importRevision, baseline, 'a ordem importa porque o primeiro telefone recebe o envio');
  state.leads[0] = { ...structuredClone(original), infractionCode: '501-00' }; state.revision++;
  assert.equal(service.page().importRevision, baseline, 'a representação equivalente do mesmo código não exige nova seleção');
});

test('adicionar ou remover contato exige nova revisão; reordenar os mesmos registros não muda o conteúdo', () => {
  const { state, service } = fixture();
  const baseline = service.page().importRevision;
  const originalIds = service.selection().ids;
  state.leads.reverse(); state.revision++;
  assert.deepEqual(service.selection().ids, [...originalIds].reverse(), 'a paginação preserva a ordem armazenada');
  assert.equal(service.page().importRevision, baseline, 'ordem da base não troca os destinatários');
  state.leads.push({ ...structuredClone(state.leads[0]), id: 'added-contact' }); state.revision++;
  assert.notEqual(service.page().importRevision, baseline, 'novo contato não pode reutilizar a confirmação anterior');
  state.leads.pop(); state.leads.pop(); state.revision++;
  assert.notEqual(service.page().importRevision, baseline, 'remoção de contato também invalida a seleção');
});

test('beta.5 pode omitir opcionais já preservados; limpar explicitamente uma variável exige nova conferência', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-beta5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JsonStore(dir); store.load();
  const bot = new BotService({ store, evolution: { configured: () => false } });
  const review = new ReviewService({ store });
  const lead = { schemaVersion: 1, dataMode: 'live', sourceId: 'beta5-compatible', sourceBatchId: 'batch', sourceFile: 'Diário.pdf', name: 'Contato', phones: ['11999990001'], infractionCode: '50100', plate: 'ABC1D23', noticeNumber: 'AIT-123', fineAmount: '100,00', infractionDate: '01/11/2026', infractionTime: '12:00', publicationDate: '02/11/2026', processType: 'Administrativo', deadline: '20/11/2026' };
  bot.importLeads([lead]);
  const before = review.page().importRevision;
  const olderBridge = { ...lead };
  for (const field of ['plate', 'noticeNumber', 'fineAmount', 'infractionDate', 'infractionTime', 'publicationDate', 'processType', 'deadline']) delete olderBridge[field];
  bot.importLeads([olderBridge]);
  assert.equal(store.state.leads[0].noticeNumber, 'AIT-123');
  assert.equal(review.page().importRevision, before, 'omissão do protocolo antigo conserva o conteúdo efetivo');
  bot.importLeads([{ ...olderBridge, noticeNumber: '' }]);
  assert.equal(store.state.leads[0].noticeNumber, '');
  assert.notEqual(review.page().importRevision, before, 'esvaziar um dado usado no modelo não passa como reimportação idêntica');
});

test('marca legada sem ID de auditoria ou revision detecta mudança de arquivo/código entre páginas', () => {
  const { state } = fixture(); delete state.revision;
  state.audit = [{ action: 'leads.imported', at: '2026-11-04T12:00:00Z' }];
  const service = new ReviewService({ store: { state } });
  const sourceKey = JSON.stringify(['batch-a', 'Diário.pdf']);
  const first = service.page({ sourceKey, pageSize: 1 }).importRevision;
  assert.deepEqual(service.selection({ sourceKey }).ids, ['a', 'c']);
  state.leads[0].sourceBatchId = 'batch-b';
  const second = service.page({ sourceKey, page: 2, pageSize: 1 }).importRevision;
  assert.notEqual(second, first);
  assert.deepEqual(service.selection({ sourceKey }).ids, ['c'], 'interseção da seleção elimina IDs movidos para outro lote');
  state.leads[2].infractionCode = '501-00';
  const third = service.page({ sourceKey, infractionCode: '50100' }).importRevision;
  assert.notEqual(third, second);
  assert.deepEqual(service.selection({ sourceKey, infractionCode: '50100' }), { ids: ['c'], total: 1 });
  state.revision = 99; auditLog.append(state, { action: 'message.delivered', at: '2026-11-04T12:00:00Z' });
  assert.equal(service.page().importRevision, third);
});

test('marca sem auditoria é estável para paginação/permissões e não contém dados pessoais', () => {
  const { state, service } = fixture();
  const first = service.page({ page: 1, pageSize: 1 }).importRevision;
  assert.equal(service.page({ page: 2, pageSize: 1 }).importRevision, first);
  state.leads[0].contactPermission = 'approved'; state.revision++;
  assert.equal(service.page().importRevision, first);
  assert.equal(first.includes(state.leads[0].name), false);
  assert.equal(first.includes(state.leads[0].phones[0]), false);
  const replacement = structuredClone(state); replacement.leads[1].sourceFile = 'Outra origem.pdf';
  service.store.state = replacement;
  assert.notEqual(service.page().importRevision, first);
});
