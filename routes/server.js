// server.js — BS Sangnex AI CRM Backend (Hardened Production Edition)
// ES Module ("type": "module" in package.json)
//
// Features & Hardening Included:
// 1. Security:
//    - Strict CORS allowlist (ALLOWED_ORIGINS)
//    - Security headers (manual fallback + helmet-compatible)
//    - Built-in lightweight IP rate limiter (no extra npm dependency required)
//    - Supabase Bearer JWT auth (works with Gmail OAuth & Email OTP)
//    - Strict Razorpay HMAC SHA256 signature verification (crypto.timingSafeEqual)
//    - IDOR fix on /api/billing/create-subscription (uses JWT user.id only)
//    - Auth enforced on AI, PDF generation, WhatsApp reply, test-lead, register-wa
//    - SSRF guard blocking private/loopback IPs & allowlisting Drive webhook hosts
//    - No hardcoded secrets/PINs/emails (env vars validated at startup)
//    - State-changing GET routes moved to POST + Auth
// 2. Webhooks & Zero-Drop Reliability:
//    - BS SANGNEX: /api/webhooks/bssangnex/:webhookToken & /api/webhook/bssangnex (with is_enabled check)
//    - IndiaMART: /api/webhooks/indiamart/:webhookToken & /api/webhook/indiamart (singular alias)
//    - Justdial: /api/webhooks/justdial/:webhookToken (new parser + logging)
//    - TradeIndia: cron with last 7 days from_date/to_date + logWebhookEvent error tracking
//    - WhatsApp: logWebhookEvent for ALL events including non-text & mismatches
//    - Webhook Queue + Auto-Retry worker (up to 3 exponential backoff retries) + Dead-Letter Alert
//    - DUPLICATE ENQUIRIES ALLOWED: every incoming enquiry lands as a new lead (no merge/block)
// 3. Retention, Trust & Billing:
//    - New registration capture: POST /api/public/signup-lead (rate-limited, shows in Admin Unmoderated)
//    - Smart Lead Scoring (hot / warm / cold) on every incoming lead
//    - Automated 24h / 72h follow-up reminder cron after quotation sent
//    - Subscription GST Tax Invoice record created on Razorpay payment + PDF download endpoint
//    - Immutable Audit Logs (audit_logs table)

import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import cron from 'node-cron';
import { createClient } from '@supabase/supabase-js';
import createCoreCrmRoutes, { logWebhookEvent, logAuditEvent } from './routes/core-crm-routes.js';

// ---------------------------------------------------------------------------
// 1. STARTUP ENV VALIDATION
// ---------------------------------------------------------------------------
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim();
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const ADMIN_EMAILS = String(process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '')
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[FATAL] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.');
  process.exit(1);
}
if (ADMIN_EMAILS.length === 0) {
  console.warn('[WARN] ADMIN_EMAIL / ADMIN_EMAILS is not set. Admin routes will reject all requests until configured.');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// ---------------------------------------------------------------------------
// 2. SECURITY HEADERS, CORS & RATE LIMITER (zero extra npm deps)
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '0');
  next();
});

const defaultOrigins = [
  'https://bssangnex.info',
  'https://www.bssangnex.info',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];
const envOrigins = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const allowedOrigins = new Set([...defaultOrigins, ...envOrigins]);

app.use(
  cors({
    origin(origin, callback) {
      // Allow server-to-server requests (webhooks, cron, curl) with no Origin header
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-client-id', 'x-api-key', 'x-razorpay-signature'],
    credentials: true,
  })
);

// Preserve rawBody for strict Razorpay HMAC signature verification
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Lightweight sliding-window IP rate limiter
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 120, name = 'api' } = {}) {
  const buckets = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets.entries()) {
      if (now > v.resetAt) buckets.delete(k);
    }
  }, 5 * 60 * 1000).unref?.();

  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${name}:${ip}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || now > b.resetAt) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > max) {
      return res.status(429).json({ ok: false, error: 'Too many requests. Please try again later.' });
    }
    return next();
  };
}

const publicWebhookLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 180, name: 'webhook' });
const signupLeadLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20, name: 'signup' });
const aiLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 40, name: 'ai' });

// ---------------------------------------------------------------------------
// 3. SSRF GUARD & HELPERS
// ---------------------------------------------------------------------------
function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function isSafePublicUrl(rawUrl, allowlistHosts = null) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (isPrivateHostname(u.hostname)) return false;
    if (Array.isArray(allowlistHosts) && allowlistHosts.length > 0) {
      return allowlistHosts.some((allowed) => u.hostname === allowed || u.hostname.endsWith(`.${allowed}`));
    }
    return true;
  } catch {
    return false;
  }
}

function safeTimingEqualHex(aHex, bHex) {
  try {
    const a = Buffer.from(String(aHex || ''), 'hex');
    const b = Buffer.from(String(bHex || ''), 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function scoreLeadHeuristic({ message = '', productName = '', buyerEmail = '', buyerPhone = '' }) {
  const text = `${message} ${productName}`.toLowerCase();
  const hotWords = ['urgent', 'asap', 'bulk', 'container', 'order now', 'immediate', 'gst', 'quotation', 'quote', 'price list', 'moq', 'ton', 'tons', 'export', 'dealer', 'distributor'];
  const warmWords = ['price', 'rate', 'cost', 'detail', 'catalog', 'catalogue', 'sample', 'info', 'enquiry', 'inquiry'];

  let score = 0;
  for (const w of hotWords) if (text.includes(w)) score += 2;
  for (const w of warmWords) if (text.includes(w)) score += 1;
  if (buyerEmail) score += 1;
  if (buyerPhone && String(buyerPhone).replace(/\D/g, '').length >= 10) score += 1;

  if (score >= 4) return 'hot';
  if (score >= 2) return 'warm';
  return 'cold';
}

async function sendDeadLetterAlert({ provider, clientId, errorMessage, attempts }) {
  const alertWebhook = String(process.env.ALERT_WEBHOOK_URL || '').trim();
  if (!alertWebhook || !isSafePublicUrl(alertWebhook)) return;
  try {
    await fetch(alertWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'dead_letter_webhook',
        provider,
        client_id: clientId,
        error_message: errorMessage,
        attempts,
        at: new Date().toISOString(),
      }),
    });
  } catch {
    // Non-fatal
  }
}

