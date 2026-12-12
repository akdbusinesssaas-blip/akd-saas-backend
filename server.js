import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import cron from 'node-cron';
import Razorpay from 'razorpay';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(cors());
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  })
);

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function getRazorpayClient() {
  const key_id = (process.env.RAZORPAY_KEY_ID || '').trim();
  const key_secret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!key_id || !key_secret) {
    throw new Error('Razorpay API keys not configured on server');
  }
  return { rzp: new Razorpay({ key_id, key_secret }), key_id };
}

async function sendToGoogleDrive(payload, overrideUrl) {
  const driveUrl = (overrideUrl || process.env.GOOGLE_DRIVE_WEBHOOK_URL || '').trim();
  if (!driveUrl) return { ok: false, skipped: true };
  try {
    const res = await fetch(driveUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: res.ok };
    }
  } catch (err) {
    console.error('Google Drive sync error:', err.message);
    return { ok: false, error: err.message };
  }
}

function formatQuotationCatalog(catalog) {
  if (!Array.isArray(catalog) || catalog.length === 0) return 'No structured catalog added.';
  return catalog
    .slice(0, 50)
    .map((item, idx) => {
      const base = Number(item.price || 0);
      const withGst = (base * 1.18).toFixed(2);
      return `${idx + 1}. Product: ${item.product_name || '-'} | Spec: ${item.specification || '-'} | Rate: Rs.${base}/${item.unit || 'pcs'} + 18% GST (Total Rs.${withGst}/${item.unit || 'pcs'})`;
    })
    .join('\n');
}

async function generateAiReply({ companyName, aiContext, quotationCatalog, buyerName, productName, message }) {
  const catalogText = formatQuotationCatalog(quotationCatalog);
  const fallback = `Namaste ${buyerName || 'Sir/Madam'}, thank you for your enquiry for ${productName || 'our product'} at ${companyName}. Price is + 18% GST. Loading / Forwarding / Transportation charges extra as actual. Please share required quantity.`;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return fallback;
  try {
    const prompt = `You are a professional B2B sales & quotation assistant for "${companyName}".
Company & Product Info: ${aiContext || 'Standard B2B supplier'}.
Product Quotation Catalog (Max 50 items):
${catalogText}

Buyer Name: ${buyerName || 'Customer'}
Product Enquired: ${productName || 'Product'}
Buyer Message: ${message || 'Interested in quotation'}

Rules for reply:
1. Match the requested product/specification from the catalog if available.
2. Clearly state: Base Price per Unit + 18% GST (and calculate Subtotal, 18% GST, and Grand Total if buyer mentioned quantity).
3. Always include this exact line: "Note: Loading / Forwarding / Transportation charges extra as actual."
4. Keep the WhatsApp reply clear, crisp, and under 450 characters.`;

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      }
    );
    const data = await res.json();
    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return reply || fallback;
  } catch (err) {
    console.error('Gemini error:', err.message);
    return fallback;
  }
}

async function sendWhatsAppTemplate({ phoneNumberId, accessToken, templateName, toPhone, buyerName, companyName, aiReply }) {
  const cleanPhone = String(toPhone || '').replace(/\D/g, '');
  const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const tpl = (templateName || 'enquiry_welcome_utility').trim();

  const templatePayload =
    tpl === 'hello_world'
      ? {
          name: 'hello_world',
          language: { code: 'en_US' }
        }
      : {
          name: tpl,
          language: { code: 'en' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: (buyerName || 'Customer').slice(0, 60) },
                { type: 'text', text: (companyName || 'AKD Partner').slice(0, 60) },
                { type: 'text', text: (aiReply || 'Thank you for your enquiry.').slice(0, 500) }
              ]
            }
          ]
        };

  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: formattedPhone,
      type: 'template',
      template: templatePayload
    })
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'WhatsApp API error');
  }
  return data;
}

async function sendWhatsAppText({ phoneNumberId, accessToken, toPhone, text }) {
  const cleanPhone = String(toPhone || '').replace(/\D/g, '');
  const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: formattedPhone,
      type: 'text',
      text: { body: text }
    })
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'WhatsApp text API error');
  }
  return data;
}

