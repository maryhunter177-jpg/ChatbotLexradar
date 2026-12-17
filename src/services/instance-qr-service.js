const connected = state => ['open', 'connected'].includes(state);
const SESSION_MS = 180000;

function qrImage(response) {
  const source = response?.base64 || response?.qrcode?.base64 || '';
  if (!source) return '';
  if (typeof source !== 'string' || source.length > 1400000) throw Object.assign(new Error('O provedor retornou um QR Code inválido.'), { status: 502 });
  const encoded = source.replace(/^data:image\/png;base64,/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw Object.assign(new Error('O provedor retornou um QR Code inválido.'), { status: 502 });
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 24 || bytes.length > 1024 * 1024 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.toString('ascii', 12, 16) !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) || bytes.readUInt32BE(16) > 2048 || bytes.readUInt32BE(20) > 2048) {
    throw Object.assign(new Error('O provedor retornou um QR Code inválido.'), { status: 502 });
  }
  return `data:image/png;base64,${encoded}`;
}

// Pairing is explicitly started by the operator. Polling observes only that
// short-lived attempt; it never logs out, deletes or reconnects a closed line.
export class InstanceQrService {
  constructor({ store, evolution, clock = () => new Date(), assertAvailable }) {
    Object.assign(this, { store, evolution, clock, assertAvailable });
    this.sessions = new Map();
    this.requests = new Map();
  }

  invalidate(name) { this.sessions.delete(name); }

  async read(name, { start = false } = {}) {
    const line = this.assertAvailable(name);
    if (this.requests.has(name)) return this.requests.get(name);
    let session = this.sessions.get(name);
    if (!start && (!session || session.expiresAt <= this.clock().getTime())) {
      this.invalidate(name);
      return { status: 'expired', state: line.state, base64: '', message: 'A tentativa de conexão expirou. Clique em Reconectar (QR Code) para tentar novamente.' };
    }
    if (start) {
      session = { expiresAt: this.clock().getTime() + SESSION_MS };
      this.sessions.set(name, session);
    }
    const pending = (async () => {
      try {
        const connection = await this.evolution.connectionState(name);
        this.assertAvailable(name);
        const state = connection?.instance?.state || connection?.state;
        if (this.sessions.get(name) !== session && !connected(state)) return { status: 'expired', base64: '' };
        if (!['open', 'connected', 'close', 'connecting', 'created'].includes(state)) throw Object.assign(new Error('Não foi possível confirmar a conexão. Tente novamente em instantes.'), { status: 503 });
        this.store.update(saved => {
          const live = saved.instances.find(item => item.id === line.id && !item.deletedAt);
          if (live) { live.state = state; live.lastHealthAt = this.clock().toISOString(); }
        });
        if (connected(state)) {
          this.invalidate(name);
          if (start) throw Object.assign(new Error('A linha já está conectada. Não é necessário ler outro QR Code.'), { status: 409 });
          return { status: 'connected', state, base64: '' };
        }
        if (!start && state !== 'connecting') {
          this.invalidate(name);
          return { status: 'closed', state, base64: '', message: 'A conexão não foi concluída. Clique em Reconectar (QR Code) para uma nova tentativa.' };
        }
        const response = await this.evolution.connect(name);
        this.assertAvailable(name);
        if (connected(line.state)) { this.invalidate(name); return { status: 'connected', state: line.state, base64: '' }; }
        if (this.sessions.get(name) !== session || session.expiresAt <= this.clock().getTime()) return { status: 'expired', base64: '' };
        if (response?.error) throw Object.assign(new Error('O provedor não conseguiu iniciar a conexão. Tente novamente em instantes.'), { status: 502 });
        const resultState = response?.instance?.state || response?.state;
        if (connected(resultState)) {
          this.invalidate(name);
          this.store.update(saved => { const live = saved.instances.find(item => item.id === line.id && !item.deletedAt); if (live) live.state = resultState; });
          return { status: 'connected', state: resultState, base64: '' };
        }
        const base64 = qrImage(response);
        return { status: base64 ? 'qr' : 'waiting', state: 'connecting', base64, refreshAfterMs: 3000, sessionExpiresAt: new Date(session.expiresAt).toISOString(), message: base64 ? 'Escaneie pelo WhatsApp em Aparelhos conectados. O código será atualizado automaticamente.' : 'Aguardando o provedor gerar um novo QR Code…' };
      } catch (error) {
        if (start) this.invalidate(name);
        throw error;
      }
    })();
    this.requests.set(name, pending);
    try { return await pending; }
    finally { this.requests.delete(name); }
  }
}
