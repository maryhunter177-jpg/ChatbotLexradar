import { URL } from 'node:url';
import { bearer, readBody, sendJson, serveIndex, tokenMatches } from './http.js';
import { createActivationLimiter } from './activation-rate-limit.js';
import { assertPanelOrigin, assertPanelSessionRequest, panelSessionToken, setPanelSessionCookie, clearPanelSessionCookie } from './services/panel-session.js';

export function createHandler({ service, config, activation, attendance, team, mediaStore, expansion, temperatureService, retention, review, leadDeletion, testSend, activationLimiter = createActivationLimiter() }) {
  const authorized = (req, role) => {
    const token = bearer(req);
    // The TLS gateway overwrites this header; shared operator credentials never
    // work through the public gateway. Existing private SSH access is preserved.
    const publicIngress = req.headers['x-connector-public'] === '1';
    return (!publicIngress && tokenMatches(token, role === 'admin' ? config.adminToken : config.bridgeToken)) || Boolean(activation?.authenticate(role, token));
  };
  const admin = (req, res) => {
    if (!authorized(req, 'admin')) { sendJson(res, 401, { error: 'Nao autorizado.' }); return false; }
    return true;
  };
  const validateReviewSelection = (body, ids) => {
    if (!review || body.review === undefined) return;
    const context = body.review;
    if (!context || typeof context !== 'object' || Array.isArray(context) || typeof context.importRevision !== 'string' || !/^review:[a-f0-9]{64}$/.test(context.importRevision) || !Array.isArray(ids)) throw Object.assign(new Error('Referência da seleção inválida.'), { status: 400 });
    const query = { sourceKey: context.sourceKey, infractionCode: context.infractionCode };
    if (review.page({ ...query, pageSize: 1 }).importRevision !== context.importRevision) throw Object.assign(new Error('A base foi atualizada depois da seleção. Atualize o painel e confira os contatos antes de continuar.'), { status: 409 });
    const allowed = new Set(review.selection(query).ids);
    if (ids.some(id => !allowed.has(id))) throw Object.assign(new Error('Há contatos que não pertencem mais ao filtro escolhido. Atualize e revise a seleção.'), { status: 409 });
  };
  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'POST' && url.pathname === '/connector/activate') {
        if (!config.activationEnabled || !activation) return sendJson(res, 404, { error: 'Ativacao indisponivel.' });
        // Caddy replaces this with the direct client IP. Never trust forwarded
        // headers on the legacy/private entrypoint.
        const address = req.headers['x-connector-public'] === '1'
          ? String(req.headers['x-connector-client-ip'] || req.socket.remoteAddress).slice(0, 64)
          : req.socket.remoteAddress;
        if (!activationLimiter(address)) {
          res.setHeader('retry-after', '900');
          return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde antes de tentar novamente.' });
        }
        const { json } = await readBody(req, 4096);
        if (!json || typeof json !== 'object' || Array.isArray(json)) return sendJson(res, 400, { error: 'Solicitacao invalida.' });
        try {
          return sendJson(res, 201, await activation.activate({ code: json.code, installationId: json.installationId }));
        } catch (error) {
          const safeStatus = [400, 401, 409, 503].includes(error.status) ? error.status : 500;
          return sendJson(res, safeStatus, { error: safeStatus === 500 ? 'Ativacao temporariamente indisponivel.' : error.message });
        }
      }
      if (req.method === 'GET' && url.pathname === '/') return serveIndex(res);
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true, service: 'lexradar-whatsapp-bot' });
      if (req.method === 'POST' && url.pathname === '/webhooks/evolution') {
        const { raw, json } = await readBody(req);
        if (!tokenMatches(req.headers['x-webhook-secret'], config.evolutionWebhookSecret)) return sendJson(res, 401, { error: 'Webhook nao autorizado.' });
        const result = service.recordWebhook(raw, json);
        if (attendance) result.attendance = await attendance.receive(json);
        return sendJson(res, 202, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/leads/import') {
        if (!authorized(req, 'bridge')) return sendJson(res, 401, { error: 'Ponte nao autorizada.' });
        const { json } = await readBody(req, 5 * 1024 * 1024);
        return sendJson(res, 200, service.importLeads(json.leads));
      }
      if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Rota nao encontrada.' });
      if (team && req.method === 'POST' && url.pathname === '/api/team/login') {
        const cookieSession = req.headers['x-panel-session'] === 'cookie';
        if (cookieSession) assertPanelOrigin(req);
        const { json } = await readBody(req, 4096);
        const address = req.headers['x-connector-public'] === '1' ? req.headers['x-connector-client-ip'] || req.socket.remoteAddress : req.socket.remoteAddress;
        const session = await team.login(json, address);
        if (cookieSession) {
          setPanelSessionCookie(req, res, session.token, session.expiresAt);
          return sendJson(res, 200, { principal: session.principal, expiresAt: session.expiresAt, cookieSession: true });
        }
        return sendJson(res, 200, session);
      }
      const rootAuthorized = authorized(req, 'admin');
      const explicitToken = bearer(req);
      const cookieToken = !explicitToken ? panelSessionToken(req) : '';
      if (cookieToken) assertPanelSessionRequest(req);
      const sessionToken = explicitToken || cookieToken;
      const principal = rootAuthorized ? { role: 'root' } : team?.authenticate(sessionToken);
      if (team && req.method === 'GET' && url.pathname === '/api/team/session') {
        const session = team.session(sessionToken);
        if (!session) {
          if (cookieToken) clearPanelSessionCookie(req, res);
          return sendJson(res, 401, { error: 'Sua sessao expirou. Entre novamente.' });
        }
        return sendJson(res, 200, { ...session, cookieSession: Boolean(cookieToken) });
      }
      if (review && url.pathname.startsWith('/api/review/')) {
        if (!principal) return sendJson(res, 401, { error: 'Nao autorizado.' });
        if (!['root', 'admin'].includes(principal.role)) return sendJson(res, 403, { error: 'Apenas administradores podem revisar destinatários.' });
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Metodo nao permitido.' });
        const query = Object.fromEntries(url.searchParams);
        if (url.pathname === '/api/review/leads') return sendJson(res, 200, review.page(query));
        if (url.pathname === '/api/review/selection') return sendJson(res, 200, review.selection(query));
        return sendJson(res, 404, { error: 'Rota nao encontrada.' });
      }
      if (retention && url.pathname.startsWith('/api/retention/')) {
        if (!principal) return sendJson(res, 401, { error: 'Nao autorizado.' });
        if (!['root', 'admin'].includes(principal.role)) return sendJson(res, 403, { error: 'Apenas administradores podem limpar o histórico.' });
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Metodo nao permitido.' });
        const { json } = await readBody(req, 8192);
        const actor = { actorId: principal.id || 'root' };
        if (url.pathname === '/api/retention/preview') return sendJson(res, 200, retention.preview(json, actor));
        if (url.pathname === '/api/retention/confirm') return sendJson(res, 200, await retention.confirm(json, actor));
        return sendJson(res, 404, { error: 'Rota nao encontrada.' });
      }
      if (temperatureService && url.pathname === '/api/temperature/settings') {
        if (!principal) return sendJson(res, 401, { error: 'Nao autorizado.' });
        if (!['root', 'admin'].includes(principal.role)) return sendJson(res, 403, { error: 'Apenas administradores podem configurar a classificação.' });
        if (req.method === 'GET') return sendJson(res, 200, temperatureService.settings());
        if (req.method === 'PUT') { const { json } = await readBody(req, 128 * 1024); return sendJson(res, 200, temperatureService.configure(json, principal.id || 'root')); }
        return sendJson(res, 405, { error: 'Metodo nao permitido.' });
      }
      if (expansion && url.pathname.startsWith('/api/expansion/')) {
        if (!principal) return sendJson(res, 401, { error: 'Nao autorizado.' });
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Metodo nao permitido.' });
        attendance?.syncDispatched?.();
        const query = Object.fromEntries(url.searchParams);
        if (url.pathname === '/api/expansion/dashboard') return sendJson(res, 200, expansion.dashboard(query));
        if (url.pathname === '/api/expansion/remittances') return sendJson(res, 200, expansion.remittances(query));
        if (url.pathname === '/api/expansion/leads') return sendJson(res, 200, expansion.leads(query));
        const detail = url.pathname.match(/^\/api\/expansion\/remittances\/([^/]+)$/);
        if (detail) return sendJson(res, 200, expansion.remittance(decodeURIComponent(detail[1]), query));
        return sendJson(res, 404, { error: 'Rota nao encontrada.' });
      }
      if (team && req.method === 'PUT' && url.pathname === '/api/team/account') {
        if (!principal) return sendJson(res, 401, { error: 'Nao autorizado.' });
        const { json } = await readBody(req, 4096);
        const address = req.headers['x-connector-public'] === '1' ? req.headers['x-connector-client-ip'] || req.socket.remoteAddress : req.socket.remoteAddress;
        const result = await team.updateAccount(json, principal, address);
        clearPanelSessionCookie(req, res);
        return sendJson(res, 200, result);
      }
      if (team && req.method === 'POST' && url.pathname === '/api/team/logout') {
        if (!principal) {
          clearPanelSessionCookie(req, res);
          return sendJson(res, 401, { error: 'Nao autorizado.' });
        }
        team.logout(sessionToken);
        clearPanelSessionCookie(req, res);
        return sendJson(res, 200, { ok: true });
      }
      if (team && url.pathname === '/api/team/users' && req.method === 'GET') return sendJson(res, 200, team.listUsers(principal));
      if (team && url.pathname === '/api/team/users' && req.method === 'POST') { const { json } = await readBody(req, 4096); return sendJson(res, 201, await team.createUser(json, principal)); }
      const userMatch = url.pathname.match(/^\/api\/team\/users\/([^/]+)$/);
      if (team && userMatch && req.method === 'DELETE') return sendJson(res, 200, team.deleteUser(userMatch[1], principal));
      if (attendance && url.pathname.startsWith('/api/attendance/')) {
        if (!principal) return sendJson(res, 401, { error: 'Nao autorizado.' });
        const manage = () => { if (!['root', 'admin'].includes(principal.role)) throw Object.assign(new Error('Apenas administradores podem configurar o atendimento.'), { status: 403 }); };
        if (url.pathname === '/api/attendance/settings' && req.method === 'GET') return sendJson(res, 200, { ...attendance.settings(), instances: service.status().instances });
        if (url.pathname === '/api/attendance/settings' && req.method === 'PUT') { manage(); const { json } = await readBody(req); return sendJson(res, 200, attendance.configure(json)); }
        const lineMatch = url.pathname.match(/^\/api\/attendance\/lines\/([^/]+)$/);
        if (lineMatch && req.method === 'PUT') { manage(); const { json } = await readBody(req); return sendJson(res, 200, attendance.setLineRole(decodeURIComponent(lineMatch[1]), json.role)); }
        if (url.pathname === '/api/attendance/conversations' && req.method === 'GET') {
          attendance.syncDispatched?.();
          const query = { instance: url.searchParams.get('instance') || '', search: url.searchParams.get('search') || '', response: url.searchParams.get('response') || 'all' };
          const withContext = row => ({ ...row, ...(expansion ? { leadContext: expansion.context(row.id) } : {}) });
          if (url.searchParams.has('page') || url.searchParams.has('pageSize')) {
            const result = attendance.listPage({ ...query, page: url.searchParams.get('page') ?? undefined, pageSize: url.searchParams.get('pageSize') ?? undefined });
            return sendJson(res, 200, { ...result, items: result.items.map(withContext) });
          }
          return sendJson(res, 200, attendance.list(query).map(withContext));
        }
        if (url.pathname === '/api/attendance/conversations' && req.method === 'POST') { const { json } = await readBody(req); const messageQuery = url.searchParams.has('limit') || url.searchParams.has('before') ? { limit: url.searchParams.get('limit') ?? undefined, before: url.searchParams.get('before') ?? undefined } : undefined; return sendJson(res, 201, attendance.startConversation(json, messageQuery)); }
        const conversationDeletion = url.pathname.match(/^\/api\/attendance\/conversations\/([^/]+)\/deletion\/(preview|confirm)$/);
        if (conversationDeletion && req.method === 'POST' && retention) {
          manage();const [,id,action]=conversationDeletion;const conversationId=decodeURIComponent(id),context={actorId:principal.id||'root'};
          const {json}=await readBody(req);
          if(action==='preview')return sendJson(res,200,retention.previewConversation(conversationId,context));
          return sendJson(res,200,await retention.confirm({...json,conversationId},context));
        }
        const conversationMatch = url.pathname.match(/^\/api\/attendance\/conversations\/([^/]+)(?:\/(read|messages|forward|claim|release))?$/);
        if (conversationMatch) {
          const [, conversationId, action] = conversationMatch;
          const messageQuery = url.searchParams.has('limit') || url.searchParams.has('before') ? { limit: url.searchParams.get('limit') ?? undefined, before: url.searchParams.get('before') ?? undefined } : undefined;
          if (!action && req.method === 'GET') return sendJson(res, 200, { ...(messageQuery ? attendance.conversationPage(conversationId, messageQuery) : attendance.conversation(conversationId)), ...(expansion ? { leadContext: expansion.context(conversationId) } : {}) });
          if (action === 'read' && req.method === 'POST') return sendJson(res, 200, { ...attendance.markRead(conversationId, messageQuery), ...(expansion ? { leadContext: expansion.context(conversationId) } : {}) });
          if (action === 'claim' && req.method === 'POST') return sendJson(res, 200, { ...attendance.claim(conversationId, principal.id || 'root', messageQuery), ...(expansion ? { leadContext: expansion.context(conversationId) } : {}) });
          if (action === 'release' && req.method === 'POST') return sendJson(res, 200, { ...attendance.release(conversationId, principal.id || 'root', messageQuery), ...(expansion ? { leadContext: expansion.context(conversationId) } : {}) });
          if (action === 'messages' && req.method === 'POST') {
            const { json } = await readBody(req, 15 * 1024 * 1024);
            const message = await attendance.send(conversationId, { ...json, actorId: principal.id || 'root' });
            if ((json.audio || json.attachment) && mediaStore && ['sent', 'delivered', 'read'].includes(message.status)) {
              try { await mediaStore.put(attendance.mediaReference(conversationId, message.id).conversation, message, json.audio || json.attachment); }
              catch { message.audioCacheWarning = 'Audio enviado; copia local temporariamente indisponivel.'; }
            }
            return sendJson(res, 201, message);
          }
          if (action === 'forward' && req.method === 'POST') { const { json } = await readBody(req); return sendJson(res, 201, await attendance.forwarding(conversationId, { ...json, actorId: principal.id || 'root' })); }
        }
        const audioMatch = url.pathname.match(/^\/api\/attendance\/conversations\/([^/]+)\/messages\/([^/]+)\/(audio|media)$/);
        if (audioMatch && req.method === 'GET') {
          const { conversation, message } = attendance.mediaReference(audioMatch[1], audioMatch[2]);
          if (!message || !['audio', 'image', 'document'].includes(message.type) || (audioMatch[3] === 'audio' && message.type !== 'audio')) return sendJson(res, 404, { error: 'Arquivo indisponivel.' });
          if (mediaStore) {
            const { bytes, mimeType } = await mediaStore.get(conversation, message);
            const headers = { 'content-type': mimeType, 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
            if (audioMatch[3] === 'media') headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(message.fileName || (message.type === 'image' ? 'imagem' : 'arquivo'))}`;
            res.writeHead(200, headers);
            return res.end(bytes);
          }
          if (!message.mediaKey) return sendJson(res, 404, { error: 'Audio indisponivel.' });
          const media = await service.evolution.getAudio(conversation.instance, message.mediaKey);
          const mimeType = String(media.mimetype || media.mimeType || '').split(';')[0];
          const encoded = String(media.base64 || '').replace(/^data:[^;]+;base64,/, '');
          if (!['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/wav'].includes(mimeType) || encoded.length > 14 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Audio recebido invalido ou excede o limite.');
          const bytes = Buffer.from(encoded, 'base64');
          res.writeHead(200, { 'content-type': mimeType, 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          return res.end(bytes);
        }
        return sendJson(res, 404, { error: 'Rota nao encontrada.' });
      }
      if ((url.pathname.startsWith('/api/campaigns') || url.pathname.startsWith('/api/leads/deletion')) && !rootAuthorized && principal?.role !== 'admin') return sendJson(res, principal ? 403 : 401, { error: principal ? 'Apenas administradores podem gerenciar remessas e excluir contatos.' : 'Nao autorizado.' });
      if (!rootAuthorized && principal?.role !== 'admin' && !admin(req, res)) return;
      if (testSend && url.pathname.startsWith('/api/test-messages')) {
        if (req.method === 'GET' && url.pathname === '/api/test-messages/contacts') return sendJson(res, 200, testSend.contacts({ search: url.searchParams.get('search') || '', type: url.searchParams.get('type') || '' }));
        if (req.method === 'GET' && url.pathname === '/api/test-messages') return sendJson(res, 200, testSend.history());
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método não permitido.' });
        const { json } = await readBody(req, 20000);
        if (url.pathname === '/api/test-messages/preview') return sendJson(res, 200, testSend.preview(json));
        if (url.pathname === '/api/test-messages/send') return sendJson(res, 200, await testSend.send(json, principal?.id || 'root'));
        return sendJson(res, 404, { error: 'Rota não encontrada.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') return sendJson(res, 200, service.settings());
      if (req.method === 'PUT' && url.pathname === '/api/settings') { const { json } = await readBody(req); return sendJson(res, 200, service.configureSettings(json)); }
      if (req.method === 'GET' && url.pathname === '/api/status') { await service.refreshInstances?.({ maxAgeMs: 10000 }); return sendJson(res, 200, service.status()); }
      if (req.method === 'GET' && url.pathname === '/api/models') return sendJson(res, 200, service.listModels());
      if (req.method === 'GET' && url.pathname === '/api/models/variables') return sendJson(res, 200, service.modelVariables());
      if (req.method === 'POST' && url.pathname === '/api/models') { const { json } = await readBody(req); return sendJson(res, 201, service.saveModel(json)); }
      const modelMatch = url.pathname.match(/^\/api\/models\/([^/]+)$/);
      if (req.method === 'PUT' && modelMatch) { const { json } = await readBody(req); return sendJson(res, 200, service.saveModel(json, modelMatch[1])); }
      if (req.method === 'DELETE' && modelMatch) return sendJson(res, 200, service.deleteModel(modelMatch[1]));
      if (req.method === 'GET' && url.pathname === '/api/leads') return sendJson(res, 200, service.listLeads());
      if (leadDeletion && req.method === 'POST' && url.pathname === '/api/leads/deletion/preview') { const { json } = await readBody(req, 5 * 1024 * 1024); return sendJson(res, 200, leadDeletion.preview(json, { actorId: principal?.id || 'root' })); }
      if (leadDeletion && req.method === 'POST' && url.pathname === '/api/leads/deletion') { const { json } = await readBody(req); return sendJson(res, 200, leadDeletion.confirm(json, { actorId: principal?.id || 'root' })); }
      if (req.method === 'POST' && url.pathname === '/api/messages/preview') {
        const { json } = await readBody(req);
        return sendJson(res, 200, json.modelId ? service.previewMessage(json.leadId, json.senderName, json.continuationTemplate, json.modelId, json.modelVersion) : service.previewMessage(json.leadId, json.senderName, json.continuationTemplate));
      }
      if (req.method === 'POST' && url.pathname === '/api/leads/permission') { const { json } = await readBody(req, 5 * 1024 * 1024); validateReviewSelection(json, json.ids); return sendJson(res, 200, service.setLeadPermission(json.ids, json.permission, json.reason)); }
      if (req.method === 'POST' && url.pathname === '/api/instances') { const { json } = await readBody(req); return sendJson(res, 201, await service.addInstance(json.name)); }
      if (req.method === 'POST' && url.pathname === '/api/instances/refresh') return sendJson(res, 200, await service.refreshInstances());
      let match = url.pathname.match(/^\/api\/instances\/([^/]+)\/qr$/);
      if (req.method === 'GET' && match) return sendJson(res, 200, await service.qr(decodeURIComponent(match[1])));
      match = url.pathname.match(/^\/api\/instances\/([^/]+)\/qr\/status$/);
      if (req.method === 'GET' && match) return sendJson(res, 200, await service.qrStatus(decodeURIComponent(match[1])));
      match = url.pathname.match(/^\/api\/instances\/([^/]+)\/configure$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.updateInstance(match[1], json)); }
      match = url.pathname.match(/^\/api\/instances\/([^/]+)\/disconnect$/);
      if (req.method === 'POST' && match) return sendJson(res, 200, await service.disconnectInstance(decodeURIComponent(match[1])));
      match = url.pathname.match(/^\/api\/instances\/([^/]+)$/);
      if (req.method === 'DELETE' && match) return sendJson(res, 200, await service.deleteInstance(decodeURIComponent(match[1])));
      match = url.pathname.match(/^\/api\/instances\/([^/]+)\/primary$/);
      if (req.method === 'POST' && match) return sendJson(res, 200, service.setPrimaryInstance(match[1]));
      if (req.method === 'POST' && url.pathname === '/api/campaigns') { const { json } = await readBody(req); return sendJson(res, 201, service.createCampaign(json)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/resend\/recipients$/);
      if (req.method === 'GET' && match) return sendJson(res, 200, service.campaignResendCandidates(decodeURIComponent(match[1])));
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/resend\/preview$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.previewCampaignResend(decodeURIComponent(match[1]), json)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/resend$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 201, service.createCampaignResend(decodeURIComponent(match[1]), json)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)$/);
      if (req.method === 'PUT' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.updateCampaignDraft(decodeURIComponent(match[1]), json)); }
      if (req.method === 'DELETE' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.deleteCampaign(decodeURIComponent(match[1]), json, principal?.id || 'root')); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/deletion\/preview$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.previewCampaignDeletion(decodeURIComponent(match[1]), json, principal?.id || 'root')); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/pending\/preview$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.previewPendingCampaign(decodeURIComponent(match[1]), json)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/pending$/);
      if (req.method === 'PUT' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.updatePendingCampaign(decodeURIComponent(match[1]), json)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/activate$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req, 5 * 1024 * 1024); validateReviewSelection(json, json.leadIds); return sendJson(res, 200, service.activateCampaign(decodeURIComponent(match[1]), json.leadIds, json.expectedConfigurationVersion)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/pause$/);
      if (req.method === 'POST' && match) { service.pauseCampaign(match[1]); return sendJson(res, 200, { ok: true }); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/resume$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.resumeCampaign(decodeURIComponent(match[1]), json.expectedConfigurationVersion, json.acknowledgeFrozenModel === true)); }
      match = url.pathname.match(/^\/api\/campaigns\/([^/]+)\/routing$/);
      if (req.method === 'POST' && match) { const { json } = await readBody(req); return sendJson(res, 200, service.setCampaignRouting(match[1], json)); }
      return sendJson(res, 404, { error: 'Rota nao encontrada.' });
    } catch (error) {
      if (req.headers['x-connector-public'] === '1' && !error.status && error.code) return sendJson(res, 503, { error: 'Servico temporariamente indisponivel.' });
      const status = Number(error.status) || (String(error.message).includes('nao encontrad') ? 404 : 400);
      return sendJson(res, status, { error: error.message || 'Erro interno.' });
    }
  };
}
