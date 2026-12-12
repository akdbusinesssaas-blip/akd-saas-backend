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

async function generateAiReply({ companyName, aiContext, buyerName, productName, message }) {
  const fallback = `Namaste ${buyerName || 'Sir/Madam'}, thank you for your enquiry about ${productName || 'our products'} at ${companyName}. Our team will share pricing and MOQ details shortly.`;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return fallback;
  try {
    const prompt = `You are a polite B2B sales assistant for "${companyName}".
Company & Product Info: ${aiContext || 'Standard B2B supplier'}.
Buyer Name: ${buyerName || 'Customer'}
Product Enquired: ${productName || 'Product'}
Buyer Message: ${message || 'Interested in your product'}
Write a concise, helpful WhatsApp reply in 2-3 short sentences (under 300 characters) mentioning MOQ/pricing if available and asking for quantity/city.`;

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
      }
    });

    res.json({
      subscription_id: subscription.id,
      key_id
    });
  } catch (err) {
    const msg = err?.error?.description || err?.message || 'Subscription creation failed';
    console.error('Razorpay error:', msg);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/webhooks/razorpay', async (req, res) => {
  try {
    const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    const signature = req.headers['x-razorpay-signature'];

    if (secret && signature && req.rawBody) {
      const expected = crypto
        .createHmac('sha256', secret)
        .update(req.rawBody)
        .digest('hex');
      if (expected !== signature) {
        return res.status(400).json({ error: 'Invalid webhook signature' });
      }
    }

    const event = req.body?.event;
    const subEntity = req.body?.payload?.subscription?.entity;
    const clientId = subEntity?.notes?.client_id;
    const planTier = subEntity?.notes?.plan_tier;

    if (clientId) {
      if (event === 'subscription.activated' || event === 'subscription.charged') {
        const tier = planTier === 'pro' ? 'pro' : 'basic';
        await supabase
          .from('clients')
          .update({
            plan_tier: tier,
            max_seats: tier === 'pro' ? 5 : 1,
            is_active: true,
            razorpay_subscription_id: subEntity.id
          })
          .eq('id', clientId);
      } else if (event === 'subscription.halted' || event === 'subscription.cancelled') {
        await supabase
          .from('clients')
          .update({ plan_tier: 'trial', max_seats: 1 })
          .eq('id', clientId);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Razorpay webhook error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

async function verifyAdminRequest(req, res) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    res.status(401).json({ error: 'Token missing' });
    return null;
  }
  const { data: { user }, error } = await supabase.auth.getUser(token);
  const adminEmail = (process.env.ADMIN_EMAIL || 'akdbusinesssaas@gmail.com').trim().toLowerCase();
  if (error || !user || (user.email || '').toLowerCase() !== adminEmail) {
    res.status(403).json({ error: 'Admin access denied' });
    return null;
  }
  return user;
}

async function buildAdminOverviewData() {
  const [{ data: clients }, { data: integrations }, { data: leads }, usersResp] = await Promise.all([
    supabase.from('clients').select('*').order('created_at', { ascending: false }),
    supabase.from('integrations').select('*'),
    supabase.from('leads').select('*').order('created_at', { ascending: false }),
    supabase.auth.admin.listUsers({ page: 1, perPage: 1000 })
  ]);

  const userMap = {};
  (usersResp?.data?.users || []).forEach((u) => {
    userMap[u.id] = u;
  });

  const now = new Date();
  const months12 = [];
  const monthIndex = {};
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
    const entry = { key, label, total_enquiries: 0, replied_count: 0, failed_count: 0 };
    months12.push(entry);
    monthIndex[key] = entry;
  }

  let totalRepliesSent = 0;
  (leads || []).forEach((l) => {
    if (l.reply_status === 'sent') totalRepliesSent++;
    if (l.created_at) {
      const d = new Date(l.created_at);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (monthIndex[key]) {
        monthIndex[key].total_enquiries++;
        if (l.reply_status === 'sent') monthIndex[key].replied_count++;
        else if (l.reply_status === 'failed') monthIndex[key].failed_count++;
      }
    }
  });

  let mrr = 0;
  let activePaid = 0;

  const enrichedClients = (clients || []).map((c) => {
    const owner = userMap[c.owner_id] || {};
    const meta = owner.user_metadata || {};
    const clientIntegrations = (integrations || []).filter((i) => i.client_id === c.id);
    const waRow = clientIntegrations.find((i) => i.provider === 'whatsapp');
    const clientLeads = (leads || []).filter((l) => l.client_id === c.id);
    const sentCount = clientLeads.filter((l) => l.reply_status === 'sent').length;

    if (c.is_active) {
      if (c.plan_tier === 'basic') {
        mrr += 799;
        activePaid++;
      } else if (c.plan_tier === 'pro') {
        mrr += 1499;
        activePaid++;
      }
    }

    return {
      ...c,
      email: owner.email || '',
      owner_name: meta.full_name || '',
      phone: meta.phone || '',
      website: meta.website || '',
      providers: clientIntegrations.filter((i) => i.is_enabled).map((i) => i.provider),
      total_leads: clientLeads.length,
      sent_replies: sentCount,
      whatsapp: {
        is_enabled: waRow?.is_enabled || false,
        phone_number_id: waRow?.credentials?.phone_number_id || '',
        access_token: waRow?.credentials?.access_token || '',
        template_name: waRow?.credentials?.template_name || 'enquiry_welcome_utility'
      },
      recent_leads: clientLeads.slice(0, 20)
    };
  });

  return {
    stats: {
      mrr,
      totalClients: enrichedClients.length,
      activePaid,
      totalLeads: (leads || []).length,
      totalRepliesSent
    },
    monthly_stats_12m: months12,
    clients: enrichedClients
  };
}

app.get('/api/admin/overview', async (req, res) => {
  const admin = await verifyAdminRequest(req, res);
  if (!admin) return;
  try {
    const overview = await buildAdminOverviewData();
    res.json(overview);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/clients/:id', async (req, res) => {
  const admin = await verifyAdminRequest(req, res);
  if (!admin) return;
  try {
    const clientId = req.params.id;
    const {
      company_name,
      ai_business_context,
      plan_tier,
      is_active,
      owner_name,
      phone,
      website,
      whatsapp
    } = req.body;

    const { data: existingClient, error: fetchErr } = await supabase
      .from('clients')
      .select('*')
      .eq('id', clientId)
      .single();

    if (fetchErr || !existingClient) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const clientUpdate = {};
    if (company_name !== undefined) clientUpdate.company_name = company_name;
    if (ai_business_context !== undefined) clientUpdate.ai_business_context = ai_business_context;
    if (plan_tier !== undefined) {
      clientUpdate.plan_tier = plan_tier;
      clientUpdate.max_seats = plan_tier === 'pro' ? 5 : 1;
    }
    if (is_active !== undefined) clientUpdate.is_active = is_active;

    if (Object.keys(clientUpdate).length > 0) {
      await supabase.from('clients').update(clientUpdate).eq('id', clientId);
    }

    if (
      existingClient.owner_id &&
      (owner_name !== undefined || phone !== undefined || website !== undefined || company_name !== undefined)
    ) {
      const { data: userData } = await supabase.auth.admin.getUserById(existingClient.owner_id);
      const oldMeta = userData?.user?.user_metadata || {};
      await supabase.auth.admin.updateUserById(existingClient.owner_id, {
        user_metadata: {
          ...oldMeta,
          ...(company_name !== undefined ? { company_name } : {}),
          ...(owner_name !== undefined ? { full_name: owner_name } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(website !== undefined ? { website } : {})
        }
      });
    }

    if (whatsapp) {
      await supabase.from('integrations').upsert(
        {
          client_id: clientId,
          provider: 'whatsapp',
          is_enabled: Boolean(whatsapp.is_enabled),
          credentials: {
            phone_number_id: (whatsapp.phone_number_id || '').trim(),
            access_token: (whatsapp.access_token || '').trim(),
            template_name: (whatsapp.template_name || 'enquiry_welcome_utility').trim()
          }
        },
        { onConflict: 'client_id,provider' }
      );
    }

    const overview = await buildAdminOverviewData();
    await sendToGoogleDrive({ action: 'sync_companies', companies: overview.clients });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/sync-drive', async (req, res) => {
  const admin = await verifyAdminRequest(req, res);
  if (!admin) return;
  try {
    const overview = await buildAdminOverviewData();
    const result = await sendToGoogleDrive(
      { action: 'sync_companies', companies: overview.clients },
      req.body?.webhook_url
    );
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'Google Drive Webhook URL not configured' });
    }
    res.json({ ok: true, synced: overview.clients.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

cron.schedule('*/2 * * * *', async () => {
  try {
    const { data: tiInts } = await supabase
      .from('integrations')
      .select('*')
      .eq('provider', 'tradeindia')
      .eq('is_enabled', true);

    for (const ti of tiInts || []) {
      const creds = ti.credentials || {};
      if (!creds.api_url || !creds.user_id || !creds.profile_id || !creds.api_key) continue;

      const { data: client } = await supabase
        .from('clients')
        .select('*')
        .eq('id', ti.client_id)
        .single();
      if (!client || !client.is_active) continue;

      const url = `${creds.api_url}?userid=${encodeURIComponent(creds.user_id)}&profile_id=${encodeURIComponent(creds.profile_id)}&key=${encodeURIComponent(creds.api_key)}`;
      const r = await fetch(url);
      if (!r.ok) continue;
      const items = await r.json();
      if (!Array.isArray(items)) continue;

      for (const item of items.slice(0, 5)) {
        const buyerPhone = item.sender_mobile || item.mobile || '';
        const productName = item.subject || item.product_name || 'TradeIndia Enquiry';
        if (!buyerPhone) continue;

        const { data: existing } = await supabase
          .from('leads')
          .select('id')
          .eq('client_id', client.id)
          .eq('buyer_phone', buyerPhone)
          .eq('product_name', productName)
          .limit(1);

        if (existing && existing.length > 0) continue;

        await processIncomingLead({
          client,
          buyerName: item.sender_name || 'TradeIndia Buyer',
          buyerPhone,
          buyerEmail: item.sender_email || '',
          productName,
          message: item.message || '',
          source: 'tradeindia'
        });
      }
    }
  } catch (err) {
    console.error('TradeIndia cron error:', err.message);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`AKD SaaS Backend running on port ${PORT}`);
});
