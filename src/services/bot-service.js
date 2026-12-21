import crypto from 'node:crypto';
import { uniquePhones, maskPhone, phonePeerKey } from '../domain/phone.js';
import { buildProfileTemplate, renderTemplate, validateTemplate, TEMPLATE_VARIABLES } from '../domain/template.js';
import { isOptOutMessage, normalizeInboundEvent } from '../domain/inbound.js';
import { isWithinDeliverySchedule, normalizeDeliverySchedule } from '../domain/schedule.js';
import { formatInfractionCode, expandInfractionDescription, infractionDescriptionReference, descriptionNeedsReview } from '../domain/infraction-description.js';
import { deletedLeadSourceKey } from './lead-deletion-service.js';
import { InstanceQrService } from './instance-qr-service.js';
import { recipientPhoneConfiguration, recipientPhoneCandidates, nextRecipientPhone } from '../domain/recipient-phones.js';
import {sourceTemperature} from '../domain/temperature.js';

const nowIso = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const clean = (value, max = 300) => String(value || '').trim().slice(0, max);

function audit(state, action, details = {}) {
  state.audit.unshift({ id: id(), at: nowIso(), action, ...details });
  state.audit = state.audit.slice(0, 2000);
}

export function publicLead(lead) {
  return { ...lead, infractionCodeOriginal: lead.infractionCode || '', infractionDescriptionOriginal: lead.infractionDescription || '', infractionCode: formatInfractionCode(lead.infractionCode), infractionDescription: expandInfractionDescription(lead.infractionDescription, lead.infractionCode), infractionDescriptionReference: infractionDescriptionReference(lead.infractionCode), descriptionNeedsReview: descriptionNeedsReview(lead.infractionDescription, lead.infractionCode), phones: lead.phones.map(maskPhone) };
}

function assertInfractionLeadReady(lead) {
  if (lead.type !== 'infraction') throw new Error('O perfil de primeiro contato exige um lead de multa.');
  if (!clean(lead.name, 200)) throw new Error('O lead precisa ter nome para gerar a mensagem.');
  if (!expandInfractionDescription(lead.infractionDescription, lead.infractionCode)) throw new Error('O lead precisa ter a descricao da multa.');
}

function instanceDefaults(instance, index = 0) {
  return {
    ...instance,
    label: clean(instance.label || instance.name, 80),
    role: ['dispatch', 'attendance', 'support'].includes(instance.role) ? instance.role : 'dispatch',
    enabled: instance.enabled !== false,
    operationalMode: ['primary', 'standby', 'paused'].includes(instance.operationalMode)
      ? instance.operationalMode
      : (index === 0 ? 'primary' : 'standby'),
    priority: Number.isInteger(instance.priority) ? instance.priority : index,
    dailyLimit: Number.isInteger(instance.dailyLimit) ? instance.dailyLimit : 50,
    sentToday: Number(instance.sentToday) || 0,
    sentDay: instance.sentDay || '',
    lastUsedAt: instance.lastUsedAt || '',
    nextDispatchAt: instance.nextDispatchAt || ''
  };
}

function healthy(instance) {
  return instance.enabled && (instance.role || 'dispatch') === 'dispatch' && instance.operationalMode !== 'paused' && ['open', 'connected'].includes(instance.state);
}

function snapshotLead(lead) {
  const snapshot = Object.fromEntries(['name', 'plate', 'type', 'sourceFile', 'sourceBatchId', 'processNumber'].map(field => [field, String(lead[field] || '')]));
  snapshot.classification = String(lead.classification || '');
  snapshot.temperature = sourceTemperature(lead) || 'unclassified';
  return snapshot;
}

function completeFinishedCampaigns(state, at) {
  const jobsByCampaign = new Map();
  for (const job of state.jobs) {
    const summary = jobsByCampaign.get(job.campaignId) || { total: 0, pending: 0, issues: 0 };
    summary.total += 1;
    if (['queued', 'sending'].includes(job.status)) summary.pending += 1;
    if (['unknown', 'failed', 'blocked', 'cancelled'].includes(job.status)) summary.issues += 1;
    jobsByCampaign.set(job.campaignId, summary);
  }
  let changed = false;
  for (const campaign of state.campaigns) {
    const summary = jobsByCampaign.get(campaign.id);
    if (!['active', 'paused'].includes(campaign.status) || !summary?.total || summary.pending) continue;
    campaign.status = 'completed'; campaign.completedAt = at;
    campaign.completionStatus = summary.issues ? 'attention_required' : 'completed';
    audit(state, 'campaign.completed', { campaignId: campaign.id, issues: summary.issues });
    changed = true;
  }
  return changed;
}

export class BotService {
  constructor({ store, evolution, dispatchEnabled = false, clock = () => new Date(), temperatureService = null }) {
    this.store = store;
    this.evolution = evolution;
    this.dispatchEnabled = dispatchEnabled;
    this.clock = clock;
    this.temperatureService = temperatureService;
    this.processing = false;
    this.instanceCreates = new Map();
    this.instanceDisconnects = new Map();
    this.instanceDeletes = new Map();
    this.instanceRefresh = null;
    this.instanceRefreshAt = 0;
    this.instanceQr = new InstanceQrService({ store, evolution, clock, assertAvailable: name => this.assertQrAvailable(name) });
    this.pendingReviewSecret = crypto.randomBytes(32);
    this.store.state.settings ||= { companyName: '' };
    let recovered = false;
    for (const job of this.store.state.jobs) if (job.status === 'sending') { job.status = 'unknown'; job.error = 'Envio interrompido; confira no WhatsApp antes de repetir.'; recovered = true; }
    if (completeFinishedCampaigns(this.store.state, this.clock().toISOString())) recovered = true;
    if (!Array.isArray(this.store.state.messageModels)) {
      this.store.state.messageModels = ['Quente', 'Morno', 'Frio', 'Processo'].map((name, index) => ({
        id: id(), name, type: index === 3 ? 'process' : 'infraction', version: 1,
        template: index === 3 ? 'Olá {{primeiro_nome}}, meu nome é {{nome_atendente}}. Entramos em contato sobre o processo {{numero_processo}}.' : 'Olá {{primeiro_nome}}, meu nome é {{nome_atendente}}. Entramos em contato sobre a infração {{descricao_infracao}}.',
        createdAt: nowIso(), updatedAt: nowIso()
      }));
      this.store.save();
    }
    const normalized = this.store.state.instances.map(instanceDefaults);
    if (JSON.stringify(normalized) !== JSON.stringify(this.store.state.instances)) {
      this.store.state.instances = normalized;
      this.store.save();
    } else if (recovered) this.store.save();
  }

  status() {
    const state = this.store.state;
    const counts = (items, field) => Object.fromEntries([...new Set(items.map((item) => item[field]))].map((key) => [key, items.filter((item) => item[field] === key).length]));
    const lastImport = state.audit.find((item) => item.action === 'leads.imported');
    return {
      dispatchEnabled: this.dispatchEnabled,
      evolutionConfigured: this.evolution.configured(),
      lexradarIntegration: {
        synchronized: Boolean(lastImport),
        lastSyncAt: lastImport?.at || '',
        inserted: Number(lastImport?.inserted) || 0,
        updated: Number(lastImport?.updated) || 0,
        ignored: Number(lastImport?.ignored) || 0
      },
      instances: state.instances.filter(instance => !instance.deletedAt),
      leads: { total: state.leads.length, byPermission: counts(state.leads, 'contactPermission') },
      campaigns: state.campaigns,
      jobs: counts(state.jobs, 'status'),
      suppressedPhones: state.suppressedPhones.length,
      recentAudit: state.audit.slice(0, 25)
    };
  }

  listModels() { return this.store.state.messageModels.map(model => ({ ...model })); }
  settings() { return { companyName: this.store.state.settings.companyName || '' }; }
  configureSettings(input = {}) {
    const companyName = String(input.companyName ?? '').trim();
    if (companyName.length > 120 || /[{}\u0000-\u001f]/.test(companyName)) throw new Error('Nome da empresa invalido.');
    this.store.update(state => { state.settings.companyName = companyName; audit(state, 'settings.updated'); });
    return this.settings();
  }
  modelVariables() { return TEMPLATE_VARIABLES; }

  getModel(modelId) {
    const model = this.store.state.messageModels.find(item => item.id === modelId);
    if (!model) throw new Error('Modelo nao encontrado.');
    return model;
  }

  saveModel(input = {}, modelId = null) {
    const current = modelId ? this.getModel(modelId) : null;
    if (current && input.expectedVersion !== undefined && input.expectedVersion !== current.version) throw Object.assign(new Error('O modelo foi alterado. Atualize a pagina antes de salvar.'), { status: 409 });
    const name = String(input.name ?? current?.name ?? '').trim();
    if (!name || name.length > 120) throw new Error('Nome do modelo deve ter entre 1 e 120 caracteres.');
    const type = input.type ?? current?.type;
    if (!['infraction', 'process'].includes(type)) throw new Error('Tipo de modelo invalido.');
    const template = validateTemplate(input.template ?? current?.template);
    if (this.store.state.messageModels.some(item => item.id !== modelId && item.name.toLocaleLowerCase('pt-BR') === name.toLocaleLowerCase('pt-BR'))) throw new Error('Ja existe um modelo com esse nome.');
    if (!current && this.store.state.messageModels.length >= 100) throw new Error('Limite de 100 modelos atingido.');
    const model = { id: current?.id || id(), name, type, template, version: (current?.version || 0) + 1, createdAt: current?.createdAt || nowIso(), updatedAt: nowIso() };
    this.store.update(state => {
      if (current) Object.assign(current, model); else state.messageModels.push(model);
      audit(state, current ? 'model.updated' : 'model.created', { modelId: model.id, version: model.version });
    });
    return { ...model };
  }

