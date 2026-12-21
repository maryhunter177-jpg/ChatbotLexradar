import { phonePeerKey } from './phone.js';

// Phone aliases belong to the same chat only on the same WhatsApp line.
export function sameConversationPeer(a, b) {
  return a.instance === b.instance && Boolean(phonePeerKey(a.phone)) && phonePeerKey(a.phone) === phonePeerKey(b.phone);
}

export function peerMessages(conversations, conversation) {
  const seen = new Set(), messages = [];
  for (const peer of conversations) {
    if (!sameConversationPeer(peer, conversation)) continue;
    for (const message of peer.messages || []) {
      const key = message.externalId ? `${message.direction}:${message.externalId}` : message.id;
      if (seen.has(key)) continue;
      seen.add(key); messages.push(message);
    }
  }
  return messages.sort((a, b) => (Date.parse(a.originalAt || a.at) || 0) - (Date.parse(b.originalAt || b.at) || 0));
}
