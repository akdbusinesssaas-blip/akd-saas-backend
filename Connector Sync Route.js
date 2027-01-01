/**
 * EXACT RECEIVER ROUTE FOR BS SANGNEX AI CRM BACKEND (akd-saas-backend)
 * Matched verbatim to main Supabase table `public.leads` (no duplicate filter).
 *
 * File name MUST stay: `Connector Sync Route.js`
 * (matches `import connectorSyncRoute from './Connector Sync Route.js';` in server.js)
 */
import crypto from 'crypto';
import { Router } from 'express';
import { createClient } from '@supabase/supabase-js';

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getMainSupabase() {
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || '';
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

router.post('/connector-sync', async (req, res) => {
  const expectedSecret = process.env.CONNECTOR_SYNC_SECRET || '';
  const providedSecret = req.headers['x-connector-secret'] || '';

  if (!expectedSecret || !safeEqual(providedSecret, expectedSecret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized connector' });
  }

  const {
    connector_lead_id,
    seller_id,
    name,
    phone,
    email,
    city,
    product,
    quantity,
    message,
    source,
    source_label,
    external_ref,
    raw_payload
  } = req.body || {};

  if (!seller_id || !UUID_RE.test(String(seller_id).trim())) {
    return res.status(400).json({
      ok: false,
      error: 'Valid UUID seller_id required (main CRM clients.id)'
    });
  }

  const supabase = getMainSupabase();
  if (!supabase) {
    return res.status(503).json({
      ok: false,
      error: 'Main CRM Supabase env vars missing (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)'
    });
  }

  const label = String(source_label || source || 'Webhook').trim();
  // Must be lowercase to satisfy `leads_source_check` in main Supabase
  const normalizedSource = String(source || label || 'webhook').trim().toLowerCase();

  const fullMessage = [
    `[Source: ${label}]`,
    city ? `City: ${city}` : '',
    quantity ? `Qty: ${quantity}` : '',
    message || ''
  ]
    .filter(Boolean)
    .join(' | ');

  // NO duplicate filter: inserts EVERY enquiry into `public.leads`
  const leadRow = {
    client_id: String(seller_id).trim(),
    source: normalizedSource,
    external_query_id: external_ref || connector_lead_id || null,
    buyer_name: name || 'New Lead',
    buyer_phone: phone || '',
    buyer_email: email || '',
    product_name: product || '',
    message: fullMessage,
    original_message: message || '',
    raw_payload: {
      connector_lead_id: connector_lead_id || null,
      source: normalizedSource,
      source_label: label,
      city: city || '',
      quantity: quantity || '',
      payload: raw_payload && typeof raw_payload === 'object' ? raw_payload : {}
    },
    reply_status: 'pending',
    last_message_at: new Date().toISOString()
  };

  try {
    const { data, error } = await supabase
      .from('leads')
      .insert(leadRow)
      .select('id, client_id, source, buyer_name, created_at')
      .single();

    if (error) {
      console.error('[connector-sync] insert failed:', error.message);
      return res.status(500).json({ ok: false, error: error.message });
    }
    return res.status(201).json({ ok: true, lead: data });
  } catch (err) {
    console.error('[connector-sync] unexpected error:', err?.message || err);
    return res.status(500).json({ ok: false, error: err?.message || 'Insert failed' });
  }
});

export default router;
