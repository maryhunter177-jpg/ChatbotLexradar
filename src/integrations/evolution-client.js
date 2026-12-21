import { phonePeerKey } from '../domain/phone.js';

export class EvolutionClient {
  constructor({ baseUrl, apiKey, webhookUrl = '', webhookSecret = '', timeoutMs = 15000, fetchImpl = fetch }) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.webhookUrl = webhookUrl;
    this.webhookSecret = webhookSecret;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  configured() { return Boolean(this.baseUrl && this.apiKey); }

  async request(method, route, body, maxResponseBytes = 1024 * 1024) {
    if (!this.configured()) throw Object.assign(new Error('Evolution API nao configurada.'), { permanent: true });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${route}`, {
        method,
        headers: { apikey: this.apiKey, 'content-type': 'application/json; charset=utf-8', origin: 'http://127.0.0.1:3100' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const declared = Number(response.headers.get('content-length'));
      if (declared > maxResponseBytes) { await response.body?.cancel(); throw new Error('Resposta do provedor excede o limite.'); }
      const chunks = []; let received = 0;
      if (response.body) for await (const chunk of response.body) {
        received += chunk.length;
        if (received > maxResponseBytes) throw new Error('Resposta do provedor excede o limite.');
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 500) }; }
      if (!response.ok) {
        const error = new Error(`Evolution API respondeu HTTP ${response.status}.`);
        error.status = response.status;
        error.permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
        error.details = data;
        const rejections = data?.response?.message;
        if (response.status === 400 && route.startsWith('/message/sendText/') && body?.number && Array.isArray(rejections)) {
          error.recipientRejected = rejections.some(item => item?.exists === false &&
            [item.number, item.jid].some(value => /^55\d{10,11}(?:@s\.whatsapp\.net)?$/.test(String(value || '')) && phonePeerKey(String(value).split('@')[0]) === phonePeerKey(body.number)));
        }
        throw error;
      }
      return data;
    } finally { clearTimeout(timer); }
  }

  createInstance(name) {
    // The panel supports individual conversations. Ignore group traffic in the
    // connector as well, so group history cannot occupy its receive queue.
    const payload = { instanceName: name, qrcode: true, integration: 'WHATSAPP-BAILEYS', groupsIgnore: true, syncFullHistory: false };
    if (this.webhookUrl) {
      payload.webhook = {
        enabled: true,
        url: this.webhookUrl,
        byEvents: false,
        base64: false,
        events: ['QRCODE_UPDATED', 'MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'SEND_MESSAGE_UPDATE', 'CONNECTION_UPDATE'],
        headers: this.webhookSecret ? { 'x-webhook-secret': this.webhookSecret } : {}
      };
      // Compatibilidade com o contrato anterior da linha 2.3.
      payload.webhookUrl = this.webhookUrl;
      payload.webhookByEvents = false;
      payload.webhookEvents = payload.webhook.events;
    }
    return this.request('POST', '/instance/create', payload);
  }
  connect(name) { return this.request('GET', `/instance/connect/${encodeURIComponent(name)}`); }
  logout(name) { return this.request('DELETE', `/instance/logout/${encodeURIComponent(name)}`); }
  deleteInstance(name) { return this.request('DELETE', `/instance/delete/${encodeURIComponent(name)}`); }
  connectionState(name) { return this.request('GET', `/instance/connectionState/${encodeURIComponent(name)}`); }
  fetchInstances() { return this.request('GET', '/instance/fetchInstances'); }
  sendText(name, number, text) { return this.request('POST', `/message/sendText/${encodeURIComponent(name)}`, { number, text }); }
  sendAudio(name, number, base64, mimeType) {
    return this.request('POST', `/message/sendWhatsAppAudio/${encodeURIComponent(name)}`, { number, audio: base64, encoding: true });
  }
  sendMedia(name, number, attachment, caption = '') {
    return this.request('POST', `/message/sendMedia/${encodeURIComponent(name)}`, {
      number, mediatype: attachment.mimeType.startsWith('image/') ? 'image' : 'document',
      mimetype: attachment.mimeType, fileName: attachment.fileName,
      media: attachment.base64, caption,
    });
  }
  getAudio(name, key) { return this.request('POST', `/chat/getBase64FromMediaMessage/${encodeURIComponent(name)}`, { message: { key }, convertToMp4: false }, 15 * 1024 * 1024); }
}
