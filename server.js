import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import cron from 'node-cron';
import Razorpay from 'razorpay';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(cors());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const razorpayKeyId = (process.env.RAZORPAY_KEY_ID || '').trim();
const razorpayKeySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

const razorpay = new Razorpay({
  key_id: razorpayKeyId || 'rzp_test_placeholder',
  key_secret: razorpayKeySecret || 'secret_placeholder'
});

// 1. Razorpay Webhook
app.post(
  '/api/webhooks/razorpay',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    const expected = crypto
      .createHmac('sha256', (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim())
      .update(req.body)
      .digest('hex');

    if (signature !== expected) {
      return res.status(400).json({ error: 'Invalid Razorpay signature' });
    }

    const event = JSON.parse(req.body.toString('utf8'));
    const sub = event?.payload?.subscription?.entity;
    const clientId = sub?.notes?.client_id;
    const planTier = sub?.notes?.plan_tier || 'pro';

    if (clientId) {
      if (event.event === 'subscription.activated' || event.event === 'subscription.charged') {
        await supabase
          .from('clients')
          .update({
            plan_tier: planTier,
            is_active: true,
            max_seats: planTier === 'pro' ? 5 : 1
          })
          .eq('id', clientId);
      } else if (event.event === 'subscription.halted' || event.event === 'subscription.cancelled') {
        await supabase.from('clients').update({ is_active: false }).eq('id', clientId);
      }
    }
    res.status(200).json({ received: true });
  }
);

app.use(express.json());

app.get('/', (req, res) => {
  res.json({ service: 'AKD B2B Auto-Reply SaaS Backend', status: 'running' });
});

function normalizeIndianPhone(rawPhone) {
  if (!rawPhone) return null;
  const digits = String(rawPhone).replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  if (digits.length >= 12) return digits;
  return null;
}

async function askGemini(prompt) {
  if (!process.env.GEMINI_API_KEY) return '';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 250 }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'Gemini API error');
  return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

async function generateInitialQuestions({ companyName, businessContext, productName, buyerMessage }) {
  try {
    const prompt = `You are a B2B sales assistant for "${companyName}".
Business Info: ${businessContext || 'General B2B supplier'}
Product: "${productName || 'your product'}"
Buyer Message: "${buyerMessage || 'No details'}"
Write ONLY 1 short polite sentence (max 160 chars) asking 2 key quotation details (e.g. quantity, size/grade, delivery city). No newlines, no tabs, plain text only.`;

    const text = await askGemini(prompt);
    return (
      text.replace(/[\r\n\t]+/g, ' ').slice(0, 180) ||
      'Please share your required quantity, size/grade, and delivery city for an exact quote.'
    );
  } catch {
    return 'Please share your required quantity, size/grade, and delivery city for an exact quote.';
  }
}

async function sendWhatsAppTemplate({ phoneNumberId, accessToken, to, templateName, buyerName, productName, smartQuestion }) {
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const isHelloWorld = templateName === 'hello_world';
  const templateObj = isHelloWorld
    ? { name: 'hello_world', language: { code: 'en_US' } }
    : {
        name: templateName,
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: buyerName || 'Sir/Madam' },
              { type: 'text', text: productName || 'your enquiry' },
              { type: 'text', text: smartQuestion }
            ]
          }
        ]
      };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: templateObj
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'WhatsApp API error');
  return data?.messages?.[0]?.id || null;
}

async function sendWhatsAppText({ phoneNumberId, accessToken, to, text }) {
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'WhatsApp text error');
  return data?.messages?.[0]?.id || null;
}

