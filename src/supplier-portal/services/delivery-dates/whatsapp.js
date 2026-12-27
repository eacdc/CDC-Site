/**
 * The supplier groups' WhatsApp number, through Maytapi.
 *
 * The office monitor's number (Manu, 27 Dec 2026), unless SP_WA_PHONE_ID names
 * another Maytapi phone. While it is shared, a block by WhatsApp stops the
 * monitor's alerts too, and the number is also in groups that have nothing to
 * do with suppliers: groups.js keeps the office's own groups out.
 *
 *   SP_WA_PHONE_ID        optional: a phone of its own for the supplier groups
 *   SP_WA_ENABLED=true    read the groups and run the outbox
 *   SP_WA_SEND=on         really send PO PDFs; anything else records what would have gone
 *   SP_WA_AUTOSAVE=on     save a date by itself when every check passes;
 *                         off, a buyer confirms every date (the pilot)
 */

import { config } from '../../../whatsapp-monitor/config.js';
import { maytapi, MaytapiError } from '../../../whatsapp-monitor/maytapi/client.js';

export { MaytapiError };

const flag = (name, on) => String(process.env[name] || '').trim().toLowerCase() === on;
const monitorPhone = () => String(config.maytapi.phoneId || '').trim();
export const phoneId = () => String(process.env.SP_WA_PHONE_ID || '').trim() || monitorPhone();

export function waSettings() {
  const configured = Boolean(phoneId() && config.maytapi.productId && config.maytapi.token);
  const enabled = configured && flag('SP_WA_ENABLED', 'true');
  return {
    configured,
    sharedPhone: configured && phoneId() === monitorPhone(),
    enabled,
    sending: enabled && flag('SP_WA_SEND', 'on'),
    autoSave: flag('SP_WA_AUTOSAVE', 'on'),
  };
}

const scope = () => `${config.maytapi.productId}/${phoneId()}`;

export const wa = {
  status: () => maytapi.request(`${scope()}/status`),
  groups: () => maytapi.request(`${scope()}/getGroups`),
  messages: (groupId, { count, page } = {}) => maytapi.request(
    `${scope()}/getMessages/${encodeURIComponent(groupId)}?count=${Number(count) || 25}&page=${Number(page) || 0}`,
    {}, { retries: config.maytapi.pollRetries },
  ),
  // One try each: a send that timed out may still have gone, and the outbox decides about that.
  sendText: (groupId, message) => maytapi.request(`${scope()}/sendMessage`, {
    method: 'POST', body: JSON.stringify({ to_number: groupId, type: 'text', message }),
  }, { retries: 1 }),
  sendFile: (groupId, { url, fileName, caption }) => maytapi.request(`${scope()}/sendMessage`, {
    method: 'POST', body: JSON.stringify({ to_number: groupId, type: 'media', message: url, filename: fileName, text: caption }),
  }, { retries: 1 }),
};
