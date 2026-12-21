import crypto from 'node:crypto';
import { normalizeBrazilianMobile, phonePeerKey, directMessagePhone } from '../domain/phone.js';
import { isOptOutMessage } from '../domain/inbound.js';
import { decodeAudio, decodeAttachment, safeFileName } from './attendance-media.js';
import { tombstoneKeys } from './retention-service.js';
import { sameConversationPeer, peerMessages } from '../domain/conversation-peer.js';

const roles = ['dispatch', 'attendance', 'support'];
const stamp = () => new Date().toISOString();
const fail = message => { throw new Error(message); };
const invalidPage = message => { throw Object.assign(new Error(message), { status: 400 }); };
const pageInteger = (raw, fallback, maximum) => {
  const value = raw === undefined ? fallback : raw;
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !/^\d+$/.test(value.trim()))) invalidPage('Página ou quantidade de mensagens inválida.');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) invalidPage('Página ou quantidade de mensagens inválida.');
  return number;
};
const messagePageQuery = (query = {}) => {
  if (!query || typeof query !== 'object' || Array.isArray(query)) invalidPage('Filtros de histórico inválidos.');
  const limit = pageInteger(query.limit, 50, 200);
  const before = query.before === undefined ? '' : query.before;
  if (typeof before !== 'string' || before.length > 200 || before.trim() !== before || /[\u0000-\u001f\u007f]/.test(before)) invalidPage('Cursor de mensagem inválido.');
  return { limit, before };
};
const originalTime = data => {
  const value = data?.messageTimestamp?.low ?? data?.messageTimestamp ?? data?.timestamp;
  const numeric = typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value || '')) ? Number(value) : NaN;
  const date = Number.isFinite(numeric) ? new Date(numeric < 1e12 ? numeric * 1000 : numeric) : new Date(value || NaN);
  return Number.isFinite(date.getTime()) && date.getTime() > 0 && date.getTime() <= Date.now() + 5 * 60000 ? date.toISOString() : stamp();
};
const replied = (c, receipts = [], lastCampaignAt = 0) => {
  let campaignAt = lastCampaignAt;
  for (const message of c.messages) if (message.jobId && message.direction === 'outbound') campaignAt = Math.max(campaignAt, Date.parse(message.originalAt || message.at) || 0);
  return c.messages.some(m => m.direction === 'inbound' && (Date.parse(m.originalAt || m.at) || 0) >= campaignAt) || receipts.some(m => m.instance === c.instance && phonePeerKey(m.phone) === phonePeerKey(c.phone) && (Date.parse(m.originalAt) || 0) >= campaignAt);
};
const responseLookup = state => {
  const receiptsByPeer = new Map(); const latestByPeer = new Map();
  const peerKey = (instance, phone) => `${instance}\0${phonePeerKey(phone)}`;
  for (const receipt of state.responseReceipts || []) {
    const key = peerKey(receipt.instance, receipt.phone);
    if (!receiptsByPeer.has(key)) receiptsByPeer.set(key, []);
    receiptsByPeer.get(key).push(receipt);
  }
  for (const conversation of state.attendance?.conversations || []) for (const message of conversation.messages || []) {
    if (message.direction !== 'inbound') continue;
    const key = peerKey(conversation.instance, conversation.phone);
    if (!receiptsByPeer.has(key)) receiptsByPeer.set(key, []);
    receiptsByPeer.get(key).push({ instance: conversation.instance, phone: conversation.phone, originalAt: message.originalAt || message.at });
  }
  const lines = new Map(state.instances.map(line => [line.id, line.name]));
  for (const job of state.jobs || []) if (['sent', 'delivered', 'read'].includes(job.status)) {
    const key = peerKey(job.instanceName || lines.get(job.instanceId) || '', job.phone);
    latestByPeer.set(key, Math.max(latestByPeer.get(key) || 0, Date.parse(job.sentAt) || 0));
  }
  return conversation => {
    const key = peerKey(conversation.instance, conversation.phone);
    return replied(conversation, receiptsByPeer.get(key) || [], latestByPeer.get(key) || 0);
  };
};
const conversationSummary = (c, hasReplied) => {
  const responded = hasReplied(c);
  const last = c.messages.at(-1);
    return { id: c.id, instance: c.instance, phone: c.phone, name: c.name, unread: c.unread, updatedAt: c.updatedAt, historyRevision: c.historyRevision || 0, responded, lastReturn: responded ? 'Respondeu' : 'Sem resposta', lastMessageAt: last?.originalAt || last?.at || '', lastMessage: last?.text || (last?.type === 'audio' ? 'Áudio' : last?.fileName || '') };
};
const publicMessagePage = ({ conversation, messages, messagePagination, responded, historyRevision }) => {
  const { messages: _history, ...metadata } = conversation;
  return structuredClone({ ...metadata, ...(historyRevision === undefined ? {} : { historyRevision }), responded, lastReturn: responded ? 'Respondeu' : 'Sem resposta', messages, messagePagination });
};

