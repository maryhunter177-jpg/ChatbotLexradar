import { phonePeerKey } from '../domain/phone.js';
import { sourceTemperature } from '../domain/temperature.js';
const ZONE = 'America/Sao_Paulo';
const DAY = 86400000;
const temperatureAliases = { cold: 'cold', frio: 'cold', warm: 'warm', morno: 'warm', hot: 'hot', quente: 'hot', unclassified: 'unclassified' };
const confirmedStatuses = new Set(['sent', 'delivered', 'read']);
const jobStatuses = new Set(['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'cancelled', 'blocked', 'unknown']);
const problemStatuses = new Set(['failed', 'cancelled', 'blocked', 'unknown']);
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
const temperature = value => temperatureAliases[String(value || '').trim().toLowerCase()] || 'unclassified';
const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const localDay = value => dayFormatter.format(new Date(value));

function instant(value) {
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value || ''))) {
    const number = Number(value);
    return Number.isFinite(number) ? (number < 100000000000 ? number * 1000 : number) : NaN;
  }
  return value ? Date.parse(value) : NaN;
}

function dateBoundary(value, end = false) {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split('-').map(Number);
    const utc = Date.UTC(year, month - 1, day);
    if (new Date(utc).toISOString().slice(0, 10) !== text) fail('Data inválida.');
    // Resolve local midnight through the timezone database, including historical DST.
    const target = utc + (end ? DAY : 0);
    let candidate = target;
    for (let i = 0; i < 3; i++) {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(candidate).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
      candidate += target - Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    }
    return candidate;
  }
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(text) || !Number.isFinite(Date.parse(text))) fail('Use uma data válida ou horário ISO com fuso.');
  return Date.parse(text) + (end ? 1 : 0);
}

function normalizeQuery(query = {}, current, defaultPeriod = 30) {
  const periodRaw = query.periodDays ?? query.period ?? defaultPeriod;
  const periodDays = periodRaw === 'all' ? 'all' : Number(periodRaw);
  if (periodDays !== 'all' && (!Number.isInteger(periodDays) || periodDays < 1 || periodDays > 3650)) fail('Período deve ter entre 1 e 3650 dias.');
  let until = current.getTime() + 1;
  let since = periodDays === 'all' ? -Infinity : dateBoundary(new Date(Date.parse(`${localDay(current)}T00:00:00Z`) - (periodDays - 1) * DAY).toISOString().slice(0, 10));
  if (query.from) since = dateBoundary(query.from);
  if (query.to) until = dateBoundary(query.to, true);
  if (since >= until) fail('O início do período deve ser anterior ao fim.');
  const requestedTemperature = String(query.temperature || '').trim().toLowerCase();
  if (requestedTemperature && requestedTemperature !== 'all' && !temperatureAliases[requestedTemperature]) fail('Temperatura inválida.');
  const type = String(query.type || '').trim().toLowerCase();
  if (type && !['all', 'infraction', 'process'].includes(type)) fail('Tipo inválido.');
  const pageSize = Number(query.pageSize ?? query.limit ?? 25);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) fail('Quantidade por página deve ser entre 1 e 200.');
  const offset = query.offset === undefined ? (Number(query.page ?? 1) - 1) * pageSize : Number(query.offset);
  if (!Number.isInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER) fail('Página inválida.');
  const source = String(query.source || '').trim();
  const search = String(query.search || '').trim().toLocaleLowerCase('pt-BR');
  if (source.length > 500 || search.length > 200) fail('Filtro excede o tamanho permitido.');
  return { since, until, periodDays, temperature: !requestedTemperature || requestedTemperature === 'all' ? '' : temperature(requestedTemperature), type: type === 'all' ? '' : type, source, status: String(query.status || '').trim().toLowerCase().replace(/^all$/, ''), search, offset, pageSize };
}

function publicFilters(filter) {
  return { periodDays: filter.periodDays, from: Number.isFinite(filter.since) ? new Date(filter.since).toISOString() : null, toExclusive: new Date(filter.until).toISOString(), timeZone: ZONE, temperature: filter.temperature, type: filter.type, source: filter.source, status: filter.status, search: filter.search };
}

