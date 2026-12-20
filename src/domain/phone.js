export function normalizeBrazilianMobile(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!digits.startsWith('55') && (digits.length === 10 || digits.length === 11)) digits = `55${digits}`;
  if (!/^55\d{10,11}$/.test(digits)) return '';
  const local = digits.slice(2);
  const ddd = Number(local.slice(0, 2));
  if (ddd < 11 || ddd > 99) return '';
  return digits;
}

export function uniquePhones(values = []) {
  return [...new Set(values.map(normalizeBrazilianMobile).filter(Boolean))];
}

// WhatsApp may identify the same Brazilian mobile with or without its ninth
// digit. Keep the original phone for sending and use this key only for lookup.
export function phonePeerKey(value) {
  const phone = normalizeBrazilianMobile(value);
  return /^55\d{2}9[6-9]\d{7}$/.test(phone) ? phone.slice(0, 4) + phone.slice(5) : phone;
}

export function directMessagePhone(data = {}) {
  const remote = String(data.key?.remoteJid || '');
  if (remote.endsWith('@s.whatsapp.net')) return normalizeBrazilianMobile(remote.split('@')[0].split(':')[0]);
  if (!remote.endsWith('@lid')) return '';
  const candidates = [data.senderPn, data.key?.remoteJidAlt, data.remoteJidAlt, data.key?.senderPn]
    .filter(value => /^\d+(?:@s\.whatsapp\.net)?$/.test(String(value || '')))
    .map(value => normalizeBrazilianMobile(String(value).split('@')[0])).filter(Boolean);
  return new Set(candidates.map(phonePeerKey)).size === 1 ? candidates[0] : '';
}

export function maskPhone(value) {
  const phone = normalizeBrazilianMobile(value);
  return phone ? `${phone.slice(0, 4)}*****${phone.slice(-4)}` : '';
}
