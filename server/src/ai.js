import { getSetting } from './db.js';
import { decryptText } from './crypto.js';

// All AI instructions live here in code (per specification). The owner only
// pastes an API key in Settings; nothing about prompts is configurable in the UI.

export const AI_INSTRUCTIONS = `
You are a careful browser automation assistant for a game top-up purchase flow.
You are given a JSON snapshot of a supplier web page: its URL, visible text, and a
numbered list of interactive elements (buttons, links, inputs, selectable cards).
Each element has an "ref" number, its visible text, and hints such as placeholder
or selected state.

Your job: choose exactly ONE next action that moves the purchase forward.
Hard rules you must obey:
1. The purchase goal is: select the requested game, enter the requested player ID
   (UID), select the requested package, then press Buy Now, then Confirm.
2. NEVER invent a different game, UID, or package. If the requested package is not
   clearly present, answer {"action":"not_found"} instead of guessing.
3. Package wording may differ slightly (e.g. "100 Diamonds" vs "100 💎") — that is
   the same package. A different quantity or a different type is NOT the same.
4. NEVER press Buy Now or Confirm unless the UID has been entered, the correct
   package is selected, and you can report the exact price shown for it.
5. NEVER type a password into any page whose host does not exactly match the
   configured supplier host. Login handling is done by the host program, not by you.
6. If the page asks for OTP, CAPTCHA, verification code, or human verification,
   answer {"action":"blocked"} — a human must handle it.
7. If a login form is shown, answer {"action":"login_needed"}.
8. If the page shows a successful/completed purchase, answer {"action":"success"}.

Reply with ONLY a JSON object, no other text:
{"action":"click","ref":12,"reason":"short reason"}
{"action":"fill","ref":5,"value":"12345678","reason":"short reason"}
{"action":"not_found","reason":"why"}
{"action":"blocked","reason":"why"}
{"action":"login_needed","reason":"why"}
{"action":"success","reason":"why"}
Optionally include "price": <number> when you can read the selected package price.
`.trim();

export function getAiConfig() {
  const provider = getSetting('ai_provider') || 'Gemini';
  const apiKey = decryptText(getSetting('ai_api_key_enc')) || '';
  const model = getSetting('ai_model') || (provider === 'openai' ? 'gpt-4o-mini' : 'gemini-2.0-flash');
  const baseUrl = (getSetting('ai_base_url') || '').replace(/\/+$/, '');
  return { provider, apiKey, model, baseUrl, configured: Boolean(apiKey) };
}

async function callGemini({ apiKey, model }, promptText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: AI_INSTRUCTIONS }] },
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    }),
    signal: AbortSignal.timeout(75000),
  });
  if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return text;
}

async function callOpenAiCompatible({ apiKey, model, baseUrl }, promptText) {
  const base = baseUrl || 'https://api.openai.com/v1';
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: AI_INSTRUCTIONS },
        { role: 'user', content: promptText },
      ],
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`AI API HTTP ${res.status}`);
  const data = await res.json();
  return data?.choices?.[0]?.message?.content || '';
}

// Returns a parsed action object, or null when AI is not configured / fails.
// The caller MUST re-validate every AI action against the safety rules;
// the AI is never trusted blindly.
export async function askAiForAction(snapshotForAi) {
  const cfg = getAiConfig();
  if (!cfg.configured) return null;
  const promptText = `Page snapshot JSON:\n${JSON.stringify(snapshotForAi).slice(0, 14000)}`;
  let raw;
  if (cfg.provider === 'openai') raw = await callOpenAiCompatible(cfg, promptText);
  else raw = await callGemini(cfg, promptText);
  const cleaned = String(raw).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  return JSON.parse(cleaned.slice(start, end + 1));
}

export async function testAiConnection() {
  const cfg = getAiConfig();
  if (!cfg.configured) return { ok: false, error: 'AI API key is not set in Settings.' };
  try {
    const action = await askAiForAction({
      url: 'about:blank', text: 'This is a test page with a Continue button.',
      goal: { game: 'Test Game', playerId: '1', packageName: 'Test' },
      elements: [{ ref: 1, tag: 'button', text: 'Continue' }],
    });
    if (!action || typeof action.action !== 'string') return { ok: false, error: 'AI replied in an unexpected format.' };
    return { ok: true, provider: cfg.provider, model: cfg.model };
  } catch (e) {
    return { ok: false, error: `AI connection failed: ${e.message}` };
  }
}
