import crypto from 'node:crypto';
import { auditLog } from '../repositories/audit-log.js';
import { normalizeBrazilianMobile, maskPhone } from '../domain/phone.js';
import { renderTemplate } from '../domain/template.js';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const publicResult = record => ({ id: record.id, requestId: record.requestId, instanceId: record.instanceId, instance: record.instance, phone: record.phone, message: record.message, status: record.status, error: record.error || '', createdAt: record.createdAt });

// Manual, one-recipient tests have their own durable records. They never create
// leads/campaign jobs or enable either of the automated sending workers.
export class TestSendService {
  constructor({ store, evolution, botService, clock = () => new Date() }) {
    this.store = store; this.evolution = evolution; this.clock = clock;
    this.botService = botService;
    this.pending = new Map(); this.busyLines = new Set();
    if ((store.state.testMessages || []).some(record => record.status === 'sending')) store.update(state => {
      for (const record of state.testMessages) if (record.status === 'sending') { record.status = 'unknown'; record.error = 'Envio interrompido. Confira o celular destinatário antes de repetir.'; }
    });
  }

  contacts({ search = '', type = '' } = {}) {
    if (typeof search !== 'string' || search.length > 120 || !['', 'infraction', 'process'].includes(type)) fail('Busca de contato inválida.');
    const term = search.trim().toLocaleLowerCase('pt-BR');
    const matches = this.store.state.leads.filter(lead => (!type || lead.type === type) && (!term || `${lead.name || ''} ${lead.plate || ''}`.toLocaleLowerCase('pt-BR').includes(term)));
    return { items: matches.slice(0, 50).map(lead => ({ id: lead.id, name: lead.name, plate: lead.plate || '', type: lead.type })), total: matches.length };
  }

  preview(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Informe os dados do teste.');
    const line = this.store.state.instances.find(item => item.id === input.instanceId && !item.deletedAt);
    if (!line) fail('Escolha uma linha cadastrada.');
    if (line.enabled === false || line.operationalMode === 'paused' || line.deletingAt) fail('A linha está pausada ou sendo removida.', 409);
    if (typeof input.phone !== 'string' || !/^\+?[\d ().-]{10,25}$/.test(input.phone.trim())) fail('Informe apenas um número com DDD.');
    const phone = normalizeBrazilianMobile(input.phone);
    if (!phone) fail('Número inválido. Informe o DDD e o número do WhatsApp.');
    if (this.store.state.suppressedPhones.includes(phone)) fail('Este número está bloqueado para contato.');
    let message = input.message;
    if (input.modelId || (typeof message === 'string' && /\{\{|\}\}/.test(message))) {
      const lead = this.store.state.leads.find(item => item.id === input.leadId);
      if (!lead) fail('Escolha o contato que fornecerá os dados da mensagem. O teste continuará sendo enviado para o seu número.');
      if (typeof input.senderName !== 'string' || !input.senderName.trim() || input.senderName.trim().length > 80 || /[{}]/.test(input.senderName)) fail('Preencha o nome do atendente que aparecerá na mensagem.');
      try {
        if (input.modelId) {
          if (!this.botService) fail('Prévia de modelo indisponível.', 503);
          message = this.botService.previewMessage(lead.id, input.senderName, '', input.modelId, input.modelVersion).message;
        } else message = renderTemplate(message, lead, { senderName: input.senderName.trim(), companyName: this.store.state.settings?.companyName || '', strict: true });
      } catch (error) {
        const missing = String(error.message).match(/^Dados ausentes para a mensagem: (.+)\.$/);
        if (missing) {
          const labels = { nome:'nome do contato',primeiro_nome:'nome do contato',nome_atendente:'nome do atendente',nome_empresa:'nome da empresa',numero_auto:'número do auto de infração',numero_ait:'número do AIT',valor_multa:'valor da multa',descricao_infracao:'descrição da infração',codigo_infracao:'código da infração',numero_processo:'número do processo',placa:'placa',data_infracao:'data da infração',hora_infracao:'hora da infração',data_publicacao:'data da publicação',classificacao:'classificação',tipo_processo:'tipo do processo',prazo:'prazo',arquivo_origem:'arquivo de origem' };
          fail(`Faltam dados para preencher: ${missing[1].split(', ').map(key => labels[key] || key).join(', ')}. Confira os dados no LexRadar ou escolha outro contato/modelo.`);
        }
        throw error;
      }
    }
    if (typeof message !== 'string' || !message.trim() || message.trim().length > 4096) fail('Escreva uma mensagem de até 4096 caracteres.');
    message = message.trim();
    if (/\{\{|\}\}/.test(message)) fail('A mensagem ainda contém variáveis sem preencher. Confira os dados do contato.');
    return { instanceId: line.id, instance: line.name, label: line.label || line.name, phone, message };
  }

