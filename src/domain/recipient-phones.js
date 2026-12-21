import { uniquePhones, phonePeerKey } from './phone.js';

export function recipientPhoneConfiguration(policy, firstPhone, phones = []) {
  if (policy !== 'fallback_three') return {};
  const seen = new Set();
  const recipientPhones = uniquePhones([firstPhone, ...phones]).filter(phone => {
    const key = phonePeerKey(phone);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  }).slice(0, 3);
  return { recipientPhones, recipientPhoneIndex: 0, recipientPhoneAttempts: [], phoneAttemptCount: 0 };
}

export function nextRecipientPhone(job, state) {
  if (!Array.isArray(job.recipientPhones) || job.recipientPhones.length > 3) return '';
  const lead = state.leads.find(item => item.id === job.leadId);
  if (!lead || lead.contactPermission !== 'approved') return '';
  const attempted = new Set([job.phone, ...(job.recipientPhoneAttempts || []).map(item => item.phone)].map(phonePeerKey));
  const suppressed = new Set((state.suppressedPhones || []).map(phonePeerKey));
  const usedByOthers = new Set(state.jobs.filter(other => other.campaignId === job.campaignId && other.id !== job.id)
    .flatMap(other => [other.phone, ...(other.recipientPhoneAttempts || []).map(item => item.phone)]).map(phonePeerKey));
  return job.recipientPhones.slice(Number(job.recipientPhoneIndex || 0) + 1).find(phone => {
    const key = phonePeerKey(phone);
    return lead.phones.includes(phone) && !attempted.has(key) && !suppressed.has(key) && !usedByOthers.has(key);
  }) || '';
}