  deleteModel(modelId) {
    this.getModel(modelId);
    this.store.update(state => {
      state.messageModels = state.messageModels.filter(item => item.id !== modelId);
      audit(state, 'model.deleted', { modelId });
    });
    return { ok: true };
  }

  listLeads() { return this.store.state.leads.map(publicLead); }

  importLeads(items) {
    if (!Array.isArray(items) || items.length > 10000) throw new Error('Envie uma lista de ate 10000 leads.');
    let inserted = 0; let updated = 0; let ignored = 0;
    this.store.update((state) => {
      const bySource = new Map(state.leads.map(lead => [lead.sourceKey, lead]));
      const deletedSources = new Set((state.leadDeletionTombstones || []).map(item => item.id));
      const suppressedPhones = new Set(state.suppressedPhones);
      for (const item of items) {
        if (item?.schemaVersion !== 1 || item?.dataMode !== 'live' || !clean(item.sourceId, 200)) { ignored += 1; continue; }
        const phones = uniquePhones(item.phones || []);
        if (!phones.length) { ignored += 1; continue; }
        const sourceKey = `lexradar:${clean(item.sourceId, 200)}`;
        if (deletedSources.has(deletedLeadSourceKey(sourceKey))) { ignored += 1; continue; }
        const existing = bySource.get(sourceKey);
        const common = {
          sourceKey, sourceId: clean(item.sourceId, 200), sourceBatchId: clean(item.sourceBatchId, 200),
          type: item.type === 'process' ? 'process' : 'infraction', name: clean(item.name, 200), phones,
          classification: clean(item.classification, 50), infractionCode: clean(item.infractionCode, 50),
          infractionDescription: clean(item.infractionDescription, 2000), processNumber: clean(item.processNumber, 100),
          sourceFile: clean(item.sourceFile, 500), sourceUpdatedAt: clean(item.sourceUpdatedAt, 100), dataMode: 'live', updatedAt: nowIso()
        };
        // Older installed bridges omit these optional fields. Preserve richer
        // synchronized data when they import again; explicit empty clears it.
        for (const [field, limit] of Object.entries({ plate: 20, noticeNumber: 100, fineAmount: 40, infractionDate: 50, infractionTime: 20, publicationDate: 50, processType: 200, deadline: 100 })) {
          if (Object.hasOwn(item, field)) common[field] = clean(item[field], limit);
          else if (!existing) common[field] = '';
        }
        const suppressed = phones.some((phone) => suppressedPhones.has(phone));
        if (existing) {
          Object.assign(existing, common);
          if (suppressed) { existing.contactPermission = 'blocked'; existing.permissionReason = 'Descadastro solicitado pelo telefone.'; }
          updated += 1;
        } else {
          const lead = {
            id: id(), ...common,
            contactPermission: suppressed ? 'blocked' : 'pending_review',
            permissionReason: suppressed ? 'Descadastro solicitado pelo telefone.' : '', createdAt: nowIso()
          };
          state.leads.push(lead); bySource.set(sourceKey, lead);
          inserted += 1;
        }
      }
      audit(state, 'leads.imported', { inserted, updated, ignored });
    });
    return { inserted, updated, ignored };
  }

  setLeadPermission(ids, permission, reason) {
    if (!['approved', 'blocked', 'pending_review'].includes(permission)) throw new Error('Permissao invalida.');
    if (!Array.isArray(ids) || !ids.length) throw new Error('Selecione ao menos um lead.');
    const selected = new Set(ids);
    let changed = 0;
    this.store.update((state) => {
      const suppressed = new Set(state.suppressedPhones);
      if (permission === 'approved' && state.leads.some((lead) => selected.has(lead.id) && lead.phones.some((phone) => suppressed.has(phone)))) throw new Error('Lead com descadastro nao pode ser aprovado.');
      for (const lead of state.leads) if (selected.has(lead.id)) { lead.contactPermission = permission; lead.permissionReason = clean(reason, 500); lead.permissionUpdatedAt = nowIso(); changed += 1; }
      audit(state, 'leads.permission-changed', { permission, changed });
    });
    return { changed };
  }

  previewMessage(leadId, senderName, continuationTemplate = '', modelId = null, modelVersion = undefined) {
    const lead = this.store.state.leads.find((item) => item.id === leadId);
    if (!lead) throw new Error('Lead nao encontrado.');
    if (modelId) {
      const model = this.getModel(modelId);
      if (modelVersion !== undefined && modelVersion !== model.version) throw Object.assign(new Error('O modelo foi alterado. Atualize a pagina e gere uma nova previa.'), { status: 409 });
      if (lead.type !== model.type) throw new Error('O tipo do contato nao corresponde ao modelo selecionado.');
      const message = renderTemplate(model.template, lead, { senderName: clean(senderName, 80), companyName: this.settings().companyName, strict: true });
      return { leadId: lead.id, modelId: model.id, modelVersion: model.version, messageProfile: 'model', template: model.template, message, characterCount: message.length };
    }
    assertInfractionLeadReady(lead);
    const template = buildProfileTemplate('infraction_first_contact', senderName, continuationTemplate);
    const message = renderTemplate(template, lead, { senderName: clean(senderName, 80) });
    return {
      leadId: lead.id,
      messageProfile: 'infraction_first_contact',
      template,
      message,
      characterCount: message.length
    };
  }

  async addInstance(name) {
    const safeName = clean(name, 60);
    if (!/^[a-zA-Z0-9_-]{2,60}$/.test(safeName)) throw new Error('Nome de instancia invalido.');
    const existingLine = this.store.state.instances.find(item => item.name === safeName);
    if (existingLine) throw new Error(existingLine.deletedAt ? 'Este nome já foi usado. Escolha outro nome para preservar o histórico.' : 'Instancia ja cadastrada.');
    if (this.instanceCreates.has(safeName)) return this.instanceCreates.get(safeName);
    const pending = (async () => {
      const response = await this.evolution.createInstance(safeName);
      const hasPrimary = this.store.state.instances.some((item) => item.operationalMode === 'primary');
      const instance = {
        id: id(), name: safeName, label: safeName, role: 'dispatch', enabled: true, state: 'created',
        operationalMode: hasPrimary ? 'standby' : 'primary', priority: this.store.state.instances.length,
        dailyLimit: 50, sentToday: 0, sentDay: '', lastUsedAt: '', nextDispatchAt: '', createdAt: nowIso()
      };
      this.store.update((state) => { state.instances.push(instance); audit(state, 'instance.created', { instance: safeName }); });
      return { instance, evolution: response };
    })();
    this.instanceCreates.set(safeName, pending);
    try { return await pending; }
    finally { this.instanceCreates.delete(safeName); }
  }

  assertQrAvailable(name) {
    const line = this.store.state.instances.find(instance => instance.name === name && !instance.deletedAt);
    if (!line) throw new Error('Instancia nao encontrada.');
    if (this.instanceDeletes.has(name)) throw Object.assign(new Error('Aguarde a exclusão desta linha.'), { status: 409 });
    if (this.instanceDisconnects.has(name)) throw Object.assign(new Error('Aguarde a desconexao da linha antes de gerar outro QR Code.'), { status: 409 });
    return line;
  }

  qr(name) { return this.instanceQr.read(name, { start: true }); }
  qrStatus(name) { return this.instanceQr.read(name); }

  async disconnectInstance(instanceId) {
    const instance = this.store.state.instances.find(item => item.id === instanceId && !item.deletedAt);
    if (!instance) throw new Error('Instancia nao encontrada.');
    this.instanceQr.invalidate(instance.name);
    if (this.instanceDisconnects.has(instance.name)) return this.instanceDisconnects.get(instance.name);
    const attendanceSending = this.store.state.attendance?.conversations?.some(conversation => conversation.instance === instance.name && conversation.messages?.some(message => message.status === 'sending'));
    if (attendanceSending || this.store.state.jobs.some(job => job.instanceId === instanceId && job.status === 'sending') || this.store.state.testMessages?.some(record => record.instanceId === instanceId && record.status === 'sending')) {
      throw Object.assign(new Error('Aguarde o envio em andamento antes de desconectar esta linha.'), { status: 409 });
    }
    if (typeof this.evolution.logout !== 'function') throw new Error('Desconexao da linha indisponivel nesta integracao.');
    // Persist the pause first: no worker may reserve this line while logout is pending.
    this.store.update(state => {
      const line = state.instances.find(item => item.id === instanceId);
      line.enabled = false; line.operationalMode = 'paused'; line.state = 'disconnecting'; line.lastError = '';
      audit(state, 'instance.disconnect-requested', { instance: line.name });
    });
    const pending = (async () => {
      let failure;
      try {
        const connection = await this.evolution.connectionState(instance.name);
        const state = connection?.instance?.state || connection?.state;
        if (state !== 'close') await this.evolution.logout(instance.name);
      } catch (error) { failure = error; }
      // Evolution 2.3.7 may report a logout error after the session closes.
      // Only an independent connectionState confirmation makes that case success.
      let disconnected = false;
      try {
        const connection = await this.evolution.connectionState(instance.name);
        disconnected = (connection?.instance?.state || connection?.state) === 'close';
      } catch { /* Keep the disabled line unavailable until manually checked. */ }
      this.store.update(state => {
        const line = state.instances.find(item => item.id === instanceId);
        line.state = disconnected ? 'close' : 'unavailable'; line.lastHealthAt = nowIso();
        line.lastError = disconnected ? '' : 'Nao foi possivel confirmar a desconexao. Confira a linha antes de gerar outro QR Code.';
        if (disconnected) { line.phoneNumber = ''; line.disconnectedAt = nowIso(); }
        audit(state, disconnected ? 'instance.disconnected' : 'instance.disconnect-unconfirmed', { instance: line.name });
      });
      if (!disconnected) throw Object.assign(new Error('Nao foi possivel confirmar a desconexao. A linha permanece pausada.'), { status: failure?.status || 502 });
      return { instance: { ...this.store.state.instances.find(item => item.id === instanceId) }, disconnected: true };
    })();
    this.instanceDisconnects.set(instance.name, pending);
    try { return await pending; }
    finally { this.instanceDisconnects.delete(instance.name); }
  }