async function processIncomingLead({ client, buyerName, buyerPhone, buyerEmail, productName, message, source }) {
  const { data: leadRow, error: leadErr } = await supabase
    .from('leads')
    .insert({
      client_id: client.id,
      buyer_name: buyerName || 'Buyer',
      buyer_phone: buyerPhone || '',
      buyer_email: buyerEmail || '',
      product_name: productName || '-',
      source: source || 'indiamart',
      reply_status: 'pending'
    })
    .select()
    .single();

  if (leadErr) throw leadErr;

  const aiReply = await generateAiReply({
    companyName: client.company_name,
    aiContext: client.ai_business_context,
    quotationCatalog: client.quotation_catalog,
    buyerName,
    productName,
    message
  });

  const { data: waIntegration } = await supabase
    .from('integrations')
    .select('*')
    .eq('client_id', client.id)
    .eq('provider', 'whatsapp')
    .single();

  let replyStatus = 'skipped';
  if (
    client.is_active &&
    waIntegration?.is_enabled &&
    waIntegration?.credentials?.phone_number_id &&
    waIntegration?.credentials?.access_token &&
    buyerPhone
  ) {
    try {
      await sendWhatsAppTemplate({
        phoneNumberId: waIntegration.credentials.phone_number_id.trim(),
        accessToken: waIntegration.credentials.access_token.trim(),
        templateName: waIntegration.credentials.template_name,
        toPhone: buyerPhone,
        buyerName,
        companyName: client.company_name,
        aiReply
      });
      replyStatus = 'sent';
    } catch (err) {
      console.error('WhatsApp send failed:', err.message);
      replyStatus = 'failed';
    }
  }

  await supabase.from('leads').update({ reply_status: replyStatus }).eq('id', leadRow.id);

  await sendToGoogleDrive({
    action: 'log_chat',
    company_name: client.company_name,
    source: source || 'indiamart',
    buyer_name: buyerName || 'Buyer',
    buyer_phone: buyerPhone || '',
    product_name: productName || '-',
    direction: `AI Reply (${replyStatus})`,
    message: aiReply,
    timestamp: new Date().toLocaleString('en-IN')
  });

  return { leadId: leadRow.id, replyStatus, aiReply };
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'AKD B2B SaaS Backend' });
});