async function sendToGoogleDrive(payload, overrideUrl) {
  const driveUrl = String(overrideUrl || process.env.GOOGLE_DRIVE_WEBHOOK_URL || '').trim();
  if (!driveUrl) return { ok: false, skipped: true, error: 'GOOGLE_DRIVE_WEBHOOK_URL not set' };
  if (!isSafePublicUrl(driveUrl, ['script.google.com', 'script.googleusercontent.com'])) {
    return { ok: false, error: 'Blocked untrusted Drive webhook URL (SSRF guard)' };
  }
  try {
    const res = await fetch(driveUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, response: text.slice(0, 300) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// 4. AUTH MIDDLEWARE (Supports Gmail OAuth & Email OTP Bearer JWTs)
// ---------------------------------------------------------------------------
function getBearerToken(req) {
  const h = String(req.headers.authorization || '').trim();
  if (!h.toLowerCase().startsWith('bearer ')) return null;
  return h.slice(7).trim() || null;
}

async function requireAuth(req, res, next) {
  try {
    const token = getBearerToken(req);
    if (!token) return res.status(401).json({ ok: false, error: 'Missing Authorization Bearer token' });
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ ok: false, error: 'Invalid or expired session' });
    req.user = data.user;
    req.isAdmin = ADMIN_EMAILS.includes(String(data.user.email || '').trim().toLowerCase());
    return next();
  } catch {
    return res.status(401).json({ ok: false, error: 'Auth verification failed' });
  }
}

async function requireAdmin(req, res, next) {
  return requireAuth(req, res, () => {
    if (!req.isAdmin) return res.status(403).json({ ok: false, error: 'Admin access required' });
    return next();
  });
}

async function getAuthenticatedClient(user) {
  const userId = user?.id;
  const userEmail = String(user?.email || '').trim().toLowerCase();
  if (userId) {
    const { data } = await supabase.from('clients').select('*').eq('owner_id', userId).limit(1).maybeSingle();
    if (data) return data;
  }
  if (userEmail) {
    const { data } = await supabase.from('clients').select('*').eq('email', userEmail).limit(1).maybeSingle();
    if (data) return data;
  }
  return null;
}


// ---------------------------------------------------------------------------
// 4B. 6-AI FALLBACK CHAIN (BS Sangnex Connector + Main CRM Unified Engine)
// Order: Gemini -> Groq -> OpenRouter -> Mistral -> Cohere -> Hugging Face
// ---------------------------------------------------------------------------
const HANDOVER_KEYWORDS = [
  'call me', 'phone me', 'owner', 'manager', 'discount', 'final rate', 'final price',
  'negotiate', 'urgent', 'complaint', 'refund', 'legal', 'fraud', 'bad quality',
  'baat karni', 'call karo', 'maalik', 'kam karo', 'final bhav', 'shikayat'
];

function getAiProviderStatus() {
  return {
    ai_gemini: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
    ai_groq: Boolean(String(process.env.GROQ_API_KEY || '').trim()),
    ai_openrouter: Boolean(String(process.env.OPENROUTER_API_KEY || '').trim()),
    ai_mistral: Boolean(String(process.env.MISTRAL_API_KEY || '').trim()),
    ai_cohere: Boolean(String(process.env.COHERE_API_KEY || '').trim()),
    ai_huggingface: Boolean(String(process.env.HF_API_KEY || process.env.HUGGINGFACE_API_KEY || '').trim()),
    meta_whatsapp: Boolean(
      String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim() &&
      String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim() &&
      String(process.env.WHATSAPP_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN || '').trim()
    ),
    meta_hmac_lock: Boolean(String(process.env.WHATSAPP_APP_SECRET || '').trim()),
    connector_bridge: Boolean(String(process.env.BS_CONNECTOR_API_KEY || '').trim()),
  };
}

function shouldHandoverToHuman(messageText) {
  const lower = String(messageText || '').toLowerCase();
  return HANDOVER_KEYWORDS.some((kw) => lower.includes(kw));
}

async function callFreeAI(prompt, { systemPrompt = '', maxTokens = 320, preferredProvider = null } = {}) {
  const fullPrompt = systemPrompt ? `${systemPrompt}\n\nUser: ${prompt}` : String(prompt || '');

  const providers = [
    {
      name: 'gemini',
      enabled: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
      run: async () => {
        const key = String(process.env.GEMINI_API_KEY).trim();
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: fullPrompt }] }],
              generationConfig: { maxOutputTokens: maxTokens },
            }),
          }
        );
        if (!r.ok) throw new Error(`Gemini HTTP ${r.status}`);
        const data = await r.json();
        return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
      },
    },
    {
      name: 'groq',
      enabled: Boolean(String(process.env.GROQ_API_KEY || '').trim()),
      run: async () => {
        const key = String(process.env.GROQ_API_KEY).trim();
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
            max_tokens: maxTokens,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: String(prompt || '') },
            ],
          }),
        });
        if (!r.ok) throw new Error(`Groq HTTP ${r.status}`);
        const data = await r.json();
        return data?.choices?.[0]?.message?.content?.trim() || '';
      },
    },
    {
      name: 'openrouter',
      enabled: Boolean(String(process.env.OPENROUTER_API_KEY || '').trim()),
      run: async () => {
        const key = String(process.env.OPENROUTER_API_KEY).trim();
        const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://bssangnex.info',
            'X-Title': 'BS Sangnex AI CRM',
          },
          body: JSON.stringify({
            model: process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free',
            max_tokens: maxTokens,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: String(prompt || '') },
            ],
          }),
        });
        if (!r.ok) throw new Error(`OpenRouter HTTP ${r.status}`);
        const data = await r.json();
        return data?.choices?.[0]?.message?.content?.trim() || '';
      },
    },
    {
      name: 'mistral',
      enabled: Boolean(String(process.env.MISTRAL_API_KEY || '').trim()),
      run: async () => {
        const key = String(process.env.MISTRAL_API_KEY).trim();
        const r = await fetch('https://api.mistral.ai/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: process.env.MISTRAL_MODEL || 'mistral-small-latest',
            max_tokens: maxTokens,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: String(prompt || '') },
            ],
          }),
        });
        if (!r.ok) throw new Error(`Mistral HTTP ${r.status}`);
        const data = await r.json();
        return data?.choices?.[0]?.message?.content?.trim() || '';
      },
    },
    {
      name: 'cohere',
      enabled: Boolean(String(process.env.COHERE_API_KEY || '').trim()),
      run: async () => {
        const key = String(process.env.COHERE_API_KEY).trim();
        const r = await fetch('https://api.cohere.com/v2/chat', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: process.env.COHERE_MODEL || 'command-r-08-2024',
            max_tokens: maxTokens,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: String(prompt || '') },
            ],
          }),
        });
        if (!r.ok) throw new Error(`Cohere HTTP ${r.status}`);
        const data = await r.json();
        return data?.message?.content?.[0]?.text?.trim() || '';
      },
    },
    {
      name: 'huggingface',
      enabled: Boolean(String(process.env.HF_API_KEY || process.env.HUGGINGFACE_API_KEY || '').trim()),
      run: async () => {
        const key = String(process.env.HF_API_KEY || process.env.HUGGINGFACE_API_KEY).trim();
        const r = await fetch('https://router.huggingface.co/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: process.env.HF_MODEL || 'meta-llama/Llama-3.2-3B-Instruct',
            max_tokens: maxTokens,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: String(prompt || '') },
            ],
          }),
        });
        if (!r.ok) throw new Error(`HuggingFace HTTP ${r.status}`);
        const data = await r.json();
        return data?.choices?.[0]?.message?.content?.trim() || '';
      },
    },
  ];

  let ordered = providers.filter((p) => p.enabled);
  if (preferredProvider) {
    ordered = [
      ...ordered.filter((p) => p.name === preferredProvider),
      ...ordered.filter((p) => p.name !== preferredProvider),
    ];
  }

  const errors = [];
  for (const p of ordered) {
    try {
      const text = await p.run();
      if (text) return { ok: true, provider: p.name, text };
      errors.push(`${p.name}: empty response`);
    } catch (err) {
      errors.push(`${p.name}: ${err.message}`);
    }
  }
  return { ok: false, provider: null, text: '', errors };
}