function paginate(items, filter) {
  return { items: items.slice(filter.offset, filter.offset + filter.pageSize), pagination: { page: Math.floor(filter.offset / filter.pageSize) + 1, pageSize: filter.pageSize, total: items.length, totalPages: Math.ceil(items.length / filter.pageSize), offset: filter.offset, limit: filter.pageSize } };
}

function progress(rows) {
  const result = { total: rows.length, sent: 0, queued: 0, sending: 0, failed: 0, cancelled: 0, blocked: 0, unknown: 0 };
  for (const row of rows) {
    if (confirmedStatuses.has(row.status)) result.sent++;
    else if (Object.hasOwn(result, row.status)) result[row.status]++;
  }
  result.pending = result.queued + result.sending;
  result.remaining = result.pending;
  result.completed = result.total - result.pending;
  result.percent = result.total ? Math.round(result.completed / result.total * 1000) / 10 : 0;
  return result;
}

function remittanceStatus(campaign, counts) {
  if (campaign.deletedAt) return 'archived';
  if (!counts.total) return campaign.status === 'paused' ? 'paused' : 'draft';
  if (!counts.pending) return counts.unknown ? 'attention' : 'completed';
  if (campaign.status === 'paused') return 'paused';
  if (String(campaign.runtimeStatus || '').startsWith('waiting_')) return 'waiting';
  return campaign.status === 'active' ? 'sending' : 'draft';
}

export class ExpansionService {
  constructor({ store, clock = () => new Date() }) { this.store = store; this.clock = clock; }

