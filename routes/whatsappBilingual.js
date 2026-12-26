const express = require('express');
const router = express.Router();

const LANG_NAMES = {
  hi: 'Hindi',
  hinglish: 'Hinglish (Hindi in Roman English)',
  en: 'English',
  ta: 'Tamil',
  te: 'Telugu',
  kn: 'Kannada',
  ml: 'Malayalam',
  mr: 'Marathi',
  gu: 'Gujarati',
  bn: 'Bengali',
  pa: 'Punjabi',
};

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || 'bs_sangnex_verify';

async function sbFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function callGemini(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini error ${res.status}`);
  const data = await res.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

async function detectAndTranslate(text, targetLang) {
  const toName = LANG_NAMES[targetLang] || 'Hindi';
  const prompt = `Detect the language of this WhatsApp buyer message and translate it into ${toName}.
Keep numbers, quantities, prices, GST, HSN, and model specs in English digits.
Return ONLY valid JSON:
{"detected_lang":"en|hi|ta|te|kn|ml|mr|gu|bn|pa","translated":""}

Message:
${text}`;
  const raw = await callGemini(prompt);
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      return {
        detected_lang: parsed.detected_lang || 'en',
        translated: parsed.translated || text,
      };
    } catch (e) {}
  }
  return { detected_lang: 'en', translated: text };
}

async function translateToLang(text, fromLang, toLang) {
  if (!toLang || fromLang === toLang) return text;
  const fromName = LANG_NAMES[fromLang] || 'Hindi or English';
  const toName = LANG_NAMES[toLang] || 'English';
  const prompt = `Translate this supplier business reply from ${fromName} to ${toName}.
Keep numbers, prices (e.g. Rs. 1,500), quantities (e.g. 500 kg), GST, HSN, and model specs in English digits.
Return ONLY the translated message text.

Message:
${text}`;
  const out = await callGemini(prompt);
  return out || text;
}

async function sendMetaWhatsApp(phoneNumberId, accessToken, toPhone, bodyText) {
  const digits = String(toPhone || '').replace(/\D/g, '');
  const recipient = digits.length === 10 ? `91${digits}` : digits;
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'text',
      text: { body: bodyText },
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Meta send failed');
  return data;
}

// 1) Meta Webhook Verification
router.get('/whatsapp/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === META_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// 2) Incoming Buyer WhatsApp Message -> Auto-Detect -> Translate to Seller Language
router.post('/whatsapp/webhook', async (req, res) => {
  res.sendStatus(200); // Meta expects fast 200 OK
  try {
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg || msg.type !== 'text') return;

    const phoneNumberId = value?.metadata?.phone_number_id;
    const buyerPhone = msg.from;
    const buyerName = value?.contacts?.[0]?.profile?.name || 'WhatsApp Buyer';
    const originalText = msg.text?.body?.trim() || '';
    if (!phoneNumberId || !buyerPhone || !originalText) return;

    // Find seller integration matching this WhatsApp Phone Number ID
    const integrations = await sbFetch(`integrations?provider=eq.whatsapp&is_enabled=eq.true&select=*`);
    const matched = (integrations || []).find(
      (i) => String(i.credentials?.phone_number_id || '') === String(phoneNumberId)
    );
    if (!matched) return;

    const clients = await sbFetch(`clients?id=eq.${matched.client_id}&select=id,preferred_language`);
    const seller = clients?.[0];
    if (!seller) return;

    const sellerLang = seller.preferred_language || 'hi';
    const { detected_lang, translated } = await detectAndTranslate(originalText, sellerLang);

    // Save/update lead with buyer language + translated text
    const existingLeads = await sbFetch(
      `leads?client_id=eq.${seller.id}&buyer_phone=eq.${encodeURIComponent(buyerPhone)}&order=created_at.desc&limit=1`
    );

    let leadId = existingLeads?.[0]?.id;
    if (leadId) {
      await sbFetch(`leads?id=eq.${leadId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          buyer_lang: detected_lang,
          original_message: originalText,
          translated_message: translated,
        }),
      });
    } else {
      const inserted = await sbFetch('leads', {
        method: 'POST',
        body: JSON.stringify({
          client_id: seller.id,
          source: 'whatsapp',
          buyer_name: buyerName,
          buyer_phone: buyerPhone,
          product_name: translated.slice(0, 120),
          reply_status: 'pending',
          buyer_lang: detected_lang,
          original_message: originalText,
          translated_message: translated,
        }),
      });
      leadId = inserted?.[0]?.id;
    }

    await sbFetch('message_logs', {
      method: 'POST',
      body: JSON.stringify({
        client_id: seller.id,
        lead_id: leadId || null,
        direction: 'inbound',
        buyer_lang: detected_lang,
        original_text: originalText,
        translated_text: translated,
      }),
    });
  } catch (err) {
    console.error('WhatsApp webhook error:', err.message);
  }
});

// 3) Seller Reply (in Seller Language) -> Translate to Buyer Language -> Send on WhatsApp
router.post('/whatsapp/reply', async (req, res) => {
  try {
    const { clientId, leadId, buyerPhone, replyText, buyerLang, sellerLang } = req.body || {};
    if (!clientId || !buyerPhone || !replyText) {
      return res.status(400).json({ error: 'clientId, buyerPhone and replyText are required' });
    }

    const integrations = await sbFetch(
      `integrations?client_id=eq.${clientId}&provider=eq.whatsapp&is_enabled=eq.true&select=*`
    );
    const wa = integrations?.[0]?.credentials;
    if (!wa?.phone_number_id || !wa?.access_token) {
      return res.status(400).json({ error: 'WhatsApp Cloud API is not connected for this client' });
    }

    const targetLang = buyerLang || 'en';
    const translatedReply = await translateToLang(replyText.trim(), sellerLang || 'hi', targetLang);

    await sendMetaWhatsApp(wa.phone_number_id, wa.access_token, buyerPhone, translatedReply);

    await sbFetch('message_logs', {
      method: 'POST',
      body: JSON.stringify({
        client_id: clientId,
        lead_id: leadId || null,
        direction: 'outbound',
        buyer_lang: targetLang,
        original_text: replyText.trim(),
        translated_text: translatedReply,
      }),
    });

    if (leadId) {
      await sbFetch(`leads?id=eq.${leadId}`, {
        method: 'PATCH',
        body: JSON.stringify({ reply_status: 'sent' }),
      });
    }

    return res.json({
      success: true,
      buyer_lang: targetLang,
      original_reply: replyText.trim(),
      sent_text: translatedReply,
    });
  } catch (err) {
    console.error('WhatsApp reply error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
