'use strict';
// services/smsService.js — sends SMS through Termii (Node 18+ for fetch)
const { TERMII_API_KEY, TERMII_BASE_URL, TERMII_SENDER_ID, TERMII_CHANNEL = 'dnd' } = process.env;

function toIntl(phone) {
  const d = String(phone || '').split(/[,/;]/)[0].replace(/\D/g, '');
  if (/^0\d{10}$/.test(d)) return '234' + d.slice(1);
  if (/^234\d{10}$/.test(d)) return d;
  return null;
}

async function sendSms(phone, message) {
  if (!TERMII_API_KEY || !TERMII_BASE_URL || !TERMII_SENDER_ID) throw new Error('SMS is not configured');
  const to = toIntl(phone);
  if (!to) throw new Error('No valid Nigerian phone number');
  const r = await fetch(`${TERMII_BASE_URL.replace(/\/$/, '')}/api/sms/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: TERMII_API_KEY, to, from: TERMII_SENDER_ID, sms: message, type: 'plain', channel: TERMII_CHANNEL }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.message_id) throw new Error(data.message || `SMS failed (${r.status})`);
}

module.exports = { sendSms };