  rows() {
    const state = this.store.state;
    // A request enriching several conversations can reuse the same read model.
    // JsonStore changes revision on every save and replaces state on rollback.
    if (Number.isInteger(state.revision) && this.rowCache?.state === state && this.rowCache.revision === state.revision) return this.rowCache.rows;
    const leads = new Map(state.leads.map(lead => [lead.id, lead]));
    const campaigns = new Map(state.campaigns.map(campaign => [campaign.id, campaign]));
    const instances = new Map(state.instances.map(instance => [instance.id, instance]));
    const conversations = state.attendance?.conversations || [];
    const conversationMap = new Map();
    for (const c of conversations) {
      const key = `${c.instance}\0${phonePeerKey(c.phone)}`;
      if (!conversationMap.has(key) || String(c.updatedAt || '') > String(conversationMap.get(key).updatedAt || '')) conversationMap.set(key, c);
    }
    const rows = state.jobs.map(job => {
      const campaign = campaigns.get(job.campaignId) || {};
      const lead = { ...(leads.get(job.leadId) || {}), ...(job.leadSnapshot || {}) };
      const line = instances.get(job.instanceId);
      const instanceName = job.instanceName || line?.name || '';
      const conversation = conversationMap.get(`${instanceName}\0${phonePeerKey(job.phone)}`);
      const type = lead.type === 'process' ? 'process' : 'infraction';
      const sentAt = Number.isFinite(instant(job.sentAt)) ? new Date(instant(job.sentAt)).toISOString() : '';
      const isConfirmed = confirmedStatuses.has(job.status) && Boolean(sentAt);
      const plate = String(lead.plate || ''); const name = String(lead.name || '');
      return {
        id: `job:${job.id}`, jobId: job.id, leadId: job.leadId, campaignId: job.campaignId, remittanceId: job.campaignId,
        remittanceName: campaign.name || '', name, displayName: type === 'process' ? (name || job.phone || 'Sem nome') : (plate || name || job.phone || 'Sem identificação'),
        phone: job.phone || '', plate, type, typeLabel: type === 'process' ? 'Processo' : 'Multa / recurso', processNumber: lead.processNumber || '',
        source: lead.sourceFile || campaign.sourceFile || '', sourceFile: lead.sourceFile || campaign.sourceFile || '', sourceBatchId: lead.sourceBatchId || campaign.sourceBatchId || '',
        createdAt: job.createdAt || campaign.activatedAt || campaign.createdAt || '', sentAt,
        status: jobStatuses.has(job.status) ? job.status : 'unknown', deliveryStatus: job.deliveryStatus || '', error: job.error || '', providerMessageId: job.providerMessageId || '',
        temperature: temperature(job.temperature ?? job.leadSnapshot?.temperature ?? (job.leadSnapshot ? sourceTemperature({ classification: lead.classification }) : sourceTemperature(lead))), responded: false, lastReturn: 'Sem resposta', repliedAt: '',
        conversationId: conversation?.id || '', instanceId: job.instanceId || '', instanceName, instance: instanceName,
        senderPhone: job.senderPhone || job.senderPhoneNumber || '', message: job.message || '', isConfirmed,
        recipientPhonePolicy: job.recipientPhonePolicy || (job.recipientPhones ? 'fallback_three' : 'first'),
        recipientPhoneCount: job.recipientPhoneCount || job.recipientPhones?.length || 1, recipientPhonePosition: job.recipientPhonePosition || Number(job.recipientPhoneIndex || 0) + 1,
        recipientPhoneAttempts: (job.recipientPhoneAttempts || []).map(attempt => ({ ...attempt }))
      };
    });
    const byPeer = new Map();
    for (const row of rows) if (row.isConfirmed && row.instanceName && row.phone) {
      const key = `${row.instanceName}\0${phonePeerKey(row.phone)}`;
      if (!byPeer.has(key)) byPeer.set(key, []);
      byPeer.get(key).push(row);
    }
    for (const candidates of byPeer.values()) candidates.sort((a, b) => instant(a.sentAt) - instant(b.sentAt) || String(a.jobId).localeCompare(String(b.jobId)));
    // Compute attribution before applying any reporting filter. Otherwise changing
    // the selected period could reassign one answer to an older remittance.
    const responseSources = [...conversations, ...(state.responseReceipts || []).map(receipt => ({ instance: receipt.instance, phone: receipt.phone, messages: [{ ...receipt, direction: 'inbound' }] }))];
    for (const c of responseSources) {
      const candidates = byPeer.get(`${c.instance}\0${phonePeerKey(c.phone)}`);
      if (!candidates?.length) continue;
      for (const message of c.messages || []) {
        if (message.direction !== 'inbound') continue;
        const at = instant(message.originalAt || message.messageAt || message.timestamp || message.at);
        if (!Number.isFinite(at)) continue;
        let left = 0; let right = candidates.length;
        while (left < right) { const middle = Math.floor((left + right) / 2); if (instant(candidates[middle].sentAt) <= at) left = middle + 1; else right = middle; }
        const row = candidates[left - 1];
        if (!row) continue;
        if (!row.repliedAt || at < instant(row.repliedAt)) row.repliedAt = new Date(at).toISOString();
        row.responded = true; row.lastReturn = 'Respondeu';
      }
    }
    if (Number.isInteger(state.revision)) this.rowCache = { state, revision: state.revision, rows };
    return rows;
  }

  matches(row, filter, { status = true } = {}) {
    const date = instant(row.sentAt || row.createdAt);
    return Number.isFinite(date) && date >= filter.since && date < filter.until
      && (!filter.temperature || row.temperature === filter.temperature)
      && (!filter.type || row.type === filter.type)
      && (!filter.source || row.source === filter.source || row.sourceBatchId === filter.source)
      && (!status || !filter.status || row.status === filter.status || (filter.status === 'sent' && row.isConfirmed) || (filter.status === 'pending' && ['queued','sending'].includes(row.status)) || (filter.status === 'responded' && row.responded) || (filter.status === 'unanswered' && row.isConfirmed && !row.responded))
      && (!filter.search || `${row.name} ${row.phone} ${row.plate} ${row.processNumber} ${row.remittanceName} ${row.source}`.toLocaleLowerCase('pt-BR').includes(filter.search));
  }