async function processIncomingLead(clientId, source, leadData) {
  const { data: client } = await supabase
    .from('clients')
    .select('id, company_name, ai_business_context, is_active')
    .eq('id', clientId)
    .single();

  if (!client || !client.is_active) return;

  const phone = normalizeIndianPhone(leadData.buyer_phone);

  const { data: insertedLead, error: insertErr } = await supabase
    .from('leads')
    .insert({
      client_id: clientId,
      source,
      external_query_id: String(leadData.external_query_id),
      buyer_name: leadData.buyer_name,
      buyer_phone: phone,
      buyer_email: leadData.buyer_email,
      product_name: leadData.product_name,
      message: leadData.message,
      raw_payload: leadData.raw_payload,
      reply_status: 'pending'
    })
    .select()
    .single();

  if (insertErr) {
    if (insertErr.code === '23505') return;
    throw insertErr;
  }

  if (!phone) {
    await supabase.from('leads').update({ reply_status: 'skipped' }).eq('id', insertedLead.id);
    return;
  }

  const { data: waConfig } = await supabase
    .from('integrations')
    .select('credentials')
    .eq('client_id', clientId)
    .eq('provider', 'whatsapp')
    .eq('is_enabled', true)
    .single();

  if (!waConfig?.credentials?.phone_number_id || !waConfig?.credentials?.access_token) {
    await supabase.from('leads').update({ reply_status: 'skipped' }).eq('id', insertedLead.id);
    return;
  }

  try {
    const smartQuestion = await generateInitialQuestions({
      companyName: client.company_name,
      businessContext: client.ai_business_context,
      productName: leadData.product_name,
      buyerMessage: leadData.message
    });

    const wamid = await sendWhatsAppTemplate({
      phoneNumberId: waConfig.credentials.phone_number_id,
      accessToken: waConfig.credentials.access_token,
      to: phone,
      templateName: waConfig.credentials.template_name || 'enquiry_welcome_utility',
      buyerName: leadData.buyer_name,
      productName: leadData.product_name,
      smartQuestion
    });

    await supabase.from('message_logs').insert({
      client_id: clientId,
      lead_id: insertedLead.id,
      channel: 'whatsapp',
      external_message_id: wamid,
      message_body: `Template + AI: ${smartQuestion}`,
      status: 'sent'
    });

    await supabase.from('leads').update({ reply_status: 'sent' }).eq('id', insertedLead.id);
  } catch (err) {
    await supabase.from('message_logs').insert({
      client_id: clientId,
      lead_id: insertedLead.id,
      channel: 'whatsapp',
      status: 'failed',
      error_details: err.message
    });
    await supabase.from('leads').update({ reply_status: 'failed' }).eq('id', insertedLead.id);
  }
}

app.get('/api/register-wa/:webhookToken', async (req, res) => {
  const { webhookToken } = req.params;
  const { data: integration } = await supabase
    .from('integrations')
    .select('client_id')
    .eq('webhook_token', webhookToken)
    .eq('provider', 'indiamart')
    .single();

  if (!integration) return res.status(404).json({ error: 'Invalid webhook' });

  const { data: waConfig } = await supabase
    .from('integrations')
    .select('credentials')
    .eq('client_id', integration.client_id)
    .eq('provider', 'whatsapp')
    .single();

  if (!waConfig?.credentials?.phone_number_id || !waConfig?.credentials?.access_token) {
    return res.status(400).json({ error: 'Save WhatsApp Phone Number ID & Token first' });
  }

  const resp = await fetch(`https://graph.facebook.com/v21.0/${waConfig.credentials.phone_number_id}/register`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${waConfig.credentials.access_token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin: '123456' })
  });
  const data = await resp.json();
  res.status(resp.status).json(data);
});

