import crypto from 'node:crypto';
import { sameConversationPeer } from '../domain/conversation-peer.js';
import { phonePeerKey } from '../domain/phone.js';

export const RETENTION_CONFIRMATION = 'APAGAR HISTÓRICO DO PAINEL';
const ZONE = 'America/Sao_Paulo';
const DAY = 86400000;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const digest = values => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
const mediaMessage = message => Boolean(message.mediaKey || ['audio', 'image', 'document', 'video', 'sticker'].includes(message.type));
const pendingReason = message => message.status === 'sending' ? 'inFlight'
  : message.status === 'unknown' && (message.direction === 'outbound' || message.requestId || message.jobId) && !String(message.externalId || message.providerMessageId || '').trim() ? 'unconfirmed' : '';

function messageTime(message) {
  const raw = message?.originalAt || message?.messageAt || message?.timestamp || message?.at;
  const numeric = typeof raw === 'number' || /^\d{10,13}$/.test(String(raw || '')) ? Number(raw) : NaN;
  return Number.isFinite(numeric) ? (numeric < 100000000000 ? numeric * 1000 : numeric) : Date.parse(raw || '');
}

function boundary(value, end = false) {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split('-').map(Number);
    const utc = Date.UTC(year, month - 1, day);
    if (new Date(utc).toISOString().slice(0, 10) !== text) fail('Data inválida.');
    const target = utc + (end ? DAY : 0);
    let result = target;
    for (let i = 0; i < 3; i++) {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(result).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
      result += target - Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    }
    return result;
  }
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(text) || !Number.isFinite(Date.parse(text))) fail('Informe início e fim válidos, com fuso para horários.');
  return Date.parse(text) + (end ? 1 : 0);
}

/** Stable hashes contain no message body. Job tombstones also prevent the
 * campaign-to-attendance synchronizer from rebuilding a removed message. */
export function tombstoneKeys(instance, phone, message = {}) {
  const keys = [];
  if (message.id) keys.push(digest(['message', String(instance), String(phone), String(message.id)]));
  if (message.jobId) keys.push(digest(['job', String(message.jobId)]));
  if (message.requestId) keys.push(digest(['request', String(instance), String(phone), String(message.requestId)]));
  const externalId = message.externalId || message.providerMessageId;
  if (externalId) {
    const canonical = phonePeerKey(phone);
    const aliases = new Set([String(phone), canonical]);
    if (/^55\d{2}[6-9]\d{7}$/.test(canonical)) aliases.add(canonical.slice(0, 4) + '9' + canonical.slice(4));
    for (const alias of aliases) keys.push(digest(['provider', String(instance), alias, String(externalId)]));
  }
  return [...new Set(keys)];
}

export function receiptForMessage(instance, phone, message = {}) {
  if (message.direction !== 'inbound') return null;
  const at = messageTime(message);
  const externalId = String(message.externalId || message.providerMessageId || '');
  if (!Number.isFinite(at) || (!externalId && !message.id)) return null;
  return { id: digest(['response', String(instance), String(phone), externalId || String(message.id)]), instance: String(instance), phone: String(phone), originalAt: new Date(at).toISOString(), externalId };
}

export class RetentionService {
  constructor({ store, mediaStore = null, enabled = false, clock = () => new Date() }) {
    this.store = store; this.mediaStore = mediaStore; this.enabled = enabled === true; this.clock = clock; this.plans = new Map();
  }

  actor(context) {
    const actorId = String(context?.actorId || '');
    if (!actorId || actorId.length > 120) fail('Atendente autenticado obrigatório.', 401);
    return actorId;
  }

  previewConversation(conversationId, context = {}) {
    const actorId = this.actor(context);
    const conversation = this.store.state.attendance?.conversations.find(item => item.id === conversationId);
    if (!conversation) fail('Conversa não encontrada.', 404);
    const peers = this.store.state.attendance.conversations.filter(item => sameConversationPeer(item, conversation));
    if (peers.some(item => item.assignment && Date.parse(item.assignment.expiresAt) > Number(this.clock()) && item.assignment.actorId !== actorId)) fail('Libere o atendimento atribuído a outro usuário antes de apagar.', 409);
    if (peers.some(item => item.messages.some(message => pendingReason(message)))) fail('Há envios em andamento ou sem confirmação nesta conversa. Confira-os antes de apagar.', 409);
    return this.preview({ from: '1970-01-01', to: '2099-12-31', conversationId }, context);
  }

