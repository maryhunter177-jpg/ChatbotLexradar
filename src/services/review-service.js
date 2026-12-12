import { publicLead } from './bot-service.js';
import { formatInfractionCode } from '../domain/infraction-description.js';
import { createHash } from 'node:crypto';
import { auditLog } from '../repositories/audit-log.js';

const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
const text = value => String(value ?? '');

// These are the stored fields that determine a recipient, its review group or
// the personalized message. Technical sync timestamps and permission changes
// must not invalidate a reviewed selection; approval/suppression are checked
// again before queueing and sending. Keep phone order: phones[0] is the target.
const REVIEW_FIELDS = [
  'id', 'sourceKey', 'sourceId', 'sourceBatchId', 'sourceFile', 'type', 'dataMode',
  'name', 'classification', 'infractionDescription', 'processNumber', 'plate',
  'noticeNumber', 'fineAmount', 'infractionDate', 'infractionTime',
  'publicationDate', 'processType', 'deadline'
];

function contentFingerprint(entries) {
  const hash = createHash('sha256').update('review-content-v1\n');
  // Store order may change after recovery; it does not change the recipients.
  for (const { lead, code } of [...entries].sort((a, b) => a.lead.id < b.lead.id ? -1 : a.lead.id > b.lead.id ? 1 : 0)) {
    hash.update(JSON.stringify([
      ...REVIEW_FIELDS.map(field => text(lead[field])), code,
      Array.isArray(lead.phones) ? lead.phones.map(text) : []
    ])).update('\n');
  }
  return `review:${hash.digest('hex')}`;
}

function filters(query = {}) {
  const page = Number(query.page ?? 1);
  const pageSize = Number(query.pageSize ?? 50);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200 || !Number.isSafeInteger((page - 1) * pageSize)) fail('Página ou quantidade por página inválida.');
  const rawSource = query.sourceKey;
  let sourceKey = '';
  if (rawSource !== undefined && rawSource !== '' && rawSource !== 'all') {
    if (typeof rawSource !== 'string' || rawSource.length > 4200) fail('Filtro de origem inválido.');
    let tuple;
    try { tuple = JSON.parse(rawSource); } catch { fail('Filtro de origem inválido.'); }
    if (!Array.isArray(tuple) || tuple.length !== 2 || tuple.some(value => typeof value !== 'string') || tuple[0].length > 200 || tuple[1].length > 500) fail('Filtro de origem inválido.');
    sourceKey = JSON.stringify(tuple);
  }
  const rawCode = query.infractionCode ?? query.code ?? '';
  if (typeof rawCode !== 'string' || rawCode.length > 50 || /[\u0000-\u001f\u007f]/.test(rawCode)) fail('Filtro de infração inválido.');
  const infractionCode = rawCode === 'all' ? '' : formatInfractionCode(rawCode);
  return { sourceKey, infractionCode, page, pageSize };
}

export class ReviewService {
  constructor({ store, formatter = publicLead }) { this.store = store; this.formatter = formatter; this.cache = null; }

  index() {
    const state = this.store.state || {};
    const latestImport = auditLog.latestAction(state, 'leads.imported');
    const importId = typeof latestImport?.id === 'string' ? latestImport.id : '';
    const importAt = typeof latestImport?.at === 'string' ? latestImport.at : '';
    // Audit IDs can invalidate this cache, but never the public content marker.
    // Legacy stores without a reliable revision still rebuild on every read.
    const cacheable = Number.isInteger(state.revision) && Boolean(importId);
    if (cacheable && this.cache?.state === state && this.cache.revision === state.revision && this.cache.importId === importId && this.cache.importAt === importAt && this.cache.leads === state.leads) return this.cache;
    const sources = new Map(); const codes = new Map(); const seen = new Set();
    const entries = [];
    for (const lead of Array.isArray(state.leads) ? state.leads : []) {
      if (!lead || typeof lead !== 'object' || Array.isArray(lead) || typeof lead.id !== 'string' || !lead.id || seen.has(lead.id)) continue;
      seen.add(lead.id);
      const sourceFile = text(lead.sourceFile); const sourceBatchId = text(lead.sourceBatchId);
      const sourceKey = JSON.stringify([sourceBatchId, sourceFile]);
      const code = formatInfractionCode(lead.infractionCode);
      entries.push({ lead, sourceKey, code });
      if (!sources.has(sourceKey)) sources.set(sourceKey, { key: sourceKey, sourceFile, sourceBatchId, count: 0 });
      sources.get(sourceKey).count++;
      if (!codes.has(code)) codes.set(code, { code, label: code || 'Sem código informado', count: 0 });
      codes.get(code).count++;
    }
    // A connector reimports unchanged rows periodically with new audit IDs and
    // timestamps. Only actual content changes must force another review.
    const importRevision = contentFingerprint(entries);
    const result = { state, revision: state.revision, importId, importAt, importRevision, leads: state.leads, entries, facets: { sources: [...sources.values()].sort((a, b) => a.sourceFile.localeCompare(b.sourceFile, 'pt-BR') || a.sourceBatchId.localeCompare(b.sourceBatchId, 'pt-BR')), codes: [...codes.values()].sort((a, b) => a.code.localeCompare(b.code, 'pt-BR')) } };
    if (cacheable) this.cache = result;
    return result;
  }

  matching(query = {}) {
    const filter = filters(query);
    const index = this.index();
    return { filter, importRevision: index.importRevision, facets: index.facets, entries: index.entries.filter(entry => (!filter.sourceKey || entry.sourceKey === filter.sourceKey) && (!filter.infractionCode || entry.code === filter.infractionCode)) };
  }

  page(query = {}) {
    const { filter, importRevision, facets, entries } = this.matching(query);
    const offset = (filter.page - 1) * filter.pageSize;
    const items = entries.slice(offset, offset + filter.pageSize).map(({ lead }) => this.formatter({ ...lead, phones: Array.isArray(lead.phones) ? lead.phones : [] }));
    return { items, importRevision, pagination: { page: filter.page, pageSize: filter.pageSize, total: entries.length, totalPages: Math.ceil(entries.length / filter.pageSize) }, facets };
  }

  selection(query = {}) {
    const { entries } = this.matching(query);
    return { ids: entries.map(entry => entry.lead.id), total: entries.length };
  }
}