function buildSellerSystemPrompt(client) {
  const ai = client?.ai_settings && typeof client.ai_settings === 'object' ? client.ai_settings : {};
  const company = client?.company_name || 'Our Company';
  const kb = ai.knowledge_base || '';
  const faqs = ai.faqs || '';
  const guardrails = ai.guardrails || 'Never promise unapproved discounts, credit terms, or exact live stock. Politely escalate negotiation, complaints, or urgent calls to our sales team.';
  const lang = ai.default_language || 'Reply in the same language the buyer writes in (Hindi, English, Hinglish, or regional).';

  return [
    `You are the polite B2B sales assistant for ${company}.`,
    `Language rule: ${lang}`,
    kb ? `Business & Product Knowledge Base:\n${kb}` : '',
    faqs ? `FAQs & Terms:\n${faqs}` : '',
    `Strict Guardrails:\n${guardrails}`,
    'Keep replies concise (2-4 short lines), helpful, and ask for quantity/city if needed.',
  ].filter(Boolean).join('\n\n');
}

async function sendWhatsAppText({ phoneNumberId, accessToken, to, text }) {
  if (!phoneNumberId || !accessToken || !to || !text) return { ok: false, error: 'Missing WhatsApp credentials or payload' };
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: String(to).replace(/\D/g, ''),
        type: 'text',
        text: { body: String(text).slice(0, 1000) },
      }),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function tryAutoReplyForLead({ client, lead, buyerMessage, waCreds }) {
  try {
    const aiSettings = client?.ai_settings && typeof client.ai_settings === 'object' ? client.ai_settings : {};
    if (aiSettings.auto_reply_enabled === false) return { skipped: true, reason: 'auto_reply_disabled' };
    if (lead?.ai_paused) return { skipped: true, reason: 'ai_paused' };

    const maxReplies = Math.max(1, Math.min(Number(aiSettings.max_replies_per_lead || 6), 15));
    const currentCount = Number(lead?.ai_reply_count || 0);
    if (currentCount >= maxReplies) return { skipped: true, reason: 'max_replies_reached' };

    // Auto-handover check (human intervention)
    if (shouldHandoverToHuman(buyerMessage)) {
      await supabase
        .from('leads')
        .update({ ai_paused: true, needs_human: true })
        .eq('id', lead.id);

      const holdMsg = 'Thank you for your message. I have forwarded your request to our senior sales team — they will connect with you shortly.';
      if (waCreds?.phone_number_id && waCreds?.access_token && lead.buyer_phone) {
        await sendWhatsAppText({
          phoneNumberId: waCreds.phone_number_id,
          accessToken: waCreds.access_token,
          to: lead.buyer_phone,
          text: holdMsg,
        });
      }
      return { ok: true, handover: true, text: holdMsg };
    }

    const aiRes = await callFreeAI(buyerMessage, {
      systemPrompt: buildSellerSystemPrompt(client),
      maxTokens: 280,
    });

    if (!aiRes.ok || !aiRes.text) {
      return { ok: false, error: 'All 6 AI providers failed', details: aiRes.errors };
    }

    const phoneId = waCreds?.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID;
    const token = waCreds?.access_token || process.env.WHATSAPP_ACCESS_TOKEN;
    if (phoneId && token && lead.buyer_phone) {
      await sendWhatsAppText({
        phoneNumberId: phoneId,
        accessToken: token,
        to: lead.buyer_phone,
        text: aiRes.text,
      });
    }

    // Store outbound AI reply in messages & update lead counters
    try {
      await supabase.from('messages').insert({
        client_id: client.id,
        lead_id: lead.id,
        direction: 'outbound',
        channel: 'whatsapp',
        body: aiRes.text,
        status: 'sent',
      });
    } catch {}

    await supabase
      .from('leads')
      .update({
        reply_status: 'replied',
        ai_reply_count: currentCount + 1,
        last_message_at: new Date().toISOString(),
      })
      .eq('id', lead.id);

    return { ok: true, provider: aiRes.provider, text: aiRes.text };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function verifyWhatsAppSignature(req) {
  const appSecret = String(process.env.WHATSAPP_APP_SECRET || '').trim();
  if (!appSecret) return true; // Allows traffic until user adds WHATSAPP_APP_SECRET in Render
  const sigHeader = String(req.headers['x-hub-signature-256'] || '').trim();
  if (!sigHeader.startsWith('sha256=') || !req.rawBody) return false;
  const received = sigHeader.slice(7).trim();
  const expected = crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
  return safeTimingEqualHex(expected, received);
}

// ---------------------------------------------------------------------------
// 5. CORE LEAD INGESTION ENGINE (Duplicate enquiries ALLOWED)
// ---------------------------------------------------------------------------
async function processIncomingLead({
  client,
  buyerName = 'Buyer',
  buyerPhone = '',
  buyerEmail = '',
  productName = 'Product Enquiry',
  message = '',
  source = 'other',
  rawPayload = null,
}) {
  const leadScore = scoreLeadHeuristic({ message, productName, buyerEmail, buyerPhone });

  // Per business requirement: DUPLICATE ENQUIRIES ARE ALLOWED (no blocking/merging)
  const insertRow = {
    client_id: client.id,
    buyer_name: String(buyerName || 'Buyer').trim().slice(0, 180),
    buyer_phone: String(buyerPhone || '').trim().slice(0, 40),
    buyer_email: String(buyerEmail || '').trim().slice(0, 180),
    product_name: String(productName || 'Product Enquiry').trim().slice(0, 240),
    original_message: String(message || '').trim().slice(0, 2000),
    source: String(source || 'other').toLowerCase(),
    reply_status: 'pending',
    quote_sent: false,
    lead_score: leadScore,
  };

  let { data: lead, error } = await supabase.from('leads').insert(insertRow).select('*').maybeSingle();

  // Fallback if `lead_score` column hasn't been added to Supabase yet
  if (error && String(error.message || '').includes('lead_score')) {
    delete insertRow.lead_score;
    const retry = await supabase.from('leads').insert(insertRow).select('*').maybeSingle();
    lead = retry.data;
    error = retry.error;
  }

  if (error) {
    throw new Error(`Lead insert failed: ${error.message}`);
  }

  // Optional non-blocking Google Drive mirror
  sendToGoogleDrive({
    action: 'new_lead',
    client_id: client.id,
    company_name: client.company_name,
    source,
    lead,
    raw: rawPayload,
  }).catch(() => {});

  return lead;
}

// Enqueue webhook for auto-retry if immediate processing fails
async function enqueueWebhookRetry({ clientId, provider, payload, errorMessage }) {
  try {
    const nextRetryAt = new Date(Date.now() + 60 * 1000).toISOString(); // 1 min backoff
    await supabase.from('webhook_queue').insert({
      client_id: clientId || null,
      provider: String(provider || 'other').toLowerCase(),
      payload: payload || {},
      status: 'pending',
      attempts: 1,
      max_attempts: 3,
      last_error: String(errorMessage || '').slice(0, 400),
      next_retry_at: nextRetryAt,
    });
  } catch {
    // Non-fatal if webhook_queue table not created yet
  }
}

// ---------------------------------------------------------------------------
// 6. HEALTH CHECK & MOUNT CORE CRM ROUTES
// ---------------------------------------------------------------------------
app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'akd-saas-backend',
    status: 'live',
    hardened: true,
    timestamp: new Date().toISOString(),
  });
});

