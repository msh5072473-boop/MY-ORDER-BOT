import { getSetting, notify as dbNotify, logEvent } from './db.js';
import { decryptText } from './crypto.js';

// Phone notification via Telegram Bot (bot token + chat id are owner settings,
// encrypted at rest). Also records every notification in-app so the Android
// app / dashboard shows it even if Telegram is not configured.

export async function sendPhoneNotification(type, title, body, orderId = null) {
  dbNotify(type, title, body);
  logEvent(orderId, type === 'success' ? 'success' : 'notify', `${title}${body ? ' — ' + body : ''}`);

  const botToken = decryptText(getSetting('telegram_bot_token_enc')) || '';
  const chatId = getSetting('telegram_chat_id') || '';
  if (!botToken || !chatId) return { sent: false, reason: 'telegram_not_configured' };
  try {
    const text = body ? `${title}\n${body}` : title;
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      logEvent(orderId, 'warn', `Telegram notification failed (HTTP ${res.status}).`);
      return { sent: false, reason: `telegram_http_${res.status}` };
    }
    return { sent: true };
  } catch (e) {
    logEvent(orderId, 'warn', `Telegram notification failed: ${e.message}`);
    return { sent: false, reason: e.message };
  }
}