  preview(input = {}, context = {}) {
    const actorId = this.actor(context);
    const now = Number(this.clock());
    for (const [key, plan] of this.plans) if (plan.expires <= now) this.plans.delete(key);
    if (this.plans.size >= 32) fail('Há muitas prévias em aberto. Aguarde sua expiração.', 429);
    const from = boundary(input.from); const to = boundary(input.to, true);
    if (from >= to) fail('O início deve ser anterior ao fim do período.');
    const instance = String(input.instance || '').trim();
    if (instance && !this.store.state.instances.some(line => line.name === instance)) fail('Linha não encontrada.', 404);
    const conversationId = String(input.conversationId || '');
    if (conversationId && !this.store.state.attendance?.conversations.some(c => c.id === conversationId)) fail('Conversa não encontrada.', 404);
    const selectedConversation = this.store.state.attendance?.conversations.find(c => c.id === conversationId);
    const selections = [];
    const counts = { messages: 0, media: 0, conversations: 0 };
    let skippedWithoutStableId = 0;
    let skippedInFlight = 0; let skippedUnconfirmed = 0;
    for (const conversation of this.store.state.attendance?.conversations || []) {
      if (conversationId && !sameConversationPeer(conversation, selectedConversation)) continue;
      if (instance && conversation.instance !== instance) continue;
      const messageIds = [];
      for (const message of conversation.messages || []) {
        const at = messageTime(message);
        if (!Number.isFinite(at) || at < from || at >= to) continue;
        const pending = pendingReason(message);
        if (pending) { if (pending === 'inFlight') skippedInFlight++; else skippedUnconfirmed++; continue; }
        if (!conversation.id || !message.id) { skippedWithoutStableId++; continue; }
        messageIds.push(message.id); counts.messages++; if (mediaMessage(message)) counts.media++;
      }
      if (messageIds.length) { counts.conversations++; selections.push({ conversationId: conversation.id, instance: conversation.instance, phone: conversation.phone, messageIds }); }
    }
    const planId = crypto.randomBytes(32).toString('hex');
    const plan = { actorId, from, to, instance, conversationId, selections, counts, skippedInFlight, skippedUnconfirmed, expires: now + 5 * 60000 };
    this.plans.set(planId, plan);
    return { planId, expiresAt: new Date(plan.expires).toISOString(), scope: 'panel_only', enabled: this.enabled, canConfirm: this.enabled, from: new Date(from).toISOString(), toExclusive: new Date(to).toISOString(), timeZone: ZONE, instance, counts, skippedWithoutStableId, skippedInFlight, skippedUnconfirmed, confirmationText: RETENTION_CONFIRMATION, preservesRemittancesAndStatistics: true, deletesWhatsAppMessages: false };
  }