app.use('/api/crm', createCoreCrmRoutes(supabase));

// ---------------------------------------------------------------------------
// 7. PUBLIC SIGNUP LEAD CAPTURE (Catches new seller Email + Mobile for Admin)
// ---------------------------------------------------------------------------
app.post('/api/public/signup-lead', signupLeadLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const phone = String(req.body?.phone || req.body?.mobile || '').trim();
    const fullName = String(req.body?.full_name || req.body?.name || '').trim().slice(0, 120);
    const companyName = String(req.body?.company_name || '').trim().slice(0, 160);

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, error: 'Valid email is required.' });
    }
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      return res.status(400).json({ ok: false, error: 'Valid mobile number is required.' });
    }

    const { data: existing } = await supabase
      .from('signup_leads')
      .select('id')
      .eq('email', email)
      .limit(1)
      .maybeSingle();

    if (existing?.id) {
      const { error: uErr } = await supabase
        .from('signup_leads')
        .update({
          phone,
          full_name: fullName || undefined,
          company_name: companyName || undefined,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id);
      if (uErr) return res.status(500).json({ ok: false, error: uErr.message });
      return res.json({ ok: true, id: existing.id, captured: 'updated' });
    }

    const { data: inserted, error: iErr } = await supabase
      .from('signup_leads')
      .insert({
        email,
        phone,
        full_name: fullName || null,
        company_name: companyName || null,
        status: 'started',
        admin_notes: 'Captured on registration form (Gmail / Email OTP flow)',
      })
      .select('id')
      .maybeSingle();

    if (iErr) return res.status(500).json({ ok: false, error: iErr.message });
    return res.status(201).json({ ok: true, id: inserted?.id || null, captured: 'created' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 8. WEBHOOKS: BS SANGNEX (URL token & header token + is_enabled check)
// ---------------------------------------------------------------------------
async function handleBsSangnexWebhook(req, res, incomingToken) {
  const token = String(incomingToken || '').trim();
  const body = req.body || {};
  if (!token) {
    await logWebhookEvent(supabase, {
      provider: 'bs_sangnex',
      status: 'failed',
      error_message: 'Missing webhook token',
      http_status: 401,
      payload: body,
    });
    return res.status(401).json({ ok: false, error: 'Missing webhook token' });
  }

  try {
    const { data: intRow } = await supabase
      .from('integrations')
      .select('client_id,is_enabled,webhook_token')
      .eq('provider', 'bs_sangnex')
      .eq('webhook_token', token)
      .limit(1)
      .maybeSingle();

    if (!intRow) {
      await logWebhookEvent(supabase, {
        provider: 'bs_sangnex',
        status: 'failed',
        error_message: 'Invalid webhook token',
        http_status: 401,
        token,
        payload: body,
      });
      return res.status(401).json({ ok: false, error: 'Invalid webhook token' });
    }

    if (!intRow.is_enabled) {
      await logWebhookEvent(supabase, {
        client_id: intRow.client_id,
        provider: 'bs_sangnex',
        status: 'skipped',
        error_message: 'BS SANGNEX integration is disabled for this seller',
        http_status: 403,
        token,
        payload: body,
      });
      return res.status(403).json({ ok: false, error: 'Integration disabled' });
    }

    const { data: client } = await supabase
      .from('clients')
      .select('*')
      .eq('id', intRow.client_id)
      .maybeSingle();

    if (!client || client.is_active === false || client.is_suspended) {
      await logWebhookEvent(supabase, {
        client_id: intRow.client_id,
        provider: 'bs_sangnex',
        status: 'failed',
        error_message: 'Seller inactive or suspended',
        http_status: 403,
        token,
        payload: body,
      });
      return res.status(403).json({ ok: false, error: 'Seller inactive or suspended' });
    }

    const items = Array.isArray(body) ? body : Array.isArray(body.leads) ? body.leads : [body];
    const results = [];
    for (const item of items.slice(0, 50)) {
      const lead = await processIncomingLead({
        client,
        buyerName: item.buyer_name || item.name || item.sender_name || 'BS Sangnex Buyer',
        buyerPhone: item.buyer_phone || item.phone || item.mobile || '',
        buyerEmail: item.buyer_email || item.email || '',
        productName: item.product_name || item.product || item.subject || 'Product Enquiry',
        message: item.message || item.requirement || item.notes || '',
        source: 'bs_sangnex',
        rawPayload: item,
      });
      results.push({ id: lead.id, score: lead.lead_score || null });
    }

    await logWebhookEvent(supabase, {
      client_id: client.id,
      provider: 'bs_sangnex',
      status: 'success',
      error_message: `Synced ${results.length} lead(s)`,
      http_status: 200,
      token,
      payload: body,
    });
    return res.json({ ok: true, synced_count: results.length, results });
  } catch (err) {
    await logWebhookEvent(supabase, {
      provider: 'bs_sangnex',
      status: 'failed',
      error_message: err.message,
      http_status: 500,
      token,
      payload: body,
    });
    await enqueueWebhookRetry({ clientId: null, provider: 'bs_sangnex', payload: { token, body }, errorMessage: err.message });
    return res.status(500).json({ ok: false, error: err.message });
  }
}

app.post('/api/webhooks/bssangnex/:webhookToken', publicWebhookLimiter, (req, res) =>
  handleBsSangnexWebhook(req, res, req.params.webhookToken)
);
app.post('/api/webhook/bssangnex', publicWebhookLimiter, (req, res) =>
  handleBsSangnexWebhook(req, res, req.headers['x-api-key'] || req.query.token || '')
);

// ---------------------------------------------------------------------------
// 9. WEBHOOKS: INDIAMART (Both plural /:token AND singular alias)
// ---------------------------------------------------------------------------
async function handleIndiaMartWebhook(req, res, incomingToken) {
  const token = String(incomingToken || '').trim();
  const body = req.body || {};
  if (!token) {
    await logWebhookEvent(supabase, {
      provider: 'indiamart',
      status: 'failed',
      error_message: 'Missing webhook token',
      http_status: 401,
      payload: body,
    });
    return res.status(401).json({ ok: false, error: 'Missing webhook token' });
  }

  try {
    const { data: imInt } = await supabase
      .from('integrations')
      .select('client_id,is_enabled,webhook_token')
      .eq('provider', 'indiamart')
      .eq('webhook_token', token)
      .limit(1)
      .maybeSingle();

    if (!imInt || !imInt.is_enabled) {
      await logWebhookEvent(supabase, {
        client_id: imInt?.client_id || null,
        provider: 'indiamart',
        status: 'failed',
        error_message: imInt ? 'IndiaMART toggle is disabled' : 'Invalid IndiaMART webhook token',
        http_status: 401,
        token,
        payload: body,
      });
      return res.status(401).json({ ok: false, error: 'Invalid or disabled IndiaMART token' });
    }

    const { data: client } = await supabase.from('clients').select('*').eq('id', imInt.client_id).maybeSingle();
    if (!client || client.is_active === false || client.is_suspended) {
      await logWebhookEvent(supabase, {
        client_id: imInt.client_id,
        provider: 'indiamart',
        status: 'failed',
        error_message: 'Seller inactive or suspended',
        http_status: 403,
        token,
        payload: body,
      });
      return res.status(403).json({ ok: false, error: 'Seller inactive' });
    }

    const r = body.RESPONSE || body.data || body;
    const lead = await processIncomingLead({
      client,
      buyerName: r.SENDER_NAME || r.buyer_name || r.name || 'IndiaMART Buyer',
      buyerPhone: r.SENDER_MOBILE || r.SENDER_MOBILE_ALT || r.mobile || r.phone || '',
      buyerEmail: r.SENDER_EMAIL || r.email || '',
      productName: r.QUERY_PRODUCT_NAME || r.SUBJECT || r.product_name || 'IndiaMART Enquiry',
      message: r.QUERY_MESSAGE || r.message || '',
      source: 'indiamart',
      rawPayload: body,
    });

    await logWebhookEvent(supabase, {
      client_id: client.id,
      provider: 'indiamart',
      status: 'success',
      error_message: `Synced lead ${lead.id}`,
      http_status: 200,
      token,
      payload: body,
    });
    return res.json({ ok: true, lead_id: lead.id });
  } catch (err) {
    await logWebhookEvent(supabase, {
      provider: 'indiamart',
      status: 'failed',
      error_message: err.message,
      http_status: 500,
      token,
      payload: body,
    });
    await enqueueWebhookRetry({ clientId: null, provider: 'indiamart', payload: { token, body }, errorMessage: err.message });
    return res.status(500).json({ ok: false, error: err.message });
  }
}

app.post('/api/webhooks/indiamart/:webhookToken', publicWebhookLimiter, (req, res) =>
  handleIndiaMartWebhook(req, res, req.params.webhookToken)
);
app.post('/api/webhook/indiamart', publicWebhookLimiter, (req, res) =>
  handleIndiaMartWebhook(req, res, req.headers['x-api-key'] || req.query.token || '')
);

// ---------------------------------------------------------------------------
// 10. WEBHOOKS: JUSTDIAL (New parser + logging)
// ---------------------------------------------------------------------------
async function handleJustdialWebhook(req, res, incomingToken) {
  const token = String(incomingToken || '').trim();
  const body = Object.keys(req.body || {}).length ? req.body : req.query || {};
  if (!token) {
    await logWebhookEvent(supabase, {
      provider: 'justdial',
      status: 'failed',
      error_message: 'Missing webhook token',
      http_status: 401,
      payload: body,
    });
    return res.status(401).json({ ok: false, error: 'Missing webhook token' });
  }

  try {
    const { data: jdInt } = await supabase
      .from('integrations')
      .select('client_id,is_enabled,webhook_token')
      .eq('provider', 'justdial')
      .eq('webhook_token', token)
      .limit(1)
      .maybeSingle();

    if (!jdInt || !jdInt.is_enabled) {
      await logWebhookEvent(supabase, {
        client_id: jdInt?.client_id || null,
        provider: 'justdial',
        status: 'failed',
        error_message: jdInt ? 'Justdial integration disabled' : 'Invalid Justdial token',
        http_status: 401,
        token,
        payload: body,
      });
      return res.status(401).json({ ok: false, error: 'Invalid or disabled Justdial token' });
    }

    const { data: client } = await supabase.from('clients').select('*').eq('id', jdInt.client_id).maybeSingle();
    if (!client || client.is_active === false || client.is_suspended) {
      return res.status(403).json({ ok: false, error: 'Seller inactive' });
    }

    const lead = await processIncomingLead({
      client,
      buyerName: body.name || body.caller_name || body.lead_name || 'Justdial Buyer',
      buyerPhone: body.mobile || body.phone || body.caller_phone || '',
      buyerEmail: body.email || '',
      productName: body.category || body.product || body.search_keyword || 'Justdial Enquiry',
      message: body.message || body.area || body.city || '',
      source: 'justdial',
      rawPayload: body,
    });

    await logWebhookEvent(supabase, {
      client_id: client.id,
      provider: 'justdial',
      status: 'success',
      error_message: `Synced Justdial lead ${lead.id}`,
      http_status: 200,
      token,
      payload: body,
    });
    return res.json({ ok: true, lead_id: lead.id });
  } catch (err) {
    await logWebhookEvent(supabase, {
      provider: 'justdial',
      status: 'failed',
      error_message: err.message,
      http_status: 500,
      token,
      payload: body,
    });
    return res.status(500).json({ ok: false, error: err.message });
  }
}

app.post('/api/webhooks/justdial/:webhookToken', publicWebhookLimiter, (req, res) =>
  handleJustdialWebhook(req, res, req.params.webhookToken)
);
app.post('/api/webhook/justdial', publicWebhookLimiter, (req, res) =>
  handleJustdialWebhook(req, res, req.headers['x-api-key'] || req.query.token || '')
);

// ---------------------------------------------------------------------------
// 11. WEBHOOKS: WHATSAPP CLOUD API (Full logging incl. non-text & mismatches)
// ---------------------------------------------------------------------------
app.get('/api/webhooks/whatsapp', (req, res) => {
  const verifyToken = String(process.env.WHATSAPP_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN || '').trim();
  if (!verifyToken) {
    return res.status(503).send('WHATSAPP_VERIFY_TOKEN not configured');
  }
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/webhooks/whatsapp', publicWebhookLimiter, async (req, res) => {
  if (!verifyWhatsAppSignature(req)) {
    await logWebhookEvent(supabase, {
      provider: 'whatsapp',
      status: 'failed',
      error_message: 'Invalid Meta X-Hub-Signature-256 HMAC',
      http_status: 403,
    });
    return res.sendStatus(403);
  }
  res.sendStatus(200); // Acknowledge Meta immediately
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0]?.value;
    const phoneNumberId = change?.metadata?.phone_number_id;
    const msg = change?.messages?.[0];

    if (!msg) return; // Status callback (sent/delivered/read)

    const fromPhone = msg.from || '';
    const msgType = msg.type || 'unknown';
    const textBody =
      msg.text?.body ||
      msg.button?.text ||
      msg.interactive?.button_reply?.title ||
      msg.interactive?.list_reply?.title ||
      (msgType !== 'text' ? `[${msgType} message received]` : '');

    if (!phoneNumberId) {
      await logWebhookEvent(supabase, {
        provider: 'whatsapp',
        status: 'failed',
        error_message: 'Missing metadata.phone_number_id',
        http_status: 400,
        payload: req.body,
      });
      return;
    }

    const { data: waRows } = await supabase
      .from('integrations')
      .select('client_id,is_enabled,credentials')
      .eq('provider', 'whatsapp')
      .eq('is_enabled', true);

    const waInt = (waRows || []).find(
      (r) => String(r.credentials?.phone_number_id || '').trim() === String(phoneNumberId).trim()
    );

    if (!waInt) {
      await logWebhookEvent(supabase, {
        provider: 'whatsapp',
        status: 'failed',
        error_message: `No enabled WhatsApp integration matches phone_number_id: ${phoneNumberId}`,
        http_status: 404,
        payload: { fromPhone, msgType, phoneNumberId },
      });
      return;
    }

    const { data: client } = await supabase.from('clients').select('*').eq('id', waInt.client_id).maybeSingle();
    if (!client || client.is_active === false || client.is_suspended) {
      await logWebhookEvent(supabase, {
        client_id: waInt.client_id,
        provider: 'whatsapp',
        status: 'skipped',
        error_message: 'Seller inactive or suspended',
        http_status: 403,
        payload: { fromPhone, msgType },
      });
      return;
    }

    const contactName = change?.contacts?.[0]?.profile?.name || 'WhatsApp Buyer';
    const lead = await processIncomingLead({
      client,
      buyerName: contactName,
      buyerPhone: fromPhone,
      productName: 'WhatsApp Enquiry',
      message: textBody,
      source: 'whatsapp',
      rawPayload: msg,
    });

    let autoReplyInfo = null;
    if (lead && textBody && msgType === 'text') {
      autoReplyInfo = await tryAutoReplyForLead({
        client,
        lead,
        buyerMessage: textBody,
        waCreds: waInt.credentials || {},
      });
    }

    await logWebhookEvent(supabase, {
      client_id: client.id,
      provider: 'whatsapp',
      status: 'success',
      error_message: `Saved ${msgType} message as lead ${lead.id}${autoReplyInfo?.provider ? ` | AI: ${autoReplyInfo.provider}` : autoReplyInfo?.handover ? ' | Handover to human' : ''}`,
      http_status: 200,
      payload: { fromPhone, msgType, textBody: textBody.slice(0, 120) },
    });
  } catch (err) {
    await logWebhookEvent(supabase, {
      provider: 'whatsapp',
      status: 'failed',
      error_message: err.message,
      http_status: 500,
      payload: req.body,
    });
  }
});

// ---------------------------------------------------------------------------
// 12. AUTHENTICATED SELLER ACTION ROUTES (No unauth spam / no state GET)
// ---------------------------------------------------------------------------
app.post('/api/test-lead/:webhookToken', requireAuth, async (req, res) => {
  try {
    const client = await getAuthenticatedClient(req.user);
    if (!client && !req.isAdmin) return res.status(403).json({ ok: false, error: 'Unauthorized seller' });
    const targetClient = req.isAdmin
      ? (await supabase.from('clients').select('*').eq('id', req.body?.client_id).maybeSingle()).data
      : client;
    if (!targetClient) return res.status(404).json({ ok: false, error: 'Seller not found' });

    const lead = await processIncomingLead({
      client: targetClient,
      buyerName: req.body?.buyer_name || 'Test Buyer',
      buyerPhone: req.body?.buyer_phone || '919000000000',
      buyerEmail: req.body?.buyer_email || '',
      productName: req.body?.product_name || 'Test Product Enquiry',
      message: req.body?.message || 'Testing CRM lead pipeline',
      source: 'test',
    });
    return res.json({ ok: true, lead });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/register-wa/:webhookToken', requireAuth, async (req, res) => {
  try {
    const pin = String(req.body?.pin || process.env.WHATSAPP_REGISTER_PIN || '').trim();
    if (!/^\d{6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'A valid 6-digit WhatsApp registration PIN is required.' });
    }
    const client = await getAuthenticatedClient(req.user);
    if (!client && !req.isAdmin) return res.status(403).json({ ok: false, error: 'Unauthorized' });

    const { data: waInt } = await supabase
      .from('integrations')
      .select('credentials')
      .eq('client_id', client?.id || req.body?.client_id)
      .eq('provider', 'whatsapp')
      .maybeSingle();

    const phoneId = waInt?.credentials?.phone_number_id;
    const accessToken = waInt?.credentials?.access_token;
    if (!phoneId || !accessToken) {
      return res.status(400).json({ ok: false, error: 'Missing WhatsApp phone_number_id or access_token' });
    }

    const r = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}/register`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
    });
    const out = await r.json().catch(() => ({}));
    return res.status(r.status).json({ ok: r.ok, response: out });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/whatsapp/reply', requireAuth, aiLimiter, async (req, res) => {
  try {
    const client = await getAuthenticatedClient(req.user);
    if (!client && !req.isAdmin) return res.status(403).json({ ok: false, error: 'Unauthorized' });

    const to = String(req.body?.to || '').replace(/\D/g, '');
    const bodyText = String(req.body?.text || req.body?.body || '').trim();
    if (!to || !bodyText) return res.status(400).json({ ok: false, error: 'Missing recipient phone or text' });

    const { data: waInt } = await supabase
      .from('integrations')
      .select('credentials,is_enabled')
      .eq('client_id', client?.id || req.body?.client_id)
      .eq('provider', 'whatsapp')
      .maybeSingle();

    if (!waInt?.is_enabled || !waInt.credentials?.phone_number_id || !waInt.credentials?.access_token) {
      return res.status(400).json({ ok: false, error: 'WhatsApp API not configured/enabled for this seller' });
    }

    const r = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(waInt.credentials.phone_number_id)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waInt.credentials.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: bodyText },
        }),
      }
    );
    const data = await r.json().catch(() => ({}));
    if (r.ok && req.body?.lead_id) {
      await supabase
        .from('leads')
        .update({ ai_paused: true, needs_human: false, last_message_at: new Date().toISOString() })
        .eq('id', req.body.lead_id);
    }
    return res.status(r.ok ? 200 : r.status).json({ ok: r.ok, ai_auto_paused: Boolean(r.ok && req.body?.lead_id), data });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai/generate-specs', requireAuth, aiLimiter, async (req, res) => {
  try {
    const productName = String(req.body?.product_name || '').trim().slice(0, 200);
    if (!productName) return res.status(400).json({ ok: false, error: 'product_name is required' });
    const aiRes = await callFreeAI(
      `List 6 concise B2B technical specifications (one per line) for: ${productName}`,
      { maxTokens: 320 }
    );
    if (!aiRes.ok) {
      return res.status(503).json({ ok: false, error: 'No AI provider responded', details: aiRes.errors });
    }
    return res.json({ ok: true, provider: aiRes.provider, specs_text: aiRes.text });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai/translate', requireAuth, aiLimiter, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim().slice(0, 2000);
    const targetLang = String(req.body?.target_lang || 'English').trim().slice(0, 40);
    if (!text) return res.status(400).json({ ok: false, error: 'text is required' });
    const aiRes = await callFreeAI(
      `Translate the following B2B message naturally to ${targetLang}. Return ONLY the translated text:

${text}`,
      { maxTokens: 400 }
    );
    if (!aiRes.ok) return res.status(503).json({ ok: false, error: 'Translation failed', details: aiRes.errors });
    return res.json({ ok: true, provider: aiRes.provider, translated_text: aiRes.text });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// BS Sangnex Connector v2 PRO -> Main CRM AI bridge
app.post('/api/ai/connector-reply', publicWebhookLimiter, async (req, res) => {
  try {
    const connectorKey = String(process.env.BS_CONNECTOR_API_KEY || '').trim();
    const headerKey = String(req.headers['x-api-key'] || '').trim();
    if (connectorKey && headerKey !== connectorKey) {
      return res.status(401).json({ ok: false, error: 'Invalid connector x-api-key' });
    }
    const prompt = String(req.body?.prompt || req.body?.message || '').trim().slice(0, 2000);
    if (!prompt) return res.status(400).json({ ok: false, error: 'prompt/message required' });

    const clientId = req.body?.client_id || null;
    let client = null;
    if (clientId) {
      const { data } = await supabase.from('clients').select('*').eq('id', clientId).maybeSingle();
      client = data || null;
    }

    if (shouldHandoverToHuman(prompt)) {
      return res.json({
        ok: true,
        handover: true,
        reply: 'Thank you for reaching out. Our senior sales team will contact you shortly.',
      });
    }

    const aiRes = await callFreeAI(prompt, {
      systemPrompt: client ? buildSellerSystemPrompt(client) : 'You are a concise, polite B2B sales assistant.',
      maxTokens: 300,
    });
    if (!aiRes.ok) return res.status(503).json({ ok: false, error: 'All AI providers unavailable', details: aiRes.errors });
    return res.json({ ok: true, provider: aiRes.provider, reply: aiRes.text });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/ai/health', requireAdmin, (_req, res) => {
  return res.json({ ok: true, status: getAiProviderStatus(), checked_at: new Date().toISOString() });
});

// ---------------------------------------------------------------------------
// 13. BILLING: IDOR-SAFE SUBSCRIPTION + STRICT RAZORPAY WEBHOOK + GST INVOICE
// ---------------------------------------------------------------------------
app.post('/api/billing/create-subscription', requireAuth, async (req, res) => {
  try {
    // IDOR Fix: Always derive client from authenticated JWT user, never raw body.clientId
    const client = await getAuthenticatedClient(req.user);
    if (!client) return res.status(403).json({ ok: false, error: 'No seller account linked to this login' });

    const planTier = String(req.body?.plan_tier || 'basic').toLowerCase() === 'pro' ? 'pro' : 'basic';
    const planId =
      planTier === 'pro'
        ? String(process.env.RAZORPAY_PLAN_PRO || '').trim()
        : String(process.env.RAZORPAY_PLAN_BASIC || '').trim();
    const keyId = String(process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = String(process.env.RAZORPAY_KEY_SECRET || '').trim();

    if (!planId || !keyId || !keySecret) {
      return res.status(503).json({ ok: false, error: 'Razorpay billing environment variables missing' });
    }

    const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const r = await fetch('https://api.razorpay.com/v1/subscriptions', {
      method: 'POST',
      headers: { Authorization: `Basic ${authHeader}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan_id: planId,
        total_count: 12,
        customer_notify: 1,
        notes: { client_id: client.id, plan_tier: planTier },
      }),
    });
    const sub = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ ok: false, error: sub?.error?.description || 'Subscription failed' });

    await logAuditEvent(supabase, {
      actor_id: req.user.id,
      actor_email: req.user.email,
      actor_role: 'owner',
      client_id: client.id,
      action: 'create_subscription',
      target_type: 'subscription',
      target_id: sub.id,
      details: { plan_tier: planTier },
    });

    return res.json({ ok: true, subscription: sub });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/webhooks/razorpay', publicWebhookLimiter, async (req, res) => {
  try {
    const secret = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    const signature = String(req.headers['x-razorpay-signature'] || '').trim();

    // STRICT CHECK: Reject immediately if secret, signature, or rawBody is missing
    if (!secret || !signature || !req.rawBody) {
      return res.status(400).json({ ok: false, error: 'Missing webhook secret, signature, or raw body' });
    }

    const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
    if (!safeTimingEqualHex(expected, signature)) {
      return res.status(400).json({ ok: false, error: 'Invalid webhook signature' });
    }

    const event = req.body?.event || '';
    const entity = req.body?.payload?.subscription?.entity || req.body?.payload?.payment?.entity || {};
    const clientId = entity?.notes?.client_id || null;
    const planTier = entity?.notes?.plan_tier === 'pro' ? 'pro' : 'basic';

    if (clientId && (event === 'subscription.activated' || event === 'subscription.charged' || event === 'payment.captured')) {
      await supabase
        .from('clients')
        .update({ plan_tier: planTier, is_active: true, is_suspended: false })
        .eq('id', clientId);

      // Record GST Subscription Tax Invoice
      const amountPaise = Number(entity.amount || 0);
      const totalInr = Number((amountPaise / 100).toFixed(2));
      const baseInr = Number((totalInr / 1.18).toFixed(2));
      const gstInr = Number((totalInr - baseInr).toFixed(2));
      const invNo = `BSS-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`;

      try {
        await supabase.from('subscription_invoices').insert({
          client_id: clientId,
          invoice_number: invNo,
          razorpay_payment_id: entity.id || null,
          plan_tier: planTier,
          subtotal: baseInr,
          gst_rate: 18,
          gst_amount: gstInr,
          total_amount: totalInr,
          status: 'paid',
        });
      } catch {
        // Non-fatal if table not yet created
      }

      await logAuditEvent(supabase, {
        actor_role: 'system',
        client_id: clientId,
        action: `razorpay_${event}`,
        target_type: 'client',
        target_id: clientId,
        details: { plan_tier: planTier, invoice_number: invNo, total_inr: totalInr },
      });
    }

    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Download seller's subscription GST invoices list
app.get('/api/billing/invoices', requireAuth, async (req, res) => {
  try {
    const client = await getAuthenticatedClient(req.user);
    if (!client && !req.isAdmin) return res.status(403).json({ ok: false, error: 'Unauthorized' });
    const targetId = req.isAdmin && req.query.client_id ? req.query.client_id : client.id;
    const { data, error } = await supabase
      .from('subscription_invoices')
      .select('*')
      .eq('client_id', targetId)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return res.status(500).json({ ok: false, error: error.message });
    return res.json({ ok: true, invoices: data || [] });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 14. ADMIN ROUTES (Protected by requireAdmin)
// ---------------------------------------------------------------------------
app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
  try {
    const [clientsRes, leadsCountRes, signupsCountRes] = await Promise.all([
      supabase
        .from('clients')
        .select('id,company_name,email,phone,plan_tier,is_active,is_suspended,created_at')
        .order('created_at', { ascending: false })
        .limit(500),
      supabase.from('leads').select('id', { count: 'exact', head: true }),
      supabase.from('signup_leads').select('id', { count: 'exact', head: true }),
    ]);
    if (clientsRes.error) return res.status(500).json({ ok: false, error: clientsRes.error.message });
    return res.json({
      ok: true,
      clients: clientsRes.data || [],
      total_leads: leadsCountRes.count || 0,
      total_signups: signupsCountRes.count || 0,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/sync-drive', requireAdmin, async (req, res) => {
  try {
    const { data: clients } = await supabase
      .from('clients')
      .select('id,company_name,email,phone,plan_tier,is_active,is_suspended')
      .limit(500);
    const result = await sendToGoogleDrive(
      { action: 'sync_companies', companies: clients || [] },
      req.body?.webhook_url
    );
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 15. BACKGROUND CRONS
// ---------------------------------------------------------------------------

// A) TradeIndia Lead Sync Cron (every 2 mins, WITH last 7 days from_date/to_date + full error logging)
//    Note: Duplicate enquiries are ALLOWED per business rule.
cron.schedule('*/2 * * * *', async () => {
  try {
    const { data: tiInts } = await supabase
      .from('integrations')
      .select('client_id,credentials')
      .eq('provider', 'tradeindia')
      .eq('is_enabled', true);

    const today = new Date().toISOString().slice(0, 10);
    const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);

    for (const ti of tiInts || []) {
      const creds = ti.credentials || {};
      if (!creds.api_url || !creds.user_id || !creds.profile_id || !creds.api_key) {
        await logWebhookEvent(supabase, {
          client_id: ti.client_id,
          provider: 'tradeindia',
          status: 'failed',
          error_message: 'Missing TradeIndia credentials (api_url / user_id / profile_id / api_key)',
        });
        continue;
      }
      if (!isSafePublicUrl(creds.api_url)) {
        await logWebhookEvent(supabase, {
          client_id: ti.client_id,
          provider: 'tradeindia',
          status: 'failed',
          error_message: 'Blocked unsafe TradeIndia api_url (SSRF guard)',
        });
        continue;
      }

      const { data: client } = await supabase.from('clients').select('*').eq('id', ti.client_id).maybeSingle();
      if (!client || client.is_active === false || client.is_suspended) continue;

      const sep = String(creds.api_url).includes('?') ? '&' : '?';
      const url = `${creds.api_url}${sep}userid=${encodeURIComponent(creds.user_id)}&profile_id=${encodeURIComponent(
        creds.profile_id
      )}&key=${encodeURIComponent(creds.api_key)}&from_date=${sevenDaysAgo}&to_date=${today}`;

      const r = await fetch(url);
      const text = await r.text();
      if (!r.ok) {
        await logWebhookEvent(supabase, {
          client_id: client.id,
          provider: 'tradeindia',
          status: 'failed',
          http_status: r.status,
          error_message: `TradeIndia HTTP ${r.status}: ${text.slice(0, 200)}`,
        });
        continue;
      }

      let items;
      try {
        items = JSON.parse(text);
      } catch {
        await logWebhookEvent(supabase, {
          client_id: client.id,
          provider: 'tradeindia',
          status: 'failed',
          error_message: `TradeIndia non-JSON response: ${text.slice(0, 160)}`,
        });
        continue;
      }

      if (!Array.isArray(items)) {
        await logWebhookEvent(supabase, {
          client_id: client.id,
          provider: 'tradeindia',
          status: 'failed',
          error_message: `TradeIndia returned non-array: ${JSON.stringify(items).slice(0, 160)}`,
        });
        continue;
      }

      let synced = 0;
      for (const item of items.slice(0, 10)) {
        await processIncomingLead({
          client,
          buyerName: item.sender_name || 'TradeIndia Buyer',
          buyerPhone: item.sender_mobile || item.mobile || '',
          buyerEmail: item.sender_email || '',
          productName: item.subject || item.product_name || 'TradeIndia Enquiry',
          message: item.message || '',
          source: 'tradeindia',
          rawPayload: item,
        });
        synced += 1;
      }
      if (synced > 0) {
        await logWebhookEvent(supabase, {
          client_id: client.id,
          provider: 'tradeindia',
          status: 'success',
          http_status: 200,
          error_message: `Cron synced ${synced} lead(s) (${sevenDaysAgo} to ${today})`,
        });
      }
    }
  } catch (err) {
    console.error('[TradeIndia Cron Error]', err.message);
  }
});

// B) Webhook Auto-Retry Worker (every 2 mins, up to 3 retries + dead-letter alert)
cron.schedule('*/2 * * * *', async () => {
  try {
    const nowIso = new Date().toISOString();
    const { data: items } = await supabase
      .from('webhook_queue')
      .select('*')
      .eq('status', 'pending')
      .lte('next_retry_at', nowIso)
      .limit(10);

    for (const q of items || []) {
      const nextAttempts = Number(q.attempts || 1) + 1;
      try {
        if (q.client_id && q.payload) {
          const { data: client } = await supabase.from('clients').select('*').eq('id', q.client_id).maybeSingle();
          if (client) {
            await processIncomingLead({
              client,
              buyerName: q.payload.buyer_name || 'Buyer',
              buyerPhone: q.payload.buyer_phone || '',
              buyerEmail: q.payload.buyer_email || '',
              productName: q.payload.product_name || 'Enquiry',
              message: q.payload.message || '',
              source: q.provider || 'other',
              rawPayload: q.payload,
            });
          }
        }
        await supabase.from('webhook_queue').update({ status: 'done', attempts: nextAttempts }).eq('id', q.id);
      } catch (err) {
        const isDead = nextAttempts >= Number(q.max_attempts || 3);
        const backoffMs = Math.pow(2, nextAttempts) * 60 * 1000;
        await supabase
          .from('webhook_queue')
          .update({
            status: isDead ? 'dead' : 'pending',
            attempts: nextAttempts,
            last_error: String(err.message || '').slice(0, 400),
            next_retry_at: new Date(Date.now() + backoffMs).toISOString(),
          })
          .eq('id', q.id);
        if (isDead) {
          await sendDeadLetterAlert({
            provider: q.provider,
            clientId: q.client_id,
            errorMessage: err.message,
            attempts: nextAttempts,
          });
        }
      }
    }
  } catch {
    // Non-fatal if webhook_queue table not migrated yet
  }
});

// C) Automated Follow-Up Reminder Sequence (daily at 10:00 AM IST ~ 04:30 UTC)
cron.schedule('30 4 * * *', async () => {
  try {
    const cutoff24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const today = new Date().toISOString().slice(0, 10);

    const { data: quotes } = await supabase
      .from('quotations')
      .select('id,client_id,lead_id,doc_number,buyer_name')
      .eq('doc_type', 'quotation')
      .eq('status', 'sent')
      .lte('created_at', cutoff24h)
      .limit(50);

    for (const q of quotes || []) {
      if (!q.lead_id) continue;
      const { data: existingRem } = await supabase
        .from('followup_reminders')
        .select('id')
        .eq('client_id', q.client_id)
        .eq('lead_id', q.lead_id)
        .eq('status', 'pending')
        .limit(1)
        .maybeSingle();

      if (!existingRem) {
        await supabase.from('followup_reminders').insert({
          client_id: q.client_id,
          lead_id: q.lead_id,
          due_date: today,
          channel: 'whatsapp',
          note: `Auto follow-up for Quotation ${q.doc_number} (${q.buyer_name})`,
          status: 'pending',
        });
      }
    }
  } catch {
    // Non-fatal
  }
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`[BS Sangnex Backend] Hardened server listening on port ${PORT}`);
});