  history() { return (this.store.state.testMessages || []).slice(-20).reverse().map(publicResult); }

  async send(input, actorId) {
    if (!input || input.confirmed !== true) fail('Confira a prévia e confirme o envio de teste.');
    if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(input.requestId)) fail('Identificação do teste inválida.');
    const actor = String(actorId || 'root');
    const key = `${actor}:${input.requestId}`;
    const content = [input.instanceId, input.phone, input.message];
    if (input.modelId || /\{\{|\}\}/.test(input.message || '')) content.push(input.modelId, input.modelVersion, input.leadId, input.senderName);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const existing = (this.store.state.testMessages || []).find(record => record.actorId === actor && record.requestId === input.requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('Os dados deste teste mudaram. Prepare um novo teste.', 409);
      return this.pending.get(key) || publicResult(existing);
    }
    if (this.pending.has(key)) return this.pending.get(key);
    const preview = this.preview(input);
    if (this.busyLines.has(preview.instanceId)) fail('Aguarde a conclusão do teste desta linha.', 409);
    const now = this.clock();
    const recent = (this.store.state.testMessages || []).filter(record => now - new Date(record.createdAt) < 60000);
    if (recent.length >= 10) fail('Limite de dez testes por minuto. Aguarde um minuto.', 429);
    this.busyLines.add(preview.instanceId);
    const operation = this.deliver({ preview, input, actor, fingerprint, now });
    this.pending.set(key, operation);
    try { return await operation; }
    finally { this.pending.delete(key); this.busyLines.delete(preview.instanceId); }
  }

  async deliver({ preview, input, actor, fingerprint, now }) {
    let connection;
    try { connection = await this.evolution.connectionState(preview.instance); }
    catch { fail('Não foi possível verificar a conexão. Tente atualizar as linhas.', 502); }
    if (!['open', 'connected'].includes(connection?.instance?.state || connection?.state)) fail('A linha não está conectada. Conecte o WhatsApp antes de testar.', 409);
    // Revalidate after the provider await: the line/permission may have changed.
    this.preview(input);
    const record = { id: crypto.randomUUID(), requestId: input.requestId, actorId: actor, fingerprint, ...preview, status: 'sending', createdAt: now.toISOString() };
    this.store.update(state => {
      if ((state.testMessages || []).filter(item => now - new Date(item.createdAt) < 60000).length >= 10) fail('Limite de dez testes por minuto. Aguarde um minuto.', 429);
      const line = state.instances.find(item => item.id === preview.instanceId);
      const day = now.toISOString().slice(0, 10);
      if (line.sentDay !== day) { line.sentDay = day; line.sentToday = 0; }
      if (line.sentToday >= line.dailyLimit) fail('O limite diário desta linha foi atingido.', 409);
      line.sentToday++;
      state.testMessages ||= [];
      state.testMessages.push(record);
      // Keep ambiguous results for duplicate detection, even across restarts.
      if (state.testMessages.length > 1000) fail('Histórico de testes cheio. Solicite a conferência do suporte.', 409);
    });
    let response, failure;
    try { response = await this.evolution.sendText(preview.instance, preview.phone, preview.message); }
    catch (error) { failure = error; }
    const providerMessageId = response?.key?.id || response?.messageId;
    const rejected = failure && failure.status >= 400 && failure.status < 500;
    this.store.update(state => {
      const saved = state.testMessages.find(item => item.id === record.id);
      saved.status = !failure && providerMessageId ? 'sent' : rejected ? 'failed' : 'unknown';
      saved.error = saved.status === 'unknown' ? 'Não foi possível confirmar o envio. Confira o celular destinatário antes de repetir.' : saved.status === 'failed' ? 'O WhatsApp recusou o teste. Confira o número e a conexão.' : '';
      if (providerMessageId) saved.providerMessageId = String(providerMessageId).slice(0, 200);
      const line = state.instances.find(item => item.id === preview.instanceId);
      if (rejected && line?.sentDay === now.toISOString().slice(0, 10)) line.sentToday = Math.max(0, line.sentToday - 1);
      auditLog.append(state, { id: crypto.randomUUID(), at: this.clock().toISOString(), action: 'test-message.completed', testId: saved.id, instance: preview.instance, phone: maskPhone(preview.phone), status: saved.status, actorId: actor });
    });
    return publicResult(this.store.state.testMessages.find(item => item.id === record.id));
  }
}
