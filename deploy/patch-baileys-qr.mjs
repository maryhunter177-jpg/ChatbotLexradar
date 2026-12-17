import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// Backport of WhiskeySockets/Baileys PR #3020 (merged 2026-12-08).
// This deliberately preserves Evolution 2.3.7's dependency graph, session schema
// and four-part QR encoding. Only the companion registration refresh is added.
export const PAIRING_UPSTREAM = 'https://github.com/WhiskeySockets/Baileys/pull/3020';
const hash = value => createHash('sha256').update(value).digest('hex');
const expected = {
  socket: 'd7e121951ae786d39fb729e193816515869e6ca96babf386515b54de07ef7d61',
  receive: '8b9329ddf95fa7a1785826d8861af236f5f055ff22a5ed1ce52afdf9565d873e'
};
function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error('Provider source differs from the reviewed pairing patch.');
  return source.replace(before, after);
}
export function patchPairingSource(socket, receive) {
  if (hash(socket) !== expected.socket || hash(receive) !== expected.receive) throw new Error('Unreviewed provider code; pairing patch refused.');
  socket = once(socket, '    let qrTimer;', '    let qrTimer;\n    let refreshPairingQR;');
  socket = once(socket, '        clearTimeout(qrTimer);\n        ws.removeAllListeners', '        clearTimeout(qrTimer);\n        refreshPairingQR = undefined;\n        ws.removeAllListeners');
  socket = once(socket, '        const advB64 = creds.advSecretKey;', `        let currentRef;
        const renderQR = (ref) => {
            const qr = [ref, noiseKeyB64, identityKeyB64, creds.advSecretKey].join(',');
            ev.emit('connection.update', { qr });
        };
        refreshPairingQR = () => {
            if (currentRef && ws.isOpen) renderQR(currentRef);
        };`);
  socket = once(socket, `            const ref = refNode.content.toString('utf-8');
            const qr = [ref, noiseKeyB64, identityKeyB64, advB64].join(',');
            ev.emit('connection.update', { qr });`, `            currentRef = refNode.content.toString('utf-8');
            renderQR(currentRef);`);
  socket = once(socket, '    // device paired for the first time', `    // Upstream PR #3020: WhatsApp can retire the unpaired companion's adv secret.
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) {
            logger.warn('companion_reg_refresh without an expected child, ignoring');
            return;
        }
        if (creds.me || !refreshPairingQR) return;
        creds.advSecretKey = randomBytes(32).toString('base64');
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });
        logger.info('rotated adv secret on companion_reg_refresh');
        refreshPairingQR();
    });
    // device paired for the first time`);
  socket = once(socket, '        clearTimeout(qrTimer); // will never happen', '        refreshPairingQR = undefined;\n        clearTimeout(qrTimer); // will never happen');
  // In rc.9 notification acks already avoid creds.me. Guard the optional message
  // sender too, matching upstream's safe handling of an unpaired companion.
  receive = once(receive, "        if (tag === 'message' && getBinaryNodeChild({ tag, attrs, content }, 'unavailable')) {\n            stanza.attrs.from = authState.creds.me.id;", "        if (tag === 'message' && authState.creds.me?.id && getBinaryNodeChild({ tag, attrs, content }, 'unavailable')) {\n            stanza.attrs.from = authState.creds.me.id;");
  return { socket, receive };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const directory = path.resolve(process.argv[2] || '/evolution/node_modules/baileys/lib/Socket');
  const socket = fs.readFileSync(path.join(directory, 'socket.js'), 'utf8');
  const receive = fs.readFileSync(path.join(directory, 'messages-recv.js'), 'utf8');
  const patched = patchPairingSource(socket, receive);
  fs.writeFileSync(path.join(directory, 'socket.js'), patched.socket);
  fs.writeFileSync(path.join(directory, 'messages-recv.js'), patched.receive);
  console.log(JSON.stringify({ pairingPatch: true, upstream: PAIRING_UPSTREAM, socketBefore: hash(socket), socketAfter: hash(patched.socket), receiveBefore: hash(receive), receiveAfter: hash(patched.receive), schemaChanged: false }));
}