app.get('/api/register-wa/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase
      .from('integrations')
      .select('client_id')
      .eq('webhook_token', req.params.webhookToken)
      .single();

    if (!imInt) return res.status(404).json({ error: 'Invalid webhook token' });

    const { data: waInt } = await supabase
      .from('integrations')
      .select('*')
      .eq('client_id', imInt.client_id)
      .eq('provider', 'whatsapp')
      .single();

    const phoneId = waInt?.credentials?.phone_number_id?.trim();
    const token = waInt?.credentials?.access_token?.trim();
    if (!phoneId || !token) {
      return res.status(400).json({ error: 'Save Phone Number ID and Access Token first' });
    }

    const r = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/register`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin: '123456' })
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/test-lead/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase
      .from('integrations')
      .select('client_id')
      .eq('webhook_token', req.params.webhookToken)
      .single();

    if (!imInt) return res.status(404).json({ error: 'Invalid webhook token' });

    const { data: client } = await supabase
      .from('clients')
      .select('*')
      .eq('id', imInt.client_id)
      .single();

    if (!client) return res.status(404).json({ error: 'Client not found' });

    const result = await processIncomingLead({
      client,
      buyerName: 'Rahul Sharma',
      buyerPhone: req.query.phone || '919029330021',
      buyerEmail: 'rahul.demo@example.com',
      productName: 'Corrugated Packaging Boxes',
      message: 'Please share best price and MOQ for 1000 pcs.',
      source: 'indiamart'
    });

    res.json({
      status: 'ok',
      message: 'Test lead processed! Check WhatsApp and AKD Dashboard.',
      ...result
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/webhooks/indiamart/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase
      .from('integrations')
      .select('client_id, is_enabled')
      .eq('webhook_token', req.params.webhookToken)
      .single();

    if (!imInt || !imInt.is_enabled) {
      return res.status(404).json({ error: 'Integration not found or disabled' });
    }

    const { data: client } = await supabase
      .from('clients')
      .select('*')
      .eq('id', imInt.client_id)
      .single();

    if (!client) return res.status(404).json({ error: 'Client not found' });

    const body = req.body?.RESPONSE || req.body || {};
    const buyerName = body.SENDER_NAME || body.sender_name || 'IndiaMART Buyer';
    const buyerPhone = body.SENDER_MOBILE || body.sender_mobile || '';
    const buyerEmail = body.SENDER_EMAIL || body.sender_email || '';
    const productName = body.QUERY_PRODUCT_NAME || body.SUBJECT || body.subject || 'Product Enquiry';
    const message = body.QUERY_MESSAGE || body.query_message || '';

    const result = await processIncomingLead({
      client,
      buyerName,
      buyerPhone,
      buyerEmail,
      productName,
      message,
      source: 'indiamart'
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('IndiaMART webhook error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/webhooks/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN || 'akd_wa_verify_2026';

  if (mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/webhooks/whatsapp', async (req, res) => {
  res.sendStatus(200);
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0]?.value;
    const phoneNumberId = change?.metadata?.phone_number_id;
    const msg = change?.messages?.[0];
    if (!phoneNumberId || !msg) return;

    const buyerPhone = msg.from;
    const buyerName = change?.contacts?.[0]?.profile?.name || 'WhatsApp Buyer';
    const textBody = msg.text?.body || '';

    const { data: integrations } = await supabase
      .from('integrations')
      .select('*')
      .eq('provider', 'whatsapp')
      .eq('is_enabled', true);

    const waInt = (integrations || []).find(
      (i) => i.credentials?.phone_number_id?.trim() === phoneNumberId
    );
    if (!waInt) return;

    const { data: client } = await supabase
      .from('clients')
      .select('*')
      .eq('id', waInt.client_id)
      .single();
    if (!client || !client.is_active) return;

    await sendToGoogleDrive({
      action: 'log_chat',
      company_name: client.company_name,
      source: 'whatsapp',
      buyer_name: buyerName,
      buyer_phone: buyerPhone,
      product_name: 'WhatsApp Chat',
      direction: 'Inbound (Buyer)',
      message: textBody,
      timestamp: new Date().toLocaleString('en-IN')
    });

    const aiReply = await generateAiReply({
      companyName: client.company_name,
      aiContext: client.ai_business_context,
      quotationCatalog: client.quotation_catalog,
      buyerName,
      productName: 'WhatsApp Enquiry',
      message: textBody
    });

    await sendWhatsAppText({
      phoneNumberId,
      accessToken: waInt.credentials.access_token.trim(),
      toPhone: buyerPhone,
      text: aiReply
    });

    await sendToGoogleDrive({
      action: 'log_chat',
      company_name: client.company_name,
      source: 'whatsapp',
      buyer_name: buyerName,
      buyer_phone: buyerPhone,
      product_name: 'WhatsApp Chat',
      direction: 'Outbound (AI Reply)',
      message: aiReply,
      timestamp: new Date().toLocaleString('en-IN')
    });
  } catch (err) {
    console.error('WhatsApp webhook error:', err.message);
  }
});

app.post('/api/billing/create-subscription', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !user) return res.status(401).json({ error: 'Invalid session' });

    const planTier = (req.body?.plan_tier || 'basic').toLowerCase();
    const planId =
      planTier === 'pro'
        ? (process.env.RAZORPAY_PLAN_PRO || '').trim()
        : (process.env.RAZORPAY_PLAN_BASIC || '').trim();

    if (!planId) {
      return res.status(400).json({ error: `Razorpay plan ID missing for ${planTier}` });
    }

    const { data: client } = await supabase
      .from('clients')
      .select('*')
      .eq('owner_id', user.id)
      .single();

    if (!client) return res.status(404).json({ error: 'Client record not found' });

    const { rzp, key_id } = getRazorpayClient();
    const subscription = await rzp.subscriptions.create({
      plan_id: planId,
      total_count: 12,
      customer_notify: 1,
      notes: {
        client_id: client.id,
        plan_tier: planTier,
        email: user.email || ''
      