export class AttendanceService {
  constructor({ store, evolution, attendanceEnabled = false }) {
    this.store = store;
    this.evolution = evolution;
    this.attendanceEnabled = attendanceEnabled;
    const state = store.state;
    state.attendance ||= { conversations: [], settings: { autoReplyEnabled: false, autoReplyText: '', cooldownHours: 24 } };
    for (const c of state.attendance.conversations) for (const m of c.messages) if (m.status === 'sending') m.status = 'unknown';
    store.save();
  }

  settings() { return { ...this.store.state.attendance.settings, attendanceEnabled: this.attendanceEnabled }; }
  configure(input) {
    const current = this.settings();
    const text = String(input.autoReplyText ?? current.autoReplyText).trim();
    if (text.length > 4096) fail('Resposta automática excede 4096 caracteres.');
    const enabled = input.autoReplyEnabled ?? current.autoReplyEnabled;
    if (typeof enabled !== 'boolean') fail('Ativação inválida.');
    if (enabled && !text) fail('Informe o texto da resposta automática.');
    const cooldownHours = Number(input.cooldownHours ?? current.cooldownHours);
    if (!Number.isInteger(cooldownHours) || cooldownHours < 24 || cooldownHours > 720) fail('Intervalo automático deve ser entre 24 e 720 horas.');
    const autoReplyRoles = input.autoReplyRoles ?? current.autoReplyRoles ?? ['dispatch'];
    if (!Array.isArray(autoReplyRoles) || autoReplyRoles.some(role => !roles.includes(role))) fail('Funções da resposta automática inválidas.');
    this.store.state.attendance.settings = { autoReplyEnabled: enabled, autoReplyText: text, cooldownHours, autoReplyRoles: [...new Set(autoReplyRoles)] };
    this.store.save();
    return this.settings();
  }
  setLineRole(name, role) {
    if (!roles.includes(role)) fail('Função da linha inválida.');
    const line = this.store.state.instances.find(item => item.name === name);
    if (!line) fail('Linha não encontrada.');
    line.role = role;
    this.store.save();
    return { ...line };
  }
  startConversation({ instance, phone, name = '' }, messageQuery) {
    const paging = messageQuery === undefined ? null : messagePageQuery(messageQuery);
    const line = this.store.state.instances.find(item => item.name === instance);
    if (!line || line.deletedAt || line.enabled === false || !['dispatch', 'attendance', 'support'].includes(line.role || 'dispatch')) fail('Escolha uma linha habilitada para abrir o atendimento.');
    const normalized = normalizeBrazilianMobile(phone);
    if (!normalized) fail('Telefone inválido.');
    let conversation = this.store.state.attendance.conversations.find(c => sameConversationPeer(c, { instance, phone: normalized }));
    if (!conversation) {
      if (paging?.before) throw Object.assign(new Error('O cursor do histórico não está mais disponível. Atualize a conversa.'), { status: 409 });
      conversation = { id: crypto.randomUUID(), instance, phone: normalized, name: String(name).slice(0, 120), unread: 0, messages: [], updatedAt: stamp(), lastAutoReplyAt: '' };
      this.store.state.attendance.conversations.push(conversation);
      this.store.save();
    } else if (conversation.historyClearedAt && !conversation.messages.length) {
      delete conversation.historyClearedAt;
      this.store.save();
    }
    return paging ? this.conversationPage(conversation.id, paging) : this.conversation(conversation.id);
  }
  syncDispatched() {
    const state = this.store.state;
    let changed = false;
    const tombstones = new Set((state.messageTombstones || []).map(item => item.id));
    const lines = new Map(state.instances.map(line => [line.id, line]));
    const leads = new Map((state.leads || []).map(lead => [lead.id, lead]));
    const peers = new Map();
    const peerKey = (instance, phone) => `${instance}\0${phonePeerKey(phone)}`;
    for (const conversation of state.attendance.conversations) {
      const key = peerKey(conversation.instance, conversation.phone);
      if (!peers.has(key)) peers.set(key, conversation);
    }
    const messageIndexes = new WeakMap();
    const reordered = new Set();
    const lookup = conversation => {
      if (!messageIndexes.has(conversation)) {
        const jobs = new Map(); const external = new Map();
        conversation.messages.forEach((message, position) => {
          const entry = { message, position };
          if (message.jobId && !jobs.has(message.jobId)) jobs.set(message.jobId, entry);
          if (message.externalId && !external.has(message.externalId)) external.set(message.externalId, entry);
        });
        messageIndexes.set(conversation, { jobs, external });
      }
      return messageIndexes.get(conversation);
    };
    for (const job of state.jobs || []) {
      if (job.status !== 'sent') continue;
      const line = lines.get(job.instanceId);
      if (!line) continue;
      if (tombstoneKeys(line.name, job.phone, { jobId: job.id, externalId: job.providerMessageId }).some(key => tombstones.has(key))) continue;
      const lead = leads.get(job.leadId);
      const peer = peerKey(line.name, job.phone);
      let conversation = peers.get(peer);
      if (!conversation) {
        conversation = { id: crypto.randomUUID(), instance: line.name, phone: job.phone, name: lead?.name || '', unread: 0, messages: [], updatedAt: job.sentAt || stamp(), lastAutoReplyAt: '' };
        state.attendance.conversations.push(conversation); peers.set(peer, conversation); changed = true;
      }
      const index = lookup(conversation);
      const byJob = index.jobs.get(job.id);
      const byExternal = job.providerMessageId ? index.external.get(job.providerMessageId) : null;
      const existingEntry = byJob && byExternal ? (byJob.position <= byExternal.position ? byJob : byExternal) : byJob || byExternal;
      const existing = existingEntry?.message;
      if (existing) {
        if (!existing.jobId) { existing.jobId = job.id; existing.remittanceId = job.campaignId; index.jobs.set(job.id, existingEntry); changed = true; }
        continue;
      }
      const at = job.sentAt || job.startedAt || stamp();
      const message = { id: crypto.randomUUID(), externalId: job.providerMessageId || '', jobId: job.id, remittanceId: job.campaignId, direction: 'outbound', type: 'text', text: job.message || '', senderPhone: job.senderPhone || '', originalAt: at, at, ingestedAt: stamp(), status: job.deliveryStatus || 'sent' };
      const entry = { message, position: conversation.messages.length };
      conversation.messages.push(message);
      index.jobs.set(job.id, entry);
      if (message.externalId && !index.external.has(message.externalId)) index.external.set(message.externalId, entry);
      reordered.add(conversation);
      if (at > conversation.updatedAt) conversation.updatedAt = at;
      changed = true;
    }
    for (const conversation of reordered) conversation.messages.sort((a,b) => String(a.originalAt || a.at).localeCompare(String(b.originalAt || b.at)));
    if (changed) this.store.save();
  }
  selectConversations({ instance = '', search = '', response = 'all' } = {}) {
    const query = String(search).toLowerCase();
    const hasReplied = responseLookup(this.store.state); const leadSearch = new Map();
    for (const lead of this.store.state.leads || []) for (const phone of lead.phones || []) leadSearch.set(phone, `${leadSearch.get(phone) || ''} ${lead.name || ''} ${lead.plate || ''} ${lead.processNumber || ''}`.toLowerCase());
    if (!['all', 'responded', 'unanswered'].includes(response)) fail('Filtro de resposta inválido.');
    const groups = new Map();
    for (const c of this.store.state.attendance.conversations) {
      const key = `${c.instance}\0${phonePeerKey(c.phone) || c.phone}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    const views = [...groups.values()].map(group => group.length === 1 ? group[0] : {
      ...group[0], messages: peerMessages(group, group[0]), unread: group.reduce((sum, c) => sum + (Number(c.unread) || 0), 0),
      historyRevision: group.reduce((sum, c) => sum + (Number(c.historyRevision) || 0), 0),
      updatedAt: group.reduce((latest, c) => String(c.updatedAt || '') > latest ? String(c.updatedAt) : latest, '')
    });
    const conversations = views.filter(c => (!c.historyClearedAt || c.messages.length > 0) && (!instance || c.instance === instance) && (!query || `${c.name} ${c.phone} ${leadSearch.get(c.phone) || ''}`.toLowerCase().includes(query)) && (response === 'all' || hasReplied(c) === (response === 'responded'))).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { conversations, hasReplied };
  }
  list(query = {}) {
    const { conversations, hasReplied } = this.selectConversations(query);
    return conversations.map(c => conversationSummary(c, hasReplied));
  }
  listPage(query = {}) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) invalidPage('Filtros de conversas inválidos.');
    const page = pageInteger(query.page, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = pageInteger(query.pageSize, 50, 200);
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset)) invalidPage('Página inválida.');
    if (query.instance !== undefined && (typeof query.instance !== 'string' || query.instance.length > 100)) invalidPage('Linha inválida.');
    if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 200)) invalidPage('Busca inválida.');
    if (query.response !== undefined && (typeof query.response !== 'string' || !['all', 'responded', 'unanswered'].includes(query.response))) invalidPage('Filtro de resposta inválido.');
    const { conversations, hasReplied } = this.selectConversations(query);
    return { items: conversations.slice(offset, offset + pageSize).map(c => conversationSummary(c, hasReplied)), pagination: { page, pageSize, total: conversations.length, totalPages: Math.ceil(conversations.length / pageSize) } };
  }
  conversation(id) {
    const result = this.store.state.attendance.conversations.find(c => c.id === id);
    if (!result) fail('Conversa não encontrada.');
    return structuredClone({ ...result, messages: peerMessages(this.store.state.attendance.conversations, result) });
  }
  selectMessagePage(id, query = {}) {
    const { limit, before } = messagePageQuery(query);
    const conversation = this.store.state.attendance.conversations.find(c => c.id === id);
    if (!conversation) throw Object.assign(new Error('Conversa não encontrada.'), { status: 404 });
    // Response state belongs to the entire conversation, even when the inbound
    // event was retained only as a receipt or falls outside this history page.
    const responded = responseLookup(this.store.state)(conversation);
    // Sort references and timestamps, then clone only the bounded result. Equal
    // timestamps retain persisted order, so ID cursors never skip those messages.
    const ordered = peerMessages(this.store.state.attendance.conversations, conversation).map((message, index) => ({ message, index, at: Date.parse(message.originalAt || message.at) || 0 })).sort((a, b) => a.at - b.at || a.index - b.index);
    let end = ordered.length;
    if (before) {
      end = ordered.findIndex(item => item.message.id === before);
      if (end < 0) throw Object.assign(new Error('O cursor do histórico não está mais disponível. Atualize a conversa.'), { status: 409 });
    }
    const start = Math.max(0, end - limit);
    const messages = ordered.slice(start, end).map(item => item.message);
    const nextBefore = start > 0 ? messages[0]?.id : '';
    if (start > 0 && (typeof nextBefore !== 'string' || !nextBefore)) throw Object.assign(new Error('O histórico não possui identificador estável para continuar a leitura.'), { status: 409 });
    const historyRevision = this.store.state.attendance.conversations.filter(peer => sameConversationPeer(peer, conversation)).reduce((sum, peer) => sum + (Number(peer.historyRevision) || 0), 0);
    return { conversation, responded, messages, historyRevision, messagePagination: { pageSize: limit, total: ordered.length, hasMore: start > 0, nextBefore } };
  }
  conversationPage(id, query = {}) {
    return publicMessagePage(this.selectMessagePage(id, query));
  }
  mediaReference(id, messageId) {
    if (typeof messageId !== 'string' || !messageId) invalidPage('Identificador de mensagem inválido.');
    const conversation = this.store.state.attendance.conversations.find(c => c.id === id);
    if (!conversation) throw Object.assign(new Error('Conversa não encontrada.'), { status: 404 });
    const owner = this.store.state.attendance.conversations.find(peer => sameConversationPeer(peer, conversation) && peer.messages.some(item => item.id === messageId));
    const message = owner?.messages.find(item => item.id === messageId);
    if (!message) throw Object.assign(new Error('Arquivo indisponível.'), { status: 404 });
    return structuredClone({ conversation: { id: owner.id, instance: owner.instance, phone: owner.phone }, message });
  }
  markRead(id, messageQuery) {
    const page = messageQuery === undefined ? null : this.selectMessagePage(id, messageQuery);
    const c = page?.conversation || this.store.state.attendance.conversations.find(c => c.id === id);
    if (!c) fail('Conversa não encontrada.');
    for (const peer of this.store.state.attendance.conversations) if (sameConversationPeer(peer, c)) peer.unread = 0;
    this.store.save();
    return page ? publicMessagePage(page) : this.conversation(id);
  }
  claim(id, actorId, messageQuery) {
    if (!actorId || String(actorId).length > 120) fail('Atendente inválido.');
    const page = messageQuery === undefined ? null : this.selectMessagePage(id, messageQuery);
    const c = page?.conversation || this.store.state.attendance.conversations.find(c => c.id === id);
    if (!c) fail('Conversa não encontrada.');
    const peers = this.store.state.attendance.conversations.filter(peer => sameConversationPeer(peer, c));
    if (peers.some(peer => peer.assignment && Date.parse(peer.assignment.expiresAt) > Date.now() && peer.assignment.actorId !== actorId)) throw Object.assign(new Error('Conversa já está sendo atendida por outra pessoa.'), { status: 409 });
    for (const peer of peers) peer.assignment = { actorId, expiresAt: new Date(Date.now() + 5 * 60000).toISOString() };
    this.store.save();
    return page ? publicMessagePage(page) : this.conversation(id);
  }
  release(id, actorId, messageQuery) {
    const page = messageQuery === undefined ? null : this.selectMessagePage(id, messageQuery);
    const c = page?.conversation || this.store.state.attendance.conversations.find(c => c.id === id);
    if (!c) fail('Conversa não encontrada.');
    const peers = this.store.state.attendance.conversations.filter(peer => sameConversationPeer(peer, c));
    if (peers.some(peer => peer.assignment && peer.assignment.actorId !== actorId && Date.parse(peer.assignment.expiresAt) > Date.now())) throw Object.assign(new Error('Conversa atribuída a outro atendente.'), { status: 409 });
    for (const peer of peers) delete peer.assignment;
    this.store.save();
    return page ? publicMessagePage(page) : this.conversation(id);
  }
  async receive(event) {
    const eventName = String(event?.event || '').toLowerCase().replaceAll('_', '.');
    if (eventName === 'messages.update') {
      const updates = Array.isArray(event.data) ? event.data : [event.data];
      const statuses = { 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read', SERVER_ACK: 'sent', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'read' };
      let changed = false;
      for (const item of updates) {
        const externalId = item?.key?.id || item?.keyId;
        const status = statuses[item?.update?.status ?? item?.status];
        if (!status || !externalId) continue;
        for (const c of this.store.state.attendance.conversations.filter(c => c.instance === event.instance)) {
          const m = c.messages.find(m => m.externalId === externalId && m.direction === 'outbound');
          const rank = { sending: 0, unknown: 0, sent: 1, delivered: 2, read: 3 };
          if (m && rank[status] > (rank[m.status] || 0)) { m.status = status; changed = true; }
        }
      }
      if (changed) this.store.save();
      return { updated: changed };
    }
    if (eventName !== 'messages.upsert') return { ignored: true };
    const instance = String(event.instance || '');
    if (!this.store.state.instances.some(line => line.name === instance)) return { ignored: true };
    const items = Array.isArray(event.data) ? event.data : [event.data];
    const results = [];
    for (const data of items) {
      const key = data?.key;
      if (!key?.id) continue;
      const phone = directMessagePhone(data);
      if (!phone) continue;
      const removed = new Set((this.store.state.messageTombstones || []).map(item => item.id));
      if (tombstoneKeys(instance, phone, { externalId: key.id }).some(id => removed.has(id))) { results.push({ duplicate: true, removed: true }); continue; }
      let c = this.store.state.attendance.conversations.find(c => c.instance === instance && c.phone === phone)
        || this.store.state.attendance.conversations.find(c => c.instance === instance && phonePeerKey(c.phone) === phonePeerKey(phone));
      if (c?.messages.some(m => m.externalId === key.id)) { results.push({ duplicate: true }); continue; }
      let payload = data.message || {};
      for (let depth = 0; depth < 5; depth++) {
        const wrapped = payload.ephemeralMessage?.message || payload.viewOnceMessage?.message || payload.viewOnceMessageV2?.message || payload.documentWithCaptionMessage?.message;
        if (!wrapped) break;
        payload = wrapped;
      }
      const text = String(payload.conversation || payload.extendedTextMessage?.text || payload.imageMessage?.caption || payload.documentMessage?.caption || '').slice(0, 4096);
      const audio = payload.audioMessage;
      const attachment = payload.imageMessage || payload.documentMessage;
      if (!text && !audio && !attachment) continue;
      if (!c) {
        c = { id: crypto.randomUUID(), instance, phone, name: String(data.pushName || '').slice(0, 120), unread: 0, messages: [], updatedAt: stamp(), lastAutoReplyAt: '' };
        this.store.state.attendance.conversations.push(c);
      }
      const receivedAt = stamp();
      const messageAt = originalTime(data);
      c.messages.push({ id: crypto.randomUUID(), externalId: String(key.id).slice(0, 200), direction: key.fromMe ? 'outbound' : 'inbound', type: audio ? 'audio' : attachment ? (payload.imageMessage ? 'image' : 'document') : 'text', text, at: messageAt, originalAt: messageAt, ingestedAt: receivedAt, fileName: attachment ? safeFileName(attachment.fileName, payload.imageMessage ? 'imagem' : 'documento') : undefined, mimeType: (audio || attachment)?.mimetype, status: key.fromMe ? 'sent' : 'received', mediaKey: audio || attachment ? { id: key.id, remoteJid: key.remoteJid, fromMe: Boolean(key.fromMe) } : undefined });
      c.messages.sort((a,b) => String(a.originalAt || a.at).localeCompare(String(b.originalAt || b.at)));
      if (!key.fromMe) c.unread++;
      c.updatedAt = stamp();
      this.store.save();
      results.push({ conversationId: c.id });
      const settings = this.settings();
      const lineRole = this.store.state.instances.find(line => line.name === instance)?.role || 'dispatch';
      const autoRoles = settings.autoReplyRoles || ['dispatch'];
      const latestReply = Math.max(Date.parse(c.lastAutoReplyAt || '1970-01-01'), Date.parse(c.lastHumanReplyAt || '1970-01-01'));
      if (!key.fromMe && !isOptOutMessage(text) && settings.autoReplyEnabled && autoRoles.includes(lineRole) && this.attendanceEnabled && !this.store.state.suppressedPhones?.some(item => phonePeerKey(item) === phonePeerKey(phone)) && Date.now() - latestReply >= settings.cooldownHours * 3600000) {
        c.lastAutoReplyAt = stamp(); // Claim before awaiting: concurrent deliveries cannot trigger duplicate replies.
        this.store.save();
        try { await this.send(c.id, { text: settings.autoReplyText, requestId: `auto:${key.id}` }); }
        catch { results.at(-1).autoReplyFailed = true; } // No automatic retry after uncertain delivery.
      }
    }
    return { results };
  }
  async send(id, input) {
    let c = this.store.state.attendance.conversations.find(c => c.id === id);
    if (!c) fail('Conversa não encontrada.');
    if (this.store.state.attendance.conversations.some(peer => sameConversationPeer(peer, c) && peer.assignment && Date.parse(peer.assignment.expiresAt) > Date.now() && input.actorId !== peer.assignment.actorId)) throw Object.assign(new Error('Conversa atribuída a outro atendente.'), { status: 409 });
    const requestId = String(input.requestId || '');
    if (!/^[\w:.-]{8,150}$/.test(requestId)) fail('Identificador de envio inválido.');
    const removed = new Set((this.store.state.messageTombstones || []).map(item => item.id));
    if (tombstoneKeys(c.instance, c.phone, { requestId }).some(key => removed.has(key))) throw Object.assign(new Error('Essa tentativa já foi removida do histórico e não será reenviada.'), { status: 410 });
    const previous = peerMessages(this.store.state.attendance.conversations, c).find(m => m.requestId === requestId);
    if (previous) return structuredClone(previous);
    if (!this.attendanceEnabled) fail('Envios do atendimento estão desligados para validação.');
    const line = this.store.state.instances.find(line => line.name === c.instance);
    if (!line || line.enabled === false || !['open', 'connected'].includes(line.state)) fail('Linha da conversa desconectada.');
    if (this.store.state.suppressedPhones?.some(phone => phonePeerKey(phone) === phonePeerKey(c.phone))) fail('Contato solicitou interrupção das mensagens.');
    const text = String(input.text || '').trim();
    const audio = input.audio;
    const attachment = input.attachment;
    if (audio && (text || attachment)) fail('Envie texto, arquivo ou áudio por vez.');
    if (!audio && !attachment && (!text || text.length > 4096)) fail('Texto deve ter entre 1 e 4096 caracteres.');
    if (text.length > 4096) fail('Texto deve ter até 4096 caracteres.');
    if (audio && (!['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/wav'].includes(audio.mimeType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio.base64 || '') || audio.base64.length > 14 * 1024 * 1024)) fail('Áudio inválido ou maior que 10 MB.');
    if (audio) decodeAudio(audio);
    const file = attachment ? decodeAttachment(attachment) : null;
    let message = { id: crypto.randomUUID(), requestId, direction: 'outbound', type: audio ? 'audio' : file ? (file.mimeType.startsWith('image/') ? 'image' : 'document') : 'text', text, at: stamp(), status: 'sending', ...(file ? { fileName: file.fileName, mimeType: file.mimeType } : {}) };
    c.messages.push(message);
    c.updatedAt = stamp();
    try { this.store.save(); }
    catch (error) { c.messages = c.messages.filter(item => item.id !== message.id); throw error; }
    try {
      const result = audio ? await this.evolution.sendAudio(c.instance, c.phone, audio.base64, audio.mimeType) : file ? await this.evolution.sendMedia(c.instance, c.phone, { base64: attachment.base64, mimeType: file.mimeType, fileName: file.fileName }, text) : await this.evolution.sendText(c.instance, c.phone, text);
      c = this.store.state.attendance.conversations.find(item => item.id === id);
      message = c?.messages.find(item => item.requestId === requestId);
      if (!c || !message) throw new Error('Estado da mensagem não encontrado para confirmar o envio.');
      message.externalId = String(result?.key?.id || result?.id || '');
      if ((audio || file) && message.externalId) message.mediaKey = { id: message.externalId, remoteJid: `${c.phone}@s.whatsapp.net`, fromMe: true };
      const echoIndex = c.messages.findIndex(m => m !== message && message.externalId && m.externalId === message.externalId && m.direction === 'outbound');
      if (echoIndex >= 0) {
        const echo = c.messages[echoIndex];
        if (echo.mediaKey) message.mediaKey = echo.mediaKey;
        message.status = echo.status;
        c.messages.splice(echoIndex, 1);
      } else message.status = 'sent';
      if (!requestId.startsWith('auto:')) c.lastHumanReplyAt = stamp();
    } catch (error) {
      const current = this.store.state.attendance.conversations.find(item => item.id === id)?.messages.find(item => item.requestId === requestId);
      if (current) current.status = error.permanent ? 'failed' : 'unknown';
      this.store.save();
      throw new Error('Não foi possível confirmar o envio. Confira a conversa antes de tentar novamente.');
    }
    this.store.save();
    return structuredClone(message);
  }
  async forwarding(id, { targetInstance, requestId, actorId }) {
    const target = this.store.state.instances.find(line => line.name === targetInstance);
    if (!target || !['attendance', 'support'].includes(target.role)) fail('Destino deve ser atendimento ou suporte.');
    const phone = normalizeBrazilianMobile(target.phoneNumber);
    if (!phone) fail('Configure o telefone da linha de destino.');
    const message = await this.send(id, { requestId, actorId, text: `Continue seu atendimento pelo nosso número ${target.role === 'support' ? 'de suporte' : 'central'}: https://wa.me/${phone}` });
    if (message.status === 'sent' || message.status === 'delivered' || message.status === 'read') {
      const c = this.store.state.attendance.conversations.find(c => c.id === id);
      c.forwardedTo = { instance: targetInstance, phone, at: stamp(), messageId: message.id };
      this.store.save();
    }
    return message;
  }
}