  dashboard(query = {}) {
    const filter = normalizeQuery(query, this.clock());
    // Temperature describes the latest confirmed occurrence in the selected
    // cohort. Filtering old occurrences first would resurrect an old category.
    const rows = this.rows().filter(row => this.matches(row, { ...filter, temperature: '' }));
    const contacts = new Map();
    for (const row of rows.filter(row => row.isConfirmed)) {
      let contact = contacts.get(row.phone);
      if (!contact) { contact = { ...row, temperatureAt: row.sentAt }; contacts.set(row.phone, contact); }
      else {
        if (row.sentAt < contact.sentAt) contact.sentAt = row.sentAt;
        contact.responded ||= row.responded;
        if (row.repliedAt && (!contact.repliedAt || row.repliedAt < contact.repliedAt)) contact.repliedAt = row.repliedAt;
        // Latest occurrence determines the currently displayed temperature.
        if (instant(row.sentAt) > instant(contact.temperatureAt || contact.sentAt)) { contact.temperature = row.temperature; contact.temperatureAt = row.sentAt; }
      }
    }
    const temperatures = { cold: 0, warm: 0, hot: 0, unclassified: 0 };
    const series = new Map();
    let responded = 0;
    const selectedContacts = [...contacts.values()].filter(contact => !filter.temperature || contact.temperature === filter.temperature);
    const selectedPhones = new Set(selectedContacts.map(contact => contact.phone));
    const selectedRows = filter.temperature ? rows.filter(row => selectedPhones.has(row.phone)) : rows;
    for (const contact of selectedContacts) {
      temperatures[contact.temperature]++;
      responded += Number(contact.responded);
      const date = localDay(contact.sentAt);
      if (!series.has(date)) series.set(date, { date, contactsApproached: 0, responded: 0, withoutResponse: 0 });
      const day = series.get(date); day.contactsApproached++; day.responded += Number(contact.responded); day.withoutResponse += Number(!contact.responded);
    }
    return {
      filters: publicFilters(filter), totals: { contactsApproached: selectedContacts.length, responded, withoutResponse: selectedContacts.length - responded, responseRate: selectedContacts.length ? Math.round(responded / selectedContacts.length * 10000) / 100 : 0, hotLeads: temperatures.hot, messagesSent: selectedRows.filter(row => row.isConfirmed).length, unclassified: temperatures.unclassified },
      temperatures, series: [...series.values()].sort((a, b) => a.date.localeCompare(b.date)), seriesBasis: 'first_send_per_contact', filterBasis: { period: 'confirmed_dispatch_cohort', temperature: 'latest_confirmed_dispatch_in_period', contacts: 'unique_phone', messages: 'all_confirmed_dispatches_to_selected_contacts' }, progress: progress(selectedRows)
    };
  }

  remittanceRow(campaign, rows) {
    const counts = progress(rows);
    const sourceFiles = [...new Set(rows.map(row => row.source).filter(Boolean))].sort();
    const types = [...new Set(rows.map(row => row.type))].sort();
    const confirmed = rows.filter(row => row.isConfirmed);
    const dates = confirmed.map(row => row.sentAt).sort();
    return {
      id: campaign.id, name: campaign.name || '', source: sourceFiles.length === 1 ? sourceFiles[0] : sourceFiles.length ? 'Várias origens' : '', sourceFiles, types, type: types.length === 1 ? types[0] : 'mixed',
      status: remittanceStatus(campaign, counts), campaignStatus: campaign.status, runtimeStatus: campaign.runtimeStatus || '', hasIssues: rows.some(row => problemStatuses.has(row.status)),
      model: { id: campaign.modelId || '', name: campaign.modelName || '', version: campaign.modelVersion ?? null },
      createdAt: campaign.createdAt || '', firstSentAt: dates[0] || '', lastSentAt: dates.at(-1) || '', recipients: rows.length,
      responded: confirmed.filter(row => row.responded).length, withoutResponse: confirmed.filter(row => !row.responded).length, progress: counts
    };
  }