  async confirm(input = {}, context = {}) {
    const actorId = this.actor(context);
    if (!this.enabled || input.scope !== 'panel_only') fail('Escopo da exclusão pendente de definição; nenhuma mensagem foi apagada.', 409);
    const planId = String(input.planId || '');
    const plan = this.plans.get(planId);
    if (!plan || plan.expires <= Number(this.clock())) { this.plans.delete(planId); fail('Prévia expirada ou já utilizada. Gere uma nova prévia.', 410); }
    if (plan.actorId !== actorId) fail('A prévia pertence a outro usuário.', 403);
    if ((plan.conversationId || '') !== String(input.conversationId || '')) fail('A prévia não corresponde à conversa selecionada.', 409);
    if (input.confirmation !== RETENTION_CONFIRMATION) fail(`Confirme digitando: ${RETENTION_CONFIRMATION}.`);
    this.plans.delete(planId); // Claim once before committing or awaiting media cleanup.
    const deleted = { messages: 0, media: 0, conversations: 0 };
    let affectedConversations = 0;
    let skippedInFlight = plan.skippedInFlight; let skippedUnconfirmed = plan.skippedUnconfirmed;
    const cleanup = [];
    const at = new Date(Number(this.clock())).toISOString();
    this.store.update(state => {
      state.responseReceipts ||= []; state.messageTombstones ||= []; state.mediaCleanupPending ||= [];
      const receiptIds = new Set(state.responseReceipts.map(item => item.id));
      const tombstones = new Set(state.messageTombstones.map(item => item.id));
      const pendingIds = new Set(state.mediaCleanupPending.map(item => item.id));
      const byId = new Map((state.attendance?.conversations || []).map(c => [c.id, c]));
      for (const selection of plan.selections) {
        const conversation = byId.get(selection.conversationId);
        if (!conversation || conversation.instance !== selection.instance || conversation.phone !== selection.phone) continue;
        if (plan.conversationId && conversation.assignment && Date.parse(conversation.assignment.expiresAt) > Number(this.clock()) && conversation.assignment.actorId !== actorId) fail('Atendimento atribuído a outro usuário.', 409);
        const selected = new Set(selection.messageIds);
        const remaining = [];
        let changed = false;
        for (const message of conversation.messages || []) {
          if (!selected.has(message.id)) { remaining.push(message); continue; }
          const pending = pendingReason(message);
          if (pending) {
            remaining.push(message);
            if (pending === 'inFlight') skippedInFlight++; else skippedUnconfirmed++;
            continue;
          }
          changed = true; deleted.messages++;
          const receipt = receiptForMessage(conversation.instance, conversation.phone, message);
          if (receipt && !receiptIds.has(receipt.id)) { state.responseReceipts.push(receipt); receiptIds.add(receipt.id); }
          for (const id of tombstoneKeys(conversation.instance, conversation.phone, message)) if (!tombstones.has(id)) { state.messageTombstones.push({ id }); tombstones.add(id); }
          if (mediaMessage(message)) {
            deleted.media++;
            const item = { id: digest(['media-cleanup', conversation.id, conversation.instance, message.id]), conversationId: conversation.id, instance: conversation.instance, messageId: message.id, type: message.type || 'audio', at };
            cleanup.push(item);
            if (!pendingIds.has(item.id)) { state.mediaCleanupPending.push(item); pendingIds.add(item.id); }
          }
        }
        if (changed) {
          conversation.messages = remaining;
          conversation.historyRevision = (Number.isSafeInteger(conversation.historyRevision) ? conversation.historyRevision : 0) + 1;
          if (!remaining.length) conversation.historyClearedAt = at;
          conversation.unread = Math.min(Number(conversation.unread) || 0, remaining.filter(message => message.direction === 'inbound').length);
          affectedConversations++;
        }
      }
      if (plan.conversationId) {
        const conversation = byId.get(plan.conversationId);
        if (conversation && !conversation.messages.length) {
          conversation.historyClearedAt = at;conversation.unread = 0;delete conversation.assignment;
        }
      }
      state.audit ||= [];
      state.audit.unshift({ id: crypto.randomUUID(), at, action: 'history.panel-purged', actorId, scope: 'panel_only', from: new Date(plan.from).toISOString(), toExclusive: new Date(plan.to).toISOString(), instance: plan.instance, ...deleted, affectedConversations, skippedInFlight, skippedUnconfirmed });
      state.audit = state.audit.slice(0, 2000);
    });
    const cleanupResult = await this.cleanup(cleanup);
    return { scope: 'panel_only', deleted, affectedConversations, skippedInFlight, skippedUnconfirmed, cleanup: cleanupResult, preservesRemittancesAndStatistics: true, deletesWhatsAppMessages: false };
  }

  async cleanup(items) {
    const removed = new Set();
    if (typeof this.mediaStore?.remove === 'function') {
      for (let offset = 0; offset < items.length; offset += 8) {
        await Promise.all(items.slice(offset, offset + 8).map(async item => {
          try { await this.mediaStore.remove({ id: item.conversationId, instance: item.instance }, { id: item.messageId, type: item.type }); removed.add(item.id); }
          catch { /* Keep durable pending references for a later cleanup. */ }
        }));
      }
    }
    let bookkeepingPending = false;
    if (removed.size) {
      try { this.store.update(state => { state.mediaCleanupPending = state.mediaCleanupPending.filter(item => !removed.has(item.id)); }); }
      catch { bookkeepingPending = true; }
    }
    return { removed: removed.size, pending: bookkeepingPending ? items.length : items.length - removed.size, bookkeepingPending };
  }
}