app.get('/api/test-lead/:webhookToken', async (req, res) => {
  const { webhookToken } = req.params;
  const phone = req.query.phone;
  if (!phone) return res.status(400).json({ error: 'Add ?phone=91XXXXXXXXXX in URL' });

  const { data: integration, error } = await supabase
    .from('integrations')
    .select('client_id, is_enabled')
    .eq('webhook_token', webhookToken)
    .eq('provider', 'indiamart')
    .single();

  if (error || !integration || !integration.is_enabled) {
    return res.status(404).json({ error: 'Invalid or inactive webhook' });
  }

  try {
    await processIncomingLead(integration.client_id, 'indiamart', {
      external_query_id: `TEST-${Date.now()}`,
      buyer_name: 'Rahul Sharma',
      buyer_phone: phone,
      buyer_email: 'rahul@testbuyer.in',
      product_name: 'Corrugated Packaging Boxes',
      message: 'Need 1000 boxes for Pune delivery',
      raw_payload: { test: true }
    });
    res.json({ status: 'ok', message: 'Test lead processed! Check WhatsApp and AKD Dashboard.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/webhooks/indiamart/:webhookToken', async (req, res) => {
  const { webhookToken } = req.params;
  const { data: integration, error } = await supabase
    .from('integrations')
    .select('client_id, is_enabled')
    .eq('webhook_token', webhookToken)
    .eq('provider', 'indiamart')
    .single();

  if (error || !integration || !integration.is_enabled) {
    return res.status(404).json({ error: 'Invalid or inactive webhook' });
  }

  res.status(200).json({ CODE: 200, STATUS: 'SUCCESS' });

  const item = req.body?.RESPONSE || req.body;
  if (!item?.UNIQUE_QUERY_ID) return;

  setImmediate(async () => {
    try {
      await processIncomingLead(integration.client_id, 'indiamart', {
        external_query_id: item.UNIQUE_QUERY_ID,
        buyer_name: item.SENDER_NAME,
        buyer_phone: item.SENDER_MOBILE,
        buyer_email: item.SENDER_EMAIL,
        product_name: item.QUERY_PRODUCT_NAME || item.SUBJECT,
        message: item.QUERY_MESSAGE,
        raw_payload: item
      });
    } catch (err) {
      console.error('IndiaMART webhook error:', err.message);
    }
  });
});

app.get('/api/webhooks/whatsapp', (req, res) => {
  if (
    req.query['hub.mode'] === 'subscribe' &&
    req.query['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN
  ) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  return res.sendStatus(403);
});

app.post('/api/webhooks/whatsapp', async (req, res) => {
  res.sendStatus(200);
  const value = req.body?.entry?.[0]?.changes?.[0]?.value;
  const msg = value?.messages?.[0];
  const phoneNumberId = value?.metadata?.phone_number_id;

  if (!msg || msg.type !== 'text' || !phoneNumberId) return;

  try {
    const { data: integration } = await supabase
      .from('integrations')
      .select('client_id, credentials, clients(company_name, ai_business_context, is_active)')
      .eq('provider', 'whatsapp')
      .eq('is_enabled', true)
      .contains('credentials', { phone_number_id: phoneNumberId })
      .single();

    if (!integration || !integration.clients?.is_active) return;

    const { data: lastLead } = await supabase
      .from('leads')
      .select('id, product_name')
      .eq('client_id', integration.client_id)
      .eq('buyer_phone', msg.from)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    const aiPrompt = `You are a B2B sales rep for "${integration.clients.company_name}".
Catalogue & Rules: ${integration.clients.ai_business_context || 'Ask for quantity and delivery city.'}
Product: ${lastLead?.product_name || 'Not specified'}
Buyer replied: "${msg.text.body}"
Reply concisely in buyer's language (English/Hinglish) under 450 characters.`;

    const replyText = await askGemini(aiPrompt);
    if (!replyText) return;

    const wamid = await sendWhatsAppText({
      phoneNumberId,
      accessToken: integration.credentials.access_token,
      to: msg.from,
      text: replyText
    });

    if (lastLead?.id) {
      await supabase.from('message_logs').insert({
        client_id: integration.client_id,
        lead_id: lastLead.id,
        channel: 'whatsapp',
        external_message_id: wamid,
        message_body: replyText,
        status: 'sent'
      });
    }
  } catch (err) {
    console.error('WhatsApp AI reply error:', err.message);
  }
});

cron.schedule('*/2 * * * *', async () => {
  const { data: tiClients } = await supabase
    .from('integrations')
    .select('id, client_id, credentials, last_synced_at')
    .eq('provider', 'tradeindia')
    .eq('is_enabled', true);

  if (!tiClients?.length) return;
  const today = new Date().toISOString().slice(0, 10);

  for (const row of tiClients) {
    const { api_url, user_id, profile_id, api_key } = row.credentials || {};
    if (!api_url || !user_id || !profile_id || !api_key) continue;

    try {
      const fromDate = row.last_synced_at
        ? new Date(row.last_synced_at).toISOString().slice(0, 10)
        : today;

      const params = new URLSearchParams({
        userid: user_id,
        profile_id,
        key: api_key,
        from_date: fromDate,
        to_date: today
      });

      const resp = await fetch(`${api_url}?${params.toString()}`);
      const inquiries = await resp.json();

      if (Array.isArray(inquiries)) {
        for (const inq of inquiries) {
          await processIncomingLead(row.client_id, 'tradeindia', {
            external_query_id: inq.rfi_id || inq.inquiry_id || `${inq.sender_mobile}-${inq.generated_date}`,
            buyer_name: inq.sender_name,
            buyer_phone: inq.sender_mobile,
            buyer_email: inq.sender_email,
            product_name: inq.subject || inq.product_name,
            message: inq.message,
            raw_payload: inq
          });
        }
      }

      await supabase
        .from('integrations')
        .update({ last_synced_at: new Date().toISOString() })
        .eq('id', row.id);
    } catch (err) {
      console.error(`TradeIndia sync error (${row.client_id}):`, err.message);
    }
  }
});

app.post('/api/billing/create-subscription', async (req, res) => {
  try {
    const { clientId, planTier } = req.body;
    const planMap = {
      basic: (process.env.RAZORPAY_PLAN_BASIC || '').trim(),
      pro: (process.env.RAZORPAY_PLAN_PRO || '').trim()
    };
    const planId = planMap[planTier];
    if (!clientId || !planId) {
      return res.status(400).json({ error: 'Invalid clientId or planTier' });
    }

    const subscription = await razorpay.subscriptions.create({
      plan_id: planId,
      total_count: 12,
      customer_notify: 1,
      notes: { client_id: clientId, plan_tier: planTier }
    });

    res.json({
      subscription_id: subscription.id,
      key_id: razorpayKeyId
    });
  } catch (err) {
    console.error('Razorpay subscription error:', err);
    const msg = err?.error?.description || err?.message || 'Subscription creation failed';
    res.status(500).json({ error: msg });
  }
});

async function requireAdmin(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Token missing' });
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user || user.email !== process.env.ADMIN_EMAIL) {
    return res.status(403).json({ error: 'Access denied: Admin only' });
  }
  req.adminUser = user;
  next();
}

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const [{ data: clients }, { data: integrations }, { data: leads }, { count: sentCount }] =
      await Promise.all([
        supabase.from('clients').select('*').order('created_at', { ascending: false }),
        supabase.from('integrations').select('client_id, provider, is_enabled'),
        supabase.from('leads').select('client_id, reply_status'),
        supabase.from('message_logs').select('*', { count: 'exact', head: true }).eq('status', 'sent')
      ]);

    const enrichedClients = (clients || []).map((c) => {
      const cIntegrations = (integrations || []).filter((i) => i.client_id === c.id && i.is_enabled);
      const cLeads = (leads || []).filter((l) => l.client_id === c.id);
      return {
        ...c,
        providers: cIntegrations.map((i) => i.provider),
        total_leads: cLeads.length,
        sent_replies: cLeads.filter((l) => l.reply_status === 'sent').length
      };
    });

    const mrr = enrichedClients.reduce((sum, c) => {
      if (!c.is_active) return sum;
      if (c.plan_tier === 'basic') return sum + 799;
      if (c.plan_tier === 'pro') return sum + 1499;
      return sum;
    }, 0);

    res.json({
      stats: {
        totalClients: enrichedClients.length,
        activePaid: enrichedClients.filter((c) => c.is_active && c.plan_tier !== 'trial').length,
        totalLeads: (leads || []).length,
        totalRepliesSent: sentCount || 0,
        mrr
      },
      clients: enrichedClients
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/clients/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { plan_tier, is_active } = req.body;
    const updates = {};
    if (typeof is_active === 'boolean') updates.is_active = is_active;
    if (plan_tier) {
      updates.plan_tier = plan_tier;
      updates.max_seats = plan_tier === 'pro' ? 5 : 1;
    }

    const { data, error } = await supabase.from('clients').update(updates).eq('id', id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`AKD SaaS Backend running on port ${PORT}`));
