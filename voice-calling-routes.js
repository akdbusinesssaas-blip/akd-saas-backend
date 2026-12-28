import express from 'express';
import { createClient } from '@supabase/supabase-js';

const router = express.Router();

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function askGeminiShort(prompt) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  for (const model of GEMINI_MODELS) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 120, temperature: 0.4 }
          })
        }
      );
      if (!resp.ok) continue;
      const json = await resp.json();
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) return text;
    } catch (_) {}
  }
  return null;
}

// 1) Web Voice AI Link: load seller greeting & settings
router.get('/api/voice/session', async (req, res) => {
  const sellerId = String(req.query.seller || '').trim();
  if (!sellerId) return res.status(400).json({ error: 'seller parameter required' });

  const { data, error } = await supabase
    .from('voice_sellers')
    .select('id, client_id, company_name, language, greeting, system_prompt, plan')
    .eq('id', sellerId)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Seller not found' });
  res.json(data);
});

// 2) Generate 1-2 sentence AI reply via Gemini (supports 11 Indian languages)
router.post('/api/voice/reply', async (req, res) => {
  const { seller_id, buyer_text, history = [] } = req.body || {};
  if (!buyer_text) return res.status(400).json({ error: 'buyer_text required' });

  const { data: seller } = await supabase
    .from('voice_sellers')
    .select('company_name, system_prompt, language')
    .eq('id', seller_id)
    .maybeSingle();

  const recentTurns = history
    .slice(-6)
    .map((m) => `${m.role === 'ai' ? 'Agent' : 'Buyer'}: ${m.text}`)
    .join('\n');

  const prompt = [
    seller?.system_prompt ||
      `You are a polite B2B sales assistant for ${seller?.company_name || 'our company'}.`,
    'Rule: Reply strictly in 1 or 2 short natural sentences in the same language as the buyer (supports Hindi/Hinglish and all 11 Indian languages). Ask for product quantity, delivery city, or WhatsApp quotation if missing.',
    recentTurns ? `Recent call:\n${recentTurns}` : '',
    `Buyer: ${buyer_text}`,
    'Agent:'
  ].filter(Boolean).join('\n');

  const reply = await askGeminiShort(prompt);
  res.json({
    reply: reply || 'Ji bilkul! Aapka inquiry note ho gaya hai, hamari team jald WhatsApp par quotation bhej degi.'
  });
});

// 3) Save call transcript, AI summary & sync to public.leads (exact column names)
router.post('/api/voice/log-call', async (req, res) => {
  const {
    seller_id,
    caller_name = 'Voice AI Caller',
    caller_phone = '',
    channel = 'web_ai',
    duration_sec = 0,
    transcript = [],
    buyer_lang = 'hi',
    next_follow_up = null
  } = req.body || {};

  const { data: seller } = await supabase
    .from('voice_sellers')
    .select('client_id, company_name')
    .eq('id', seller_id)
    .maybeSingle();

  const buyerText = transcript
    .filter((m) => m.role === 'buyer')
    .map((m) => m.text)
    .join(' ');

  const quoteRequested = /price|rate|quote|quotation|pdf|pcs|piece|kitna/i.test(buyerText);
  const autoSummary = buyerText
    ? await askGeminiShort(
        `Summarize this B2B buyer call in 1 short English line (product, quantity, city, quote need): ${buyerText}`
      )
    : `Voice call logged (${duration_sec}s).`;

  const finalSummary = autoSummary || buyerText.slice(0, 140) || `Voice call (${duration_sec}s)`;

  const { error: logErr } = await supabase.from('voice_call_logs').insert({
    seller_id,
    caller_name,
    caller_phone,
    channel,
    duration_sec,
    transcript,
    summary: finalSummary,
    quote_requested: quoteRequested,
    quote_sent: false,
    next_follow_up
  });

  if (logErr) return res.status(500).json({ error: logErr.message });

  // Sync lead into BS Sangnex CRM leads table using existing schema columns
  let crmSynced = false;
  let crmError = null;
  if (seller?.client_id) {
    const { error: leadErr } = await supabase.from('leads').insert({
      client_id: seller.client_id,
      buyer_name: caller_name,
      buyer_phone: caller_phone || '',
      product_name: finalSummary.slice(0, 120),
      source: 'voice_ai',
      reply_status: 'pending',
      buyer_lang: buyer_lang || 'hi',
      original_message: buyerText || finalSummary,
      translated_message: `[${channel.toUpperCase()} Call · ${duration_sec}s] ${finalSummary}`,
      quote_sent: false,
      next_follow_up: next_follow_up || null
    });
    if (leadErr) {
      crmError = leadErr.message;
      console.error('[voice/log-call] leads sync failed:', leadErr.message);
    } else {
      crmSynced = true;
    }
  }

  res.json({
    ok: true,
    summary: finalSummary,
    quote_requested: quoteRequested,
    crm_synced: crmSynced,
    ...(crmError ? { crm_error: crmError } : {})
  });
});

// 4) Plivo India Inbound Answer URL (XML)
router.post('/api/plivo/answer', async (req, res) => {
  const dialedNumber = String(req.body?.To || '').trim();
  const { data: seller } = await supabase
    .from('voice_sellers')
    .select('*')
    .eq('plivo_number', dialedNumber)
    .maybeSingle();

  const greeting = escapeXml(
    seller?.greeting || `Namaste! Welcome to ${seller?.company_name || 'our company'}.`
  );
  const k1 = escapeXml(seller?.ivr_key1 || 'Sales and Quotation');
  const k2 = escapeXml(seller?.ivr_key2 || 'Order Support');
  const k0 = escapeXml(seller?.ivr_key0 || seller?.company_name || 'our team');
  const sid = escapeXml(seller?.id || '');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <GetDigits action="https://akd-saas-backend.onrender.com/api/plivo/ivr-action?seller=${sid}" method="POST" timeout="6" numDigits="1">
    <Speak language="${escapeXml(seller?.language || 'hi-IN')}">${greeting} Press 1 for ${k1}, press 2 for ${k2}, or press 0 to talk to ${k0}.</Speak>
  </GetDigits>
  <Speak language="hi-IN">Connecting you to our AI assistant.</Speak>
</Response>`;

  res.type('text/xml').send(xml);
});

// 5) Plivo IVR Keypress Handler (0 = transfer to seller normal mobile)
router.post('/api/plivo/ivr-action', async (req, res) => {
  const digit = String(req.body?.Digits || '');
  const sellerId = String(req.query?.seller || '');

  const { data: seller } = await supabase
    .from('voice_sellers')
    .select('mobile, company_name')
    .eq('id', sellerId)
    .maybeSingle();

  if (digit === '0' && seller?.mobile) {
    return res.type('text/xml').send(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Number>${escapeXml(seller.mobile)}</Number></Dial></Response>`
    );
  }

  return res.type('text/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Speak language="hi-IN">Thank you for calling ${escapeXml(seller?.company_name || 'our team')}. We will send you the details on WhatsApp shortly.</Speak></Response>`
  );
});

export default router;