  updateInstance(instanceId, input = {}) {
    let result;
    this.store.update((state) => {
      const instance = state.instances.find((item) => item.id === instanceId && !item.deletedAt);
      if (!instance) throw new Error('Instancia nao encontrada.');
      if (this.instanceDeletes.has(instance.name)) throw Object.assign(new Error('Aguarde a exclusão desta linha.'), { status: 409 });
      if (this.instanceDisconnects.has(instance.name)) throw Object.assign(new Error('Aguarde a desconexao da linha antes de alterar suas configuracoes.'), { status: 409 });
      if (input.label !== undefined) instance.label = clean(input.label, 80) || instance.name;
      if (input.enabled !== undefined) instance.enabled = Boolean(input.enabled);
      if (input.dailyLimit !== undefined) {
        const dailyLimit = Number(input.dailyLimit);
        if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 10000) throw new Error('Limite diario invalido.');
        instance.dailyLimit = dailyLimit;
      }
      if (input.priority !== undefined) {
        const priority = Number(input.priority);
        if (!Number.isInteger(priority) || priority < 0 || priority > 999) throw new Error('Prioridade invalida.');
        instance.priority = priority;
      }
      if (input.operationalMode !== undefined) {
        if (!['primary', 'standby', 'paused'].includes(input.operationalMode)) throw new Error('Modo operacional invalido.');
        if (input.operationalMode === 'primary') {
          for (const item of state.instances) if (item.id !== instance.id && item.operationalMode === 'primary') item.operationalMode = 'standby';
        }
        instance.operationalMode = input.operationalMode;
      }
      instance.updatedAt = nowIso();
      audit(state, 'instance.configured', { instance: instance.name, operationalMode: instance.operationalMode });
      result = { ...instance };
    });
    return result;
  }

  setPrimaryInstance(instanceId) {
    return this.updateInstance(instanceId, { operationalMode: 'primary', enabled: true });
  }

  async deleteInstance(instanceId) {
    const line = this.store.state.instances.find(item => item.id === instanceId && !item.deletedAt);
    if (!line) throw new Error('Instancia nao encontrada.');
    if (this.instanceDeletes.has(line.name)) return this.instanceDeletes.get(line.name);
    if (this.store.state.jobs.some(job => ['queued', 'sending'].includes(job.status) && (job.instanceId === instanceId || this.store.state.campaigns.find(campaign => campaign.id === job.campaignId)?.instanceIds.includes(instanceId)))) throw Object.assign(new Error('Esta linha tem envios pendentes. Confira e resolva a fila antes de excluí-la.'), { status: 409 });
    if (typeof this.evolution.deleteInstance !== 'function') throw new Error('Exclusão de linha indisponível.');
    const pending = (async () => {
      this.store.update(state => { state.instances.find(item => item.id === instanceId).deletingAt = nowIso(); });
      try {
        await this.disconnectInstance(instanceId);
        try { await this.evolution.deleteInstance(line.name); }
        catch (error) { if (error.status !== 404) throw new Error('Não foi possível excluir a linha no provedor. Ela permanece pausada; tente novamente.'); }
        this.store.update(state => {
          const saved = state.instances.find(item => item.id === instanceId);
          saved.deletedAt = nowIso(); saved.state = 'deleted'; saved.enabled = false; saved.operationalMode = 'paused'; saved.phoneNumber = '';
          delete saved.deletingAt;
          audit(state, 'instance.deleted', { instance: saved.name, instanceId });
        });
        return { deleted: true, instanceId, historyPreserved: true };
      } finally { this.store.update(state => { const saved = state.instances.find(item => item.id === instanceId); if (saved) delete saved.deletingAt; }); }
    })();
    this.instanceDeletes.set(line.name, pending);
    try { return await pending; }
    finally { this.instanceDeletes.delete(line.name); }
  }

  async refreshInstances({ maxAgeMs = 0 } = {}) {
    if (this.instanceRefresh) return this.instanceRefresh;
    if (maxAgeMs > 0 && Date.now() - this.instanceRefreshAt < maxAgeMs) return;
    const pending = (async () => {
      const instances = this.store.state.instances.filter(instance => !instance.deletedAt).map(instance => ({ id: instance.id, name: instance.name }));
      let providerInstances = [];
      if (typeof this.evolution.fetchInstances === 'function') {
        try { const fetched = await this.evolution.fetchInstances(); if (Array.isArray(fetched)) providerInstances = fetched; } catch { /* Health queries still run per line. */ }
      }
      const providerByName = new Map(providerInstances.map(item => [item?.name || item?.instance?.instanceName, item]));
      const results = new Array(instances.length); let cursor = 0;
      const worker = async () => {
        while (cursor < instances.length) {
          const index = cursor++; const instance = instances[index];
          try {
            const response = await this.evolution.connectionState(instance.name);
            const state = response?.instance?.state || response?.state || 'unknown';
            const provider = providerByName.get(instance.name);
            const owner = provider?.ownerJid || provider?.number || provider?.instance?.owner || '';
            results[index] = { id: instance.id, name: instance.name, state, owner: owner ? clean(String(owner).replace(/@.*$/, ''), 30) : '', error: '' };
          } catch (error) { results[index] = { id: instance.id, name: instance.name, state: 'unavailable', owner: '', error: clean(error.message, 500) }; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, instances.length) }, worker));
      this.store.update(state => {
        const liveById = new Map(state.instances.map(instance => [instance.id, instance]));
        for (const result of results) {
          const line = liveById.get(result.id);
          if (!line || line.deletedAt || this.instanceDisconnects.has(line.name) || this.instanceDeletes.has(line.name)) continue;
          line.state = result.state; line.lastHealthAt = nowIso(); line.lastError = result.error;
          if (result.owner && ['open', 'connected'].includes(result.state)) line.phoneNumber = result.owner;
        }
      });
      this.instanceRefreshAt = Date.now();
      return results.map(result => {
        const line = this.store.state.instances.find(instance => instance.id === result.id);
        return { name: result.name, state: line?.state || result.state, phoneNumber: line?.phoneNumber || '' };
      });
    })();
    this.instanceRefresh = pending;
    try { return await pending; }
    finally { this.instanceRefresh = null; }
  }

  prepareCampaign(input) {
    const model = input?.modelId ? this.getModel(input.modelId) : null;
    if (model && input.modelVersion !== undefined && input.modelVersion !== model.version) throw Object.assign(new Error('O modelo foi alterado. Atualize a pagina e gere uma nova previa.'), { status: 409 });
    const messageProfile = model ? 'model' : (input?.messageProfile || 'custom');
    const senderName = clean(input?.senderName, 80);
    const rawContinuationTemplate = String(input?.continuationTemplate || '').trim();
    if (rawContinuationTemplate.length > 3500) throw new Error('A continuacao excede 3500 caracteres.');
    const continuationTemplate = rawContinuationTemplate;
    if (!['custom', 'infraction_first_contact', 'model'].includes(messageProfile)) throw new Error('Perfil de mensagem desconhecido.');
    if (messageProfile === 'model' && !model) throw new Error('Selecione um modelo salvo.');
    const template = model ? model.template : messageProfile === 'infraction_first_contact'
      ? buildProfileTemplate(messageProfile, senderName, continuationTemplate)
      : validateTemplate(input?.template);
    const minDelayMs = Number(input?.minDelayMs ?? 30000);
    const maxDelayMs = Number(input?.maxDelayMs ?? Math.max(minDelayMs, 90000));
    if (!Number.isInteger(minDelayMs) || !Number.isInteger(maxDelayMs) || minDelayMs < 1000 || maxDelayMs < minDelayMs || maxDelayMs > 86400000) throw new Error('Intervalos inválidos: informe valores entre 1 e 86400 segundos, com máximo maior ou igual ao mínimo.');
    const instanceIds = [...new Set(Array.isArray(input?.instanceIds) ? input.instanceIds : [])];
    if (!instanceIds.length) throw new Error('Selecione ao menos uma instancia.');
    if (instanceIds.some((value) => !this.store.state.instances.some((instance) => instance.id === value && !instance.deletedAt))) throw new Error('Instancia desconhecida.');
    if (instanceIds.some(value => (this.store.state.instances.find(instance => instance.id === value).role || 'dispatch') !== 'dispatch')) throw new Error('Linhas de atendimento e suporte nao participam de campanhas.');
    const routingMode = input?.routingMode || 'primary';
    if (!['primary', 'round_robin'].includes(routingMode)) throw new Error('Modo de distribuicao invalido.');
    const primaryInstanceId = input?.primaryInstanceId || instanceIds[0];
    if (!instanceIds.includes(primaryInstanceId)) throw new Error('Instancia principal deve participar da campanha.');
    const fallbackInstanceIds = [...new Set(Array.isArray(input?.fallbackInstanceIds)
      ? input.fallbackInstanceIds
      : instanceIds.filter((value) => value !== primaryInstanceId))];
    if (fallbackInstanceIds.includes(primaryInstanceId) || fallbackInstanceIds.some((value) => !instanceIds.includes(value))) throw new Error('Contingencia invalida.');
    const failoverMode = input?.failoverMode || 'manual';
    if (!['manual', 'automatic'].includes(failoverMode)) throw new Error('Modo de failover invalido.');
    const deliverySchedule = normalizeDeliverySchedule(input?.deliverySchedule || { enabled: false });
    const recipientPhonePolicy = input?.recipientPhonePolicy || 'first';
    if (!['first', 'fallback_three', 'all_three'].includes(recipientPhonePolicy)) throw new Error('Escolha usar o primeiro telefone ou até três após rejeição do destinatário.');
    return {
      name: clean(input.name, 120) || 'Campanha sem nome', template, minDelayMs, maxDelayMs,
      messageProfile, senderName, continuationTemplate,
      companyName: this.settings().companyName, routingMode,
      ...(model ? { modelId: model.id, modelName: model.name, modelVersion: model.version, modelType: model.type } : {}),
      instanceIds, primaryInstanceId, fallbackInstanceIds, failoverMode,
      deliverySchedule, recipientPhonePolicy
    };
  }

  createCampaign(input) {
    const campaign = {
      id: id(), ...this.prepareCampaign(input), configurationVersion: 1, routingCursor: 0,
      status: 'draft', runtimeStatus: 'ready', createdAt: nowIso(), nextDispatchAt: ''
    };
    this.store.update((state) => { state.campaigns.push(campaign); audit(state, 'campaign.created', { campaignId: campaign.id }); });
    return campaign;
  }

  updateCampaignDraft(campaignId, input = {}) {
    const campaign = this.store.state.campaigns.find(item => item.id === campaignId);
    if (!campaign) throw new Error('Campanha nao encontrada.');
    if (campaign.status !== 'draft' || this.store.state.jobs.some(job => job.campaignId === campaignId)) {
      throw Object.assign(new Error('Somente um rascunho sem mensagens preparadas pode ser atualizado. As mensagens da fila preservam o texto revisado.'), { status: 409 });
    }
    const version = campaign.configurationVersion || 1;
    if (input.expectedConfigurationVersion !== version) throw Object.assign(new Error('Este rascunho foi alterado. Atualize a pagina antes de revisar.'), { status: 409 });
    const configuration = this.prepareCampaign(input);
    this.store.update(state => {
      // Explicit review replaces only an unused draft, never an existing queue.
      for (const field of ['modelId', 'modelName', 'modelVersion', 'modelType']) delete campaign[field];
      Object.assign(campaign, configuration, {
        configurationVersion: version + 1, routingCursor: 0, runtimeStatus: 'ready', nextDispatchAt: '', updatedAt: this.clock().toISOString()
      });
      audit(state, 'campaign.draft-updated', { campaignId, configurationVersion: campaign.configurationVersion });
    });
    return { ...campaign };
  }

  preparePendingCampaignReview(campaignId, input = {}) {
    const state = this.store.state;
    const campaign = state.campaigns.find(item => item.id === campaignId);
    if (!campaign) throw new Error('Campanha nao encontrada.');
    if (campaign.status !== 'paused') throw Object.assign(new Error('Pause a campanha antes de revisar as mensagens pendentes.'), { status: 409 });
    const version = campaign.configurationVersion || 1;
    if (input.expectedConfigurationVersion !== version) throw Object.assign(new Error('A campanha foi alterada. Atualize a pagina e gere uma nova revisao dos pendentes.'), { status: 409 });
    const campaignJobs = state.jobs.filter(job => job.campaignId === campaignId);
    if (campaignJobs.some(job => ['sending', 'unknown'].includes(job.status))) {
      throw Object.assign(new Error('Esta campanha tem um envio em andamento ou sem confirmacao. Confira o resultado antes de revisar os pendentes.'), { status: 409 });
    }
    const queued = campaignJobs.filter(job => job.status === 'queued');
    if (!queued.length) throw Object.assign(new Error('A campanha nao tem mensagens pendentes para revisar.'), { status: 409 });
    if (queued.some(job => Number(job.attempts || 0) !== 0 || job.startedAt || job.sentAt || job.providerMessageId)) {
      throw Object.assign(new Error('A revisao permite somente mensagens pendentes que nunca tiveram uma tentativa de envio.'), { status: 409 });
    }
    const configuration = this.prepareCampaign(input);
    if ((configuration.recipientPhonePolicy === 'all_three') !== (campaign.recipientPhonePolicy === 'all_three')) throw Object.assign(new Error('Para alterar a quantidade de telefones da fila, prepare um novo reenvio. A fila existente será preservada.'), { status: 409 });
    const suppressed = new Set(state.suppressedPhones);
    const leadsById = new Map(state.leads.map(lead => [lead.id, lead]));
    const queuedById = new Map(queued.map(job => [job.id, job]));
    const updates = queued.map(job => {
      const lead = leadsById.get(job.leadId);
      if (!lead || lead.contactPermission !== 'approved' || !lead.phones.includes(job.phone) || suppressed.has(job.phone)) {
        throw Object.assign(new Error('Um contato pendente perdeu a permissao ou teve seu telefone alterado. Confira os contatos antes de revisar a campanha.'), { status: 409 });
      }
      if (configuration.messageProfile === 'infraction_first_contact') assertInfractionLeadReady(lead);
      if (configuration.messageProfile === 'model' && lead.type !== configuration.modelType) throw new Error('O tipo de um contato pendente nao corresponde ao modelo selecionado.');
      const message = renderTemplate(configuration.template, lead, {
        senderName: configuration.senderName, companyName: configuration.companyName, strict: configuration.messageProfile === 'model'
      });
      return { jobId: job.id, leadId: lead.id, message, leadSnapshot: snapshotLead(lead), recipientConfiguration: recipientPhoneConfiguration(configuration.recipientPhonePolicy, job.phone, lead.phones) };
    });
    const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
    const oldTemplateHash = hash(campaign.template || '');
    const newTemplateHash = hash(configuration.template);
    const previous = Object.fromEntries(['modelId', 'modelName', 'modelVersion', 'minDelayMs', 'maxDelayMs', 'routingMode', 'instanceIds'].map(field => [field, campaign[field] ?? null]));
    previous.templateHash = oldTemplateHash;
    const changedMessages = updates.filter(update => queuedById.get(update.jobId).message !== update.message).length;
    const historical = campaignJobs.filter(job => job.status !== 'queued');
    const historicalCounts = {};
    for (const job of historical) historicalCounts[job.status] = (historicalCounts[job.status] || 0) + 1;
    const fingerprint = hash(JSON.stringify({
      campaignId, version, campaign,
      configuration,
      jobs: campaignJobs.map(job => ({ id: job.id, status: job.status, attempts: job.attempts || 0, messageHash: hash(job.message || ''), phoneHash: hash(job.phone || '') })),
      updates: updates.map(update => ({ jobId: update.jobId, leadId: update.leadId, messageHash: hash(update.message), leadSnapshot: update.leadSnapshot, recipientConfiguration: update.recipientConfiguration }))
    }));
    return {
      campaign, configuration, updates, fingerprint, oldTemplateHash, newTemplateHash,
      summary: {
        campaignId, configurationVersion: version, pendingCount: queued.length, changedMessages,
        unchangedMessages: queued.length - changedMessages, historicalCounts, previous,
        next: { ...configuration, templateHash: newTemplateHash },
        preview: { leadId: updates[0].leadId, message: updates[0].message, characterCount: updates[0].message.length }
      }
    };
  }

  pendingCampaignReviewToken(fingerprint, expiresAt) {
    const signature = crypto.createHmac('sha256', this.pendingReviewSecret).update(`${expiresAt}:${fingerprint}`).digest('hex');
    return `${expiresAt}.${signature}`;
  }

  previewPendingCampaign(campaignId, input = {}) {
    const plan = this.preparePendingCampaignReview(campaignId, input);
    const expiresAt = this.clock().getTime() + 5 * 60 * 1000;
    return { ...plan.summary, reviewToken: this.pendingCampaignReviewToken(plan.fingerprint, expiresAt), expiresAt: new Date(expiresAt).toISOString() };
  }

  updatePendingCampaign(campaignId, input = {}) {
    if (input.confirmed !== true) throw Object.assign(new Error('Confira a previa dos pendentes e confirme a revisao antes de aplicar.'), { status: 409 });
    const token = String(input.reviewToken || '');
    const expiry = Number(/^(\d{13})\.[a-f0-9]{64}$/.exec(token)?.[1]);
    if (!expiry || expiry <= this.clock().getTime()) throw Object.assign(new Error('A previa da revisao expirou. Gere uma nova previa antes de aplicar.'), { status: 409 });
    const plan = this.preparePendingCampaignReview(campaignId, input);
    const expected = this.pendingCampaignReviewToken(plan.fingerprint, expiry);
    if (token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
      throw Object.assign(new Error('Os pendentes ou a configuracao mudaram. Gere uma nova previa e confira antes de aplicar.'), { status: 409 });
    }
    const version = plan.summary.configurationVersion + 1;
    const at = this.clock().toISOString();
    this.store.update(state => {
      for (const field of ['modelId', 'modelName', 'modelVersion', 'modelType']) delete plan.campaign[field];
      Object.assign(plan.campaign, plan.configuration, {
        configurationVersion: version, status: 'paused', runtimeStatus: 'ready', updatedAt: at, pendingReviewedAt: at
      });
      const jobsById = new Map(state.jobs.map(job => [job.id, job]));
      for (const update of plan.updates) {
        const job = jobsById.get(update.jobId);
        for (const field of ['recipientPhones', 'recipientPhoneIndex', 'recipientPhoneAttempts', 'phoneAttemptCount', 'recipientPhonePolicy', 'recipientPhonePosition', 'recipientPhoneCount']) delete job[field];
        Object.assign(job, update.recipientConfiguration);
        Object.assign(job, {
          message: update.message, messageProfile: plan.configuration.messageProfile, leadSnapshot: update.leadSnapshot,
          configurationVersion: version, templateHash: plan.newTemplateHash, messageRevisedAt: at
        });
        for (const field of ['modelId', 'modelName', 'modelVersion', 'modelType']) {
          delete job[field];
          if (plan.configuration[field] !== undefined) job[field] = plan.configuration[field];
        }
      }
      audit(state, 'campaign.pending-reviewed', {
        campaignId, jobs: plan.updates.length, changedMessages: plan.summary.changedMessages,
        previousConfigurationVersion: plan.summary.configurationVersion, configurationVersion: version,
        previousModelId: plan.summary.previous.modelId, previousModelVersion: plan.summary.previous.modelVersion,
        modelId: plan.configuration.modelId || null, modelVersion: plan.configuration.modelVersion || null,
        previousTemplateHash: plan.oldTemplateHash, templateHash: plan.newTemplateHash
      });
    });
    return {
      ok: true, campaign: { ...plan.campaign }, updated: plan.updates.length, changedMessages: plan.summary.changedMessages,
      historicalUntouched: Object.values(plan.summary.historicalCounts).reduce((total, count) => total + count, 0)
    };
  }

  campaignResendCandidates(campaignId) {
    const state = this.store.state;
    const campaign = state.campaigns.find(item => item.id === campaignId);
    if (!campaign) throw new Error('Campanha nao encontrada.');
    if (!['paused', 'completed'].includes(campaign.status)) throw Object.assign(new Error('Pause a campanha antes de preparar um reenvio.'), { status: 409 });
    const jobs = state.jobs.filter(job => job.campaignId === campaignId);
    if (jobs.some(job => ['sending', 'unknown'].includes(job.status))) throw Object.assign(new Error('Confira os envios em andamento ou sem confirmacao antes de preparar um reenvio.'), { status: 409 });
    const leads = new Map(state.leads.map(lead => [lead.id, lead]));
    const recipients = jobs.filter(job => ['sent', 'failed'].includes(job.status)).map(job => {
      const lead = leads.get(job.leadId);
      let reason = '';
      if (!lead || lead.contactPermission !== 'approved') reason = 'Contato sem permissao de envio.';
      else if (!lead.phones.includes(job.phone)) reason = 'O telefone original foi alterado.';
      else if (state.suppressedPhones.includes(job.phone)) reason = 'Contato bloqueado para envios.';
      else if (state.jobs.some(other => other.sourceJobId === job.id && ['queued', 'sending', 'unknown'].includes(other.status))) reason = 'Ja existe um reenvio pendente para este contato.';
      return { jobId: job.id, name: lead?.name || job.leadSnapshot?.name || 'Contato indisponivel', phone: maskPhone(job.phone), status: job.status, eligible: !reason, reason };
    });
    return { campaignId, configurationVersion: campaign.configurationVersion || 1, recipients, pendingExcluded: jobs.filter(job => job.status === 'queued').length };
  }

  prepareCampaignResend(campaignId, input = {}) {
    const candidates = this.campaignResendCandidates(campaignId);
    if (input.expectedConfigurationVersion !== candidates.configurationVersion) throw Object.assign(new Error('A campanha mudou. Atualize a pagina e confira o reenvio novamente.'), { status: 409 });
    if (!Array.isArray(input.sourceJobIds) || !input.sourceJobIds.length || input.sourceJobIds.length > 1000 || new Set(input.sourceJobIds).size !== input.sourceJobIds.length) throw new Error('Selecione de 1 a 1000 destinatarios distintos para o reenvio.');
    if (!input.modelId || !Number.isInteger(input.modelVersion)) throw new Error('Escolha a versao atual de um modelo salvo para o reenvio.');
    const configuration = this.prepareCampaign(input);
    if (!configuration.senderName) throw new Error('Informe o nome do atendente.');
    if (configuration.routingMode === 'round_robin' && configuration.instanceIds.length < 2) throw new Error('O rodizio exige pelo menos duas linhas.');
    const state = this.store.state, hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const campaign = state.campaigns.find(item => item.id === campaignId);
    const selected = new Set(input.sourceJobIds), eligible = new Map(candidates.recipients.map(item => [item.jobId, item]));
    for (const jobId of selected) if (!eligible.get(jobId)?.eligible) throw Object.assign(new Error(eligible.get(jobId)?.reason || 'O destinatario nao pertence aos envios processados desta campanha.'), { status: 409 });
    const phones = new Set(), jobs = [];
    const relatedCampaigns = new Set([campaignId]);
    for (let changed = true; changed;) {
      changed = false;
      for (const item of state.campaigns) if (relatedCampaigns.has(item.sourceCampaignId) && !relatedCampaigns.has(item.id)) { relatedCampaigns.add(item.id); changed = true; }
    }
    for (const job of state.jobs.filter(job => selected.has(job.id))) {
      const lead = state.leads.find(item => item.id === job.leadId);
      if (lead.type !== configuration.modelType) throw new Error('O tipo do contato nao corresponde ao modelo selecionado.');
      const message = renderTemplate(configuration.template, lead, { senderName: configuration.senderName, companyName: configuration.companyName, strict: true });
      const all = configuration.recipientPhonePolicy === 'all_three';
      if (!all && job.status === 'sent' && message === job.message) throw Object.assign(new Error('A mensagem de um contato ja enviado continua igual. Escolha o modelo corrigido ou desmarque esse contato.'), { status: 409 });
      if (!all && state.jobs.some(other => other.sourceJobId === job.id && other.message === message && ['queued', 'sending', 'unknown', 'sent'].includes(other.status))) throw Object.assign(new Error('Esta mensagem corrigida ja foi preparada ou enviada para um dos contatos.'), { status: 409 });
      for (const phone of all ? recipientPhoneCandidates(lead.phones) : [job.phone]) {
        const peer = phonePeerKey(phone);
        if ((state.suppressedPhones || []).some(value => phonePeerKey(value) === peer)) continue;
        if (phones.has(peer)) { if (!all) throw new Error('Selecione apenas um envio original por telefone.'); continue; }
        // A known success or an uncertain/in-flight send is never repeated by
        // expanding the recipient list. Queued fallback candidates are reserved.
        if (all && state.jobs.some(other => relatedCampaigns.has(other.campaignId) && other.message === message && ['queued', 'sending', 'unknown', 'sent', 'delivered', 'read'].includes(other.status) &&
          (phonePeerKey(other.phone) === peer || (other.status === 'queued' && (other.recipientPhones || []).slice(Number(other.recipientPhoneIndex || 0)).some(value => phonePeerKey(value) === peer))))) continue;
        phones.add(peer);
        jobs.push({ sourceJobId: job.id, leadId: lead.id, leadSnapshot: snapshotLead(lead), phone, message, sourceStatus: job.status, sourceMessageHash: hash(job.message), recipientConfiguration: recipientPhoneConfiguration(configuration.recipientPhonePolicy, phone, lead.phones) });
      }
    }
    if (!jobs.length) throw Object.assign(new Error('Nenhum telefone novo disponível: confira os envios já confirmados, pendentes ou sem confirmação.'), { status: 409 });
    const lines = state.instances.filter(line => configuration.instanceIds.includes(line.id)).map(line => Object.fromEntries(['id', 'name', 'role', 'enabled', 'operationalMode', 'deletedAt'].map(field => [field, line[field] ?? null])));
    if (lines.some(line => line.enabled === false || line.operationalMode === 'paused')) throw new Error('Escolha somente linhas habilitadas para o reenvio.');
    const fingerprint = hash({ purpose: 'campaign-resend', campaign, configuration, jobs, lines });
    return { configuration, jobs, fingerprint, summary: { campaignId, count: jobs.length, pendingExcluded: candidates.pendingExcluded, next: configuration, recipients: jobs.map(job => ({ jobId: job.sourceJobId, name: job.leadSnapshot.name, phone: maskPhone(job.phone), recipientPhoneCount: job.recipientConfiguration.recipientPhoneCount || job.recipientConfiguration.recipientPhones?.length || 1, status: job.sourceStatus, message: job.message })) } };
  }

  previewCampaignResend(campaignId, input = {}) {
    const plan = this.prepareCampaignResend(campaignId, input);
    const expiresAt = this.clock().getTime() + 5 * 60 * 1000;
    return { ...plan.summary, expiresAt: new Date(expiresAt).toISOString(), reviewToken: this.pendingCampaignReviewToken(plan.fingerprint, expiresAt) };
  }

  createCampaignResend(campaignId, input = {}) {
    const conflict = message => Object.assign(new Error(message), { status: 409 });
    if (input.confirmed !== true) throw conflict('Confira os destinatarios e a mensagem antes de confirmar o reenvio.');
    const token = String(input.reviewToken || '');
    const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const { reviewToken, confirmed, ...request } = input;
    const tokenHash = hash(token), requestHash = hash({ campaignId, request });
    const existing = this.store.state.campaigns.find(item => item.resendReviewHash === tokenHash);
    if (existing) {
      if (existing.resendRequestHash !== requestHash) throw conflict('A confirmacao nao corresponde a previa original.');
      return { ok: true, campaign: { ...existing }, created: this.store.state.jobs.filter(job => job.campaignId === existing.id).length, alreadyCreated: true };
    }
    const expiry = Number(/^(\d{13})\.[a-f0-9]{64}$/.exec(token)?.[1]);
    if (!expiry || expiry <= this.clock().getTime()) throw conflict('A previa expirou. Confira o reenvio novamente.');
    const plan = this.prepareCampaignResend(campaignId, input);
    const expected = this.pendingCampaignReviewToken(plan.fingerprint, expiry);
    if (token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) throw conflict('Os contatos, o modelo ou a configuracao mudaram. Confira o reenvio novamente.');
    const at = this.clock().toISOString();
    const campaign = { id: id(), ...plan.configuration, sourceCampaignId: campaignId, resendReviewHash: tokenHash, resendRequestHash: requestHash, configurationVersion: 1, routingCursor: 0, status: 'paused', runtimeStatus: 'ready', createdAt: at, nextDispatchAt: '' };
    const jobs = plan.jobs.map(job => ({ id: id(), idempotencyKey: `${campaign.id}:${job.leadId}:${job.phone}`, campaignId: campaign.id, sourceJobId: job.sourceJobId, leadId: job.leadId, leadSnapshot: job.leadSnapshot, ...job.recipientConfiguration, phone: job.phone, message: job.message, messageProfile: 'model', modelId: campaign.modelId, modelVersion: campaign.modelVersion, configurationVersion: 1, status: 'queued', attempts: 0, createdAt: at, availableAt: at }));
    this.store.update(state => {
      state.campaigns.push(campaign); state.jobs.push(...jobs);
      audit(state, 'campaign.resend-prepared', { campaignId: campaign.id, sourceCampaignId: campaignId, jobs: jobs.length, modelId: campaign.modelId, modelVersion: campaign.modelVersion });
    });
    return { ok: true, campaign: { ...campaign }, created: jobs.length, alreadyCreated: false };
  }

  prepareCampaignDeletion(campaignId, input = {}, actorId = 'root') {
    const campaign = this.store.state.campaigns.find(item => item.id === campaignId);
    if (!campaign) throw new Error('Campanha nao encontrada.');
    if (campaign.deletedAt || !['draft', 'paused', 'completed'].includes(campaign.status)) throw Object.assign(new Error('Pause a campanha antes de excluir. Uma campanha excluida nao pode ser alterada.'), { status: 409 });
    if (input.expectedConfigurationVersion !== (campaign.configurationVersion || 1)) throw Object.assign(new Error('A campanha mudou. Atualize a pagina antes de excluir.'), { status: 409 });
    const jobs = this.store.state.jobs.filter(job => job.campaignId === campaignId);
    if (jobs.some(job => ['sending', 'unknown'].includes(job.status))) throw Object.assign(new Error('Ha um envio em andamento ou sem confirmacao. Confira o resultado antes de excluir a campanha.'), { status: 409 });
    const pending = jobs.filter(job => job.status === 'queued').length;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ purpose: 'campaign-deletion', actorId, campaign, jobs })).digest('hex');
    return { campaign, fingerprint, summary: { campaignId, name: campaign.name, configurationVersion: campaign.configurationVersion || 1, pendingToCancel: pending, historicalPreserved: jobs.length - pending, contactsPreserved: true, modelsPreserved: true } };
  }

  previewCampaignDeletion(campaignId, input = {}, actorId = 'root') {
    const plan = this.prepareCampaignDeletion(campaignId, input, actorId);
    const expiresAt = this.clock().getTime() + 300000;
    return { ...plan.summary, expiresAt: new Date(expiresAt).toISOString(), reviewToken: this.pendingCampaignReviewToken(plan.fingerprint, expiresAt) };
  }

  deleteCampaign(campaignId, input = {}, actorId = 'root') {
    const conflict = message => Object.assign(new Error(message), { status: 409 });
    if (input.confirmed !== true) throw conflict('Confira as quantidades e confirme a exclusao da campanha.');
    const existing = this.store.state.campaigns.find(item => item.id === campaignId);
    if (!existing) throw new Error('Campanha nao encontrada.');
    if (existing.deletedAt) return { ok: true, alreadyDeleted: true, campaignId, ...existing.deletionSummary };
    const token = String(input.reviewToken || ''), expiry = Number(/^(\d{13})\.[a-f0-9]{64}$/.exec(token)?.[1]);
    if (!expiry || expiry <= this.clock().getTime()) throw conflict('A previa expirou. Confira a exclusao novamente.');
    const plan = this.prepareCampaignDeletion(campaignId, input, actorId), expected = this.pendingCampaignReviewToken(plan.fingerprint, expiry);
    if (token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) throw conflict('A campanha ou a fila mudou. Confira a exclusao novamente.');
    const at = this.clock().toISOString();
    const summary = { pendingCancelled: plan.summary.pendingToCancel, historicalPreserved: plan.summary.historicalPreserved, contactsPreserved: true, modelsPreserved: true };
    this.store.update(state => {
      for (const job of state.jobs) if (job.campaignId === campaignId && job.status === 'queued') Object.assign(job, { status: 'cancelled', cancelledAt: at, error: 'Campanha excluida pelo administrador.' });
      Object.assign(plan.campaign, { status: 'archived', runtimeStatus: 'archived', deletedAt: at, updatedAt: at, configurationVersion: (plan.campaign.configurationVersion || 1) + 1, deletionSummary: summary });
      audit(state, 'campaign.deleted', { campaignId, actorId, ...summary });
    });
    return { ok: true, alreadyDeleted: false, campaignId, ...summary };
  }

  activateCampaign(campaignId, leadIds, expectedConfigurationVersion = undefined) {
    const state = this.store.state;
    const campaign = state.campaigns.find(item => item.id === campaignId);
    if (!campaign) throw new Error('Campanha nao encontrada.');
    if (campaign.deletedAt) throw Object.assign(new Error('Campanha excluida. Prepare uma nova campanha para novos envios.'), { status: 409 });
    if (campaign.sourceCampaignId) throw Object.assign(new Error('O reenvio ja tem destinatarios conferidos. Use Iniciar reenvio, sem adicionar outros contatos.'), { status: 409 });
    if (expectedConfigurationVersion !== undefined && expectedConfigurationVersion !== (campaign.configurationVersion || 1)) {
      throw Object.assign(new Error('A configuracao da campanha foi alterada. Atualize a pagina e confira o texto, as linhas e os intervalos antes de ativar.'), { status: 409 });
    }
    if (campaign.status === 'draft' && campaign.modelId) {
      const model = state.messageModels.find(item => item.id === campaign.modelId);
      if (!model || model.version !== campaign.modelVersion || model.template !== campaign.template || model.type !== campaign.modelType) {
        throw Object.assign(new Error('O modelo deste rascunho foi alterado ou excluido. Atualize o rascunho com a configuracao revisada antes de ativar.'), { status: 409 });
      }
    }
    if (campaign.instanceIds.some(instanceId => !state.instances.some(instance => instance.id === instanceId && !instance.deletedAt))) throw new Error('A campanha utiliza uma linha excluída. Prepare uma nova campanha com linhas disponíveis.');
    if (!Array.isArray(leadIds) || !leadIds.length) throw new Error('Selecione ao menos um lead.');
    const selected = new Set(leadIds);
    const knownLeads = new Set(state.leads.map(lead => lead.id));
    if (leadIds.some(leadId => !knownLeads.has(leadId))) throw new Error('Lead nao encontrado.');
    const existingKeys = new Set(state.jobs.map(job => job.idempotencyKey));
    const existingPhones = new Set(state.jobs.filter(job => job.campaignId === campaign.id).map(job => phonePeerKey(job.phone)));
    const suppressed = new Set(state.suppressedPhones.map(phonePeerKey));
    const jobs = [];
    const preparedAt = this.clock().toISOString();
    for (const lead of state.leads) {
      if (!selected.has(lead.id) || lead.contactPermission !== 'approved') continue;
      if (campaign.messageProfile === 'infraction_first_contact') {
        try { assertInfractionLeadReady(lead); } catch { continue; }
      }
      if (campaign.messageProfile === 'model' && lead.type !== campaign.modelType) throw new Error('O tipo do contato nao corresponde ao modelo da campanha.');
      for (const phone of campaign.recipientPhonePolicy === 'all_three' ? recipientPhoneCandidates(lead.phones) : lead.phones.slice(0, 1)) {
        if (!phone || suppressed.has(phonePeerKey(phone))) continue;
        const key = campaign.id + ':' + lead.id + ':' + phone;
        if (existingKeys.has(key) || existingPhones.has(phonePeerKey(phone))) continue;
        const message = renderTemplate(campaign.template, lead, { senderName: campaign.senderName, companyName: campaign.companyName, strict: campaign.messageProfile === 'model' });
        const temperatureEvent = this.temperatureService?.evaluate(lead);
        const leadSnapshot = snapshotLead(lead);
        if (temperatureEvent) leadSnapshot.temperature = temperatureEvent.temperature;
        jobs.push({ id: id(), idempotencyKey: key, campaignId: campaign.id, leadId: lead.id, leadSnapshot, ...(temperatureEvent ? { temperature: temperatureEvent.temperature, temperatureEvent } : {}), ...recipientPhoneConfiguration(campaign.recipientPhonePolicy, phone, lead.phones), phone, message, messageProfile: campaign.messageProfile, status: 'queued', attempts: 0, availableAt: preparedAt, createdAt: preparedAt });
        existingKeys.add(key); existingPhones.add(phonePeerKey(phone));
      }
    }
    if (!jobs.length) throw new Error('Nenhum lead aprovado e inedito foi selecionado.');
    this.store.update(current => {
      current.jobs.push(...jobs);
      for (const job of jobs) if (job.temperatureEvent) {
        const lead = current.leads.find(item => item.id === job.leadId);
        const previous = lead.temperature || 'unclassified';
        lead.temperature = job.temperature; lead.temperatureUpdatedAt = job.temperatureEvent.classifiedAt;
        current.temperatureHistory ||= [];
        current.temperatureHistory.push({ id: id(), leadId: job.leadId, jobId: job.id, campaignId, previous, ...job.temperatureEvent });
      }
      campaign.status = 'active'; campaign.activatedAt = nowIso();
      delete campaign.completedAt; delete campaign.completionStatus;
      audit(current, 'campaign.activated', { campaignId, jobs: jobs.length });
    });
    return { created: jobs.length };
  }

  pauseCampaign(campaignId) {
    let result;
    this.store.update((state) => {
      const campaign = state.campaigns.find((item) => item.id === campaignId);
      if (!campaign) throw new Error('Campanha nao encontrada.');
      if (!['active', 'paused'].includes(campaign.status)) throw Object.assign(new Error('Somente uma campanha ativa pode ser pausada.'), { status: 409 });
      campaign.status = 'paused'; campaign.pausedAt = this.clock().toISOString();
      audit(state, 'campaign.paused', { campaignId }); result = { ...campaign };
    });
    return result;
  }

  resumeCampaign(campaignId, expectedConfigurationVersion = undefined, acknowledgeFrozenModel = false) {
    let result;
    this.store.update(state => {
      const campaign = state.campaigns.find(item => item.id === campaignId);
      if (!campaign) throw new Error('Campanha nao encontrada.');
      if (campaign.status !== 'paused') throw Object.assign(new Error('Somente uma campanha pausada pode ser retomada.'), { status: 409 });
      if (expectedConfigurationVersion !== undefined && expectedConfigurationVersion !== (campaign.configurationVersion || 1)) {
        throw Object.assign(new Error('A configuracao da campanha foi alterada. Atualize a pagina e confira os pendentes antes de retomar.'), { status: 409 });
      }
      const queued = state.jobs.filter(job => job.campaignId === campaignId && job.status === 'queued').length;
      if (!queued) throw Object.assign(new Error('Esta campanha nao possui mensagens pendentes para retomar.'), { status: 409 });
      if (campaign.modelId) {
        const model = state.messageModels.find(item => item.id === campaign.modelId);
        const staleModel = !model || model.version !== campaign.modelVersion || model.template !== campaign.template || model.type !== campaign.modelType;
        if (staleModel && acknowledgeFrozenModel !== true) {
          throw Object.assign(new Error('Os pendentes usam uma versao anterior do modelo. Revise os pendentes com o texto atual antes de retomar, ou confirme explicitamente o texto antigo congelado.'), { status: 409 });
        }
        if (staleModel) audit(state, 'campaign.frozen-model-acknowledged', { campaignId, modelId: campaign.modelId, modelVersion: campaign.modelVersion, configurationVersion: campaign.configurationVersion || 1 });
      }
      campaign.status = 'active'; campaign.runtimeStatus = 'ready'; campaign.resumedAt = this.clock().toISOString();
      audit(state, 'campaign.resumed', { campaignId, queued });
      result = { campaign: { ...campaign }, queued };
    });
    return result;
  }

  setCampaignRouting(campaignId, input = {}) {
    let result;
    this.store.update((state) => {
      const campaign = state.campaigns.find((item) => item.id === campaignId);
      if (!campaign) throw new Error('Campanha nao encontrada.');
      if (campaign.deletedAt) throw Object.assign(new Error('Campanha excluida nao pode ser alterada.'), { status: 409 });
      const primaryInstanceId = input.primaryInstanceId || campaign.primaryInstanceId || campaign.instanceIds[0];
      const fallbackInstanceIds = [...new Set(Array.isArray(input.fallbackInstanceIds) ? input.fallbackInstanceIds : (campaign.fallbackInstanceIds || []))];
      const allIds = [primaryInstanceId, ...fallbackInstanceIds];
      if (allIds.some((value) => !state.instances.some((instance) => instance.id === value && !instance.deletedAt))) throw new Error('Instancia desconhecida.');
      if (allIds.some(value => (state.instances.find(instance => instance.id === value).role || 'dispatch') !== 'dispatch')) throw new Error('Linhas de atendimento e suporte nao participam de campanhas.');
      if (fallbackInstanceIds.includes(primaryInstanceId)) throw new Error('A linha principal nao pode ser contingencia.');
      const failoverMode = input.failoverMode || campaign.failoverMode || 'manual';
      if (!['manual', 'automatic'].includes(failoverMode)) throw new Error('Modo de failover invalido.');
      campaign.primaryInstanceId = primaryInstanceId;
      campaign.fallbackInstanceIds = fallbackInstanceIds;
      campaign.instanceIds = allIds;
      campaign.failoverMode = failoverMode;
      if (input.routingMode !== undefined) {
        if (!['primary', 'round_robin'].includes(input.routingMode)) throw new Error('Modo de distribuicao invalido.');
        campaign.routingMode = input.routingMode;
      }
      campaign.runtimeStatus = 'ready';
      campaign.routingUpdatedAt = nowIso();
      campaign.configurationVersion = (campaign.configurationVersion || 1) + 1;
      audit(state, 'campaign.routing-configured', { campaignId, failoverMode, primaryInstanceId, fallbackCount: fallbackInstanceIds.length });
      result = { ...campaign };
    });
    return result;
  }

  chooseInstance(campaign, current = this.clock()) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(current);
    const primaryId = campaign.primaryInstanceId || campaign.instanceIds[0];
    const fallbackIds = campaign.fallbackInstanceIds || campaign.instanceIds.filter((value) => value !== primaryId);
    const orderedIds = [primaryId, ...fallbackIds];
    const candidates = orderedIds.map((instanceId) => this.store.state.instances.find((item) => item.id === instanceId)).filter(Boolean);
    for (const item of candidates) if (item.sentDay !== day) { item.sentDay = day; item.sentToday = 0; }
    // The same line may belong to several campaigns. Its cooldown must survive
    // switching campaigns and restarting the worker.
    const available = (item) => healthy(item) && item.sentToday < item.dailyLimit
      && (!item.nextDispatchAt || new Date(item.nextDispatchAt).getTime() <= current.getTime())
      && (!item.lastUsedAt || new Date(item.lastUsedAt).getTime() + campaign.minDelayMs <= current.getTime());
    if (campaign.routingMode === 'round_robin') {
      const start = Number(campaign.routingCursor || 0) % candidates.length;
      for (let offset = 0; offset < candidates.length; offset++) {
        const index = (start + offset) % candidates.length;
        if (available(candidates[index])) return { instance: candidates[index], usedFallback: false, nextCursor: (index + 1) % candidates.length };
      }
      return undefined;
    }
    if (available(candidates[0])) return { instance: candidates[0], usedFallback: false };
    if ((campaign.failoverMode || 'manual') !== 'automatic') return undefined;
    const fallback = candidates.slice(1).find(available);
    return fallback ? { instance: fallback, usedFallback: true } : undefined;
  }

  async tick() {
    if (this.processing || !this.dispatchEnabled) return false;
    this.processing = true;
    try {
      const current = this.clock();
      let due; let campaign; let route; let stateChanged = false; let jobsBlocked = false;
      const campaignById = new Map(this.store.state.campaigns.map(item => [item.id, item]));
      const leadById = new Map(this.store.state.leads.map(item => [item.id, item]));
      const unavailableCampaigns = new Set();
      const suppressedPhones = new Set(this.store.state.suppressedPhones);
      for (const job of this.store.state.jobs) {
        if (job.status !== 'queued' || new Date(job.availableAt).getTime() > current.getTime()) continue;
        if (unavailableCampaigns.has(job.campaignId)) continue;
        const candidate = campaignById.get(job.campaignId);
        if (!candidate || candidate.status !== 'active' || (candidate.nextDispatchAt && new Date(candidate.nextDispatchAt).getTime() > current.getTime())) continue;
        if (!isWithinDeliverySchedule(current, candidate.deliverySchedule || { enabled: false })) {
          if (candidate.runtimeStatus !== 'waiting_schedule') {
            candidate.runtimeStatus = 'waiting_schedule';
            audit(this.store.state, 'campaign.waiting-schedule', { campaignId: candidate.id });
            stateChanged = true;
          }
          unavailableCampaigns.add(candidate.id);
          continue;
        }
        const lead = leadById.get(job.leadId);
        if (!lead || lead.contactPermission !== 'approved' || !lead.phones.includes(job.phone) || suppressedPhones.has(job.phone)) {
          job.status = 'blocked'; job.error = 'Lead sem permissao vigente ou telefone alterado.';
          stateChanged = true; jobsBlocked = true; continue;
        }
        const selectedRoute = this.chooseInstance(candidate, current);
        if (!selectedRoute) {
          if (candidate.runtimeStatus !== 'waiting_instance') {
            candidate.runtimeStatus = 'waiting_instance'; candidate.lastRoutingIssueAt = current.toISOString();
            audit(this.store.state, 'campaign.waiting-instance', { campaignId: candidate.id, failoverMode: candidate.failoverMode || 'manual' });
            stateChanged = true;
          }
          unavailableCampaigns.add(candidate.id);
          // An offline/cooling-down line must not block unrelated campaigns.
          continue;
        }
        due = job; campaign = candidate; route = selectedRoute; break;
      }
      if (completeFinishedCampaigns(this.store.state, current.toISOString())) stateChanged = true;
      if (stateChanged) this.store.save();
      if (!due || !campaign) return jobsBlocked;
      const { instance, usedFallback } = route;
      const delay = campaign.minDelayMs + Math.floor(Math.random() * (campaign.maxDelayMs - campaign.minDelayMs + 1));
      const lead = this.store.state.leads.find(item => item.id === due.leadId);
      const message = due.message || renderTemplate(campaign.template, lead, { senderName: campaign.senderName, companyName: campaign.companyName, strict: campaign.messageProfile === 'model' });
      const reservedDay = instance.sentDay;
      // Persist the reservation before calling the provider. An uncertain send
      // consumes one daily slot, because it may already have reached WhatsApp.
      this.store.update(() => {
        campaign.runtimeStatus = usedFallback ? 'using_fallback' : 'ready';
        due.status = 'sending'; due.instanceId = instance.id; due.instanceName = instance.name;
        due.senderPhone = clean(instance.phoneNumber, 30); due.leadSnapshot ||= snapshotLead(lead);
        due.attempts += 1; due.startedAt = current.toISOString();
        if (due.recipientPhones) due.phoneAttemptCount = Number(due.phoneAttemptCount || 0) + 1;
        instance.sentToday += 1;
        // An uncertain result can already have reached WhatsApp. Reserve the
        // next turn durably as well, so a timeout or restart cannot pin the
        // following lead to the same line.
        if (route.nextCursor !== undefined) campaign.routingCursor = route.nextCursor;
        instance.nextDispatchAt = campaign.nextDispatchAt = new Date(current.getTime() + delay).toISOString();
      });
      let response; let failure;
      try { response = await this.evolution.sendText(instance.name, due.phone, message); }
      catch (error) { failure = error; }
      // A concurrent request may have rolled back JsonStore.state while the
      // provider was pending. Resolve live objects instead of stale references.
      this.store.update(state => {
        const job = state.jobs.find(item => item.id === due.id);
        const activeCampaign = state.campaigns.find(item => item.id === campaign.id);
        const activeLine = state.instances.find(item => item.id === instance.id);
        if (!job || !activeCampaign || !activeLine) throw new Error('Estado do envio nao encontrado para confirmacao.');
        const completedAt = this.clock();
        activeLine.nextDispatchAt = activeCampaign.nextDispatchAt = new Date(completedAt.getTime() + delay).toISOString();
        if (job.recipientPhones) {
          job.recipientPhoneAttempts ||= [];
          job.recipientPhoneAttempts.push({ phone: job.phone, instanceName: activeLine.name, senderPhone: job.senderPhone || '', startedAt: job.startedAt, completedAt: completedAt.toISOString(), status: !failure ? 'sent' : failure.recipientRejected === true ? 'recipient_rejected' : failure.permanent ? 'failed' : failure.status === 429 ? 'rate_limited' : 'unknown' });
        }
        if (!failure) {
          delete job.error;delete job.failureCode;
          job.status = 'sent'; job.sentAt = completedAt.toISOString(); job.providerMessageId = clean(response?.key?.id || response?.messageId, 200);
          activeLine.lastUsedAt = completedAt.toISOString();
          audit(state, 'message.sent', { jobId: job.id, campaignId: activeCampaign.id, instance: activeLine.name });
          if (usedFallback) audit(state, 'campaign.failover-used', { campaignId: activeCampaign.id, instance: activeLine.name });
        } else {
          job.error = clean(failure.message, 500);
          const rejected = failure.permanent || failure.status === 429;
          if (rejected && activeLine.sentDay === reservedDay) activeLine.sentToday = Math.max(0, activeLine.sentToday - 1);
          if (failure.permanent) {
            job.status = 'failed';
            if (failure.recipientRejected === true) {
              job.failureCode = 'recipient_not_on_whatsapp';job.error = 'O WhatsApp não reconheceu este telefone do destinatário.';
              const nextPhone = nextRecipientPhone(job, state);
              if (nextPhone) {
                job.phone = nextPhone;job.recipientPhoneIndex = job.recipientPhones.indexOf(nextPhone);job.phoneAttemptCount = 0;
                job.status = 'queued';job.availableAt = activeCampaign.nextDispatchAt;
                for (const field of ['instanceId','instanceName','senderPhone','startedAt','deliveryStatus','deliveryUpdatedAt','providerMessageId','sentAt','failureCode','error']) delete job[field];
                audit(state, 'message.recipient-next-phone', { jobId: job.id, campaignId: activeCampaign.id, phonePosition: job.recipientPhoneIndex + 1 });
              }
            }
          }
          else if (failure.status === 429 && (job.recipientPhones ? job.phoneAttemptCount : job.attempts) < 3) { job.status = 'queued'; job.availableAt = new Date(completedAt.getTime() + (30000 * (2 ** ((job.recipientPhones ? job.phoneAttemptCount : job.attempts) - 1)))).toISOString(); }
          else { job.status = rejected ? 'failed' : 'unknown'; job.error = rejected ? job.error : 'Nao foi possivel confirmar o envio. Confira no WhatsApp antes de repetir.'; }
          audit(state, 'message.failed', { jobId: job.id, permanent: Boolean(failure.permanent), status: job.status });
        }
        completeFinishedCampaigns(state, completedAt.toISOString());
      });
      return true;
    } finally { this.processing = false; }
  }

  recordWebhook(raw, event) {
    const eventId = crypto.createHash('sha256').update(raw).digest('hex');
    if (this.store.state.webhookEvents.some((item) => item.id === eventId)) return { duplicate: true };
    let optOut = null;
    this.store.update((state) => {
      state.webhookEvents.unshift({ id: eventId, at: nowIso(), event: clean(event?.event, 100), instance: clean(event?.instance, 100) });
      state.webhookEvents = state.webhookEvents.slice(0, 5000);
      audit(state, 'webhook.received', { eventId, event: clean(event?.event, 100) });
      const eventName = String(event?.event || '').toLowerCase().replaceAll('_', '.');
      if (eventName === 'connection.update') {
        const line = state.instances.find(item => item.name === event.instance && !item.deletedAt);
        const connectionState = event.data?.state;
        if (line && !this.instanceDisconnects.has(line.name) && !this.instanceDeletes.has(line.name) && ['open', 'connected', 'close', 'connecting'].includes(connectionState)) {
          line.state = connectionState; line.lastHealthAt = nowIso();
          const phone = uniquePhones([String(event.data?.ownerJid || event.data?.number || '').split('@')[0].split(':')[0]])[0];
          if (phone && ['open', 'connected'].includes(connectionState)) line.phoneNumber = phone;
          this.instanceRefreshAt = 0;
        }
      }
      if (eventName === 'messages.update') {
        const statuses = { 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read', SERVER_ACK: 'sent', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read' };
        const rank = { sent: 1, delivered: 2, read: 3 };
        for (const item of (Array.isArray(event.data) ? event.data : [event.data])) {
          const externalId = item?.key?.id || item?.keyId;
          const status = statuses[item?.update?.status ?? item?.status];
          if (!externalId || !status) continue;
          for (const job of state.jobs) if (job.providerMessageId === externalId && state.instances.find(line => line.id === job.instanceId)?.name === event.instance && (!job.deliveryStatus || rank[status] > rank[job.deliveryStatus])) { job.deliveryStatus = status; job.deliveryUpdatedAt = nowIso(); }
        }
      }
      const inbound = normalizeInboundEvent(event);
      if (inbound && isOptOutMessage(inbound.body)) {
        if (!state.suppressedPhones.includes(inbound.phone)) state.suppressedPhones.push(inbound.phone);
        let leadsBlocked = 0; let jobsCancelled = 0;
        for (const lead of state.leads) {
          if (!lead.phones.some(phone => phonePeerKey(phone) === phonePeerKey(inbound.phone))) continue;
          for (const phone of lead.phones) if (phonePeerKey(phone) === phonePeerKey(inbound.phone) && !state.suppressedPhones.includes(phone)) state.suppressedPhones.push(phone);
          lead.contactPermission = 'blocked'; lead.permissionReason = 'Descadastro solicitado pelo WhatsApp.'; lead.optOutAt = nowIso();
          leadsBlocked += 1;
          for (const job of state.jobs) if (job.leadId === lead.id && job.status === 'queued') { job.status = 'cancelled'; job.error = 'Descadastro solicitado antes do envio.'; jobsCancelled += 1; }
        }
        optOut = { phone: maskPhone(inbound.phone), leadsBlocked, jobsCancelled };
        audit(state, 'contact.opted-out', { phone: maskPhone(inbound.phone), leadsBlocked, jobsCancelled });
        if (jobsCancelled) completeFinishedCampaigns(state, this.clock().toISOString());
      }
    });
    return { duplicate: false, optOut };
  }
}