  remittances(query = {}) {
    const filter = normalizeQuery(query, this.clock());
    const byCampaign = new Map();
    const matching = new Map();
    for (const row of this.rows()) {
      if (!byCampaign.has(row.campaignId)) byCampaign.set(row.campaignId, []);
      byCampaign.get(row.campaignId).push(row);
      if (this.matches(row, filter, { status: false })) matching.set(row.campaignId, (matching.get(row.campaignId) || 0) + 1);
    }
    const items = this.store.state.campaigns.filter(campaign => {
      if (campaign.deletedAt) return false;
      if (matching.has(campaign.id)) return true;
      if (byCampaign.has(campaign.id) || filter.temperature || filter.type || filter.source) return false;
      const at = instant(campaign.createdAt);
      return Number.isFinite(at) && at >= filter.since && at < filter.until && (!filter.search || String(campaign.name || '').toLocaleLowerCase('pt-BR').includes(filter.search));
    }).map(campaign => ({ ...this.remittanceRow(campaign, byCampaign.get(campaign.id) || []), matchingRecipients: matching.get(campaign.id) || 0 })).filter(item => {
      return !filter.status || item.status === filter.status || (filter.status === 'active' && item.campaignStatus === 'active');
    }).sort((a, b) => (b.firstSentAt || b.createdAt).localeCompare(a.firstSentAt || a.createdAt) || String(a.id).localeCompare(String(b.id)));
    return { filters: publicFilters(filter), filterBasis: 'remittances_with_activity_in_period', progressBasis: 'all_recipients_of_selected_remittances', totals: { remittances: items.length, contacts: items.reduce((sum, item) => sum + item.recipients, 0), responded: items.reduce((sum, item) => sum + item.responded, 0), withoutResponse: items.reduce((sum, item) => sum + item.withoutResponse, 0), failed: items.reduce((sum, item) => sum + item.progress.failed, 0), pending: items.reduce((sum, item) => sum + item.progress.pending, 0) }, ...paginate(items, filter) };
  }

  remittance(id, query = {}) {
    const campaign = this.store.state.campaigns.find(item => item.id === id);
    if (!campaign) throw Object.assign(new Error('Remessa não encontrada.'), { status: 404 });
    const filter = normalizeQuery(query, this.clock(), 'all');
    const allRows = this.rows().filter(row => row.campaignId === id);
    const rows = allRows.filter(row => this.matches(row, filter));
    // Preserve the original queue order, including after a recipient is sent.
    // Filtering narrows that sequence before pagination without reordering it.
    return { ...this.remittanceRow(campaign, allRows), filters: publicFilters(filter), matchingRecipients: rows.length, filterBasis: 'recipient_list', progressBasis: 'all_recipients_of_remittance', ...paginate(rows, filter) };
  }

  leads(query = {}) {
    const filter = normalizeQuery(query, this.clock());
    const rows = this.rows().filter(row => this.matches(row, filter)).sort((a, b) => (b.sentAt || b.createdAt).localeCompare(a.sentAt || a.createdAt) || String(a.id).localeCompare(String(b.id)));
    const temperatures = { cold: 0, warm: 0, hot: 0, unclassified: 0 };
    for (const row of rows) temperatures[row.temperature]++;
    return { filters: publicFilters(filter), temperatures, totals: { contacts: rows.length, responded: rows.filter(row => row.isConfirmed && row.responded).length, withoutResponse: rows.filter(row => row.isConfirmed && !row.responded).length }, ...paginate(rows, filter) };
  }

  context(conversationId) {
    const c = this.store.state.attendance?.conversations.find(item => item.id === conversationId);
    if (!c) return null;
    const rows = this.rows().filter(row => row.instanceName === c.instance && phonePeerKey(row.phone) === phonePeerKey(c.phone)).sort((a, b) => (b.sentAt || b.createdAt).localeCompare(a.sentAt || a.createdAt) || String(b.jobId).localeCompare(String(a.jobId)));
    if (rows.length) return { ...rows[0], conversationId: c.id };
    const lead = this.store.state.leads.find(item => item.phones?.includes(c.phone));
    return { leadId: lead?.id || '', remittanceId: '', jobId: '', name: lead?.name || c.name || '', displayName: lead?.type === 'process' ? (lead.name || c.name || c.phone) : (lead?.plate || lead?.name || c.name || c.phone), phone: c.phone, plate: lead?.plate || '', type: lead?.type || '', source: lead?.sourceFile || '', sourceFile: lead?.sourceFile || '', sourceBatchId: lead?.sourceBatchId || '', sentAt: '', temperature: temperature(lead?.temperature), responded: c.messages.some(message => message.direction === 'inbound'), lastReturn: c.messages.some(message => message.direction === 'inbound') ? 'Respondeu' : 'Sem resposta', conversationId: c.id, instanceName: c.instance, instance: c.instance };
  }
}
