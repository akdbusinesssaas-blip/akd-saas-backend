// routes/core-crm-routes.js (Hardened ES Module)
// Compatible with Gmail (Google OAuth) & Email OTP (Supabase Bearer JWT)
// Mount in server.js:
//   import createCoreCrmRoutes, { logWebhookEvent, logAuditEvent } from './routes/core-crm-routes.js';
//   app.use('/api/crm', createCoreCrmRoutes(supabase));

import express from 'express';

const PRO_MAX_SEATS = 5;

const ALL_PRO_FEATURES = [
  'crm_inbox',
  'quotes_invoices',
  'team_seats',
  'followups',
  'csv_import_export',
  'voice_ai',
  'live_translator',
];

function maskTokenHint(t) {
  const s = String(t || '').trim();
  if (!s) return null;
  return s.length <= 6 ? '****' : `****${s.slice(-4)}`;
}

// Reusable helper: logs every webhook event (BS SANGNEX, IndiaMART, Justdial, TradeIndia, WhatsApp)
export async function logWebhookEvent(supabase, entry = {}) {
  try {
    let preview = '';
    if (entry.payload !== undefined && entry.payload !== null) {
      preview =
        typeof entry.payload === 'string'
          ? entry.payload
          : JSON.stringify(entry.payload);
      preview = preview.slice(0, 400);
    }
    await supabase.from('webhook_logs').insert({
      client_id: entry.client_id || null,
      provider: String(entry.provider || 'other').toLowerCase(),
      status: String(entry.status || 'failed').toLowerCase(),
      error_message: entry.error_message ? String(entry.error_message).slice(0, 300) : null,
      http_status: typeof entry.http_status === 'number' ? entry.http_status : null,
      token_hint: entry.token_hint || maskTokenHint(entry.token),
      payload_preview: preview || null,
    });
  } catch {
    // Never break the webhook response if webhook_logs table isn't created yet
  }
}

// Immutable Audit Log helper (Trust & Compliance)
export async function logAuditEvent(supabase, entry = {}) {
  try {
    await supabase.from('audit_logs').insert({
      actor_id: entry.actor_id || null,
      actor_email: entry.actor_email || null,
      actor_role: entry.actor_role || 'user',
      client_id: entry.client_id || null,
      action: String(entry.action || 'unknown'),
      target_type: entry.target_type || null,
      target_id: entry.target_id ? String(entry.target_id) : null,
      details: entry.details && typeof entry.details === 'object' ? entry.details : {},
    });
  } catch {
    // Non-blocking if audit_logs table not migrated yet
  }
}

function getBearerToken(req) {
  const h = String(req.headers.authorization || '').trim();
  if (!h.toLowerCase().startsWith('bearer ')) return null;
  return h.slice(7).trim() || null;
}

function getAdminEmails() {
  const raw = process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '';
  return raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function computeEffectiveFeatures(planTier, rawFlags) {
  const isPro = String(planTier || 'trial').toLowerCase() === 'pro';
  const flags = rawFlags && typeof rawFlags === 'object' ? rawFlags : {};
  const effective = {};
  for (const key of ALL_PRO_FEATURES) {
    if (typeof flags[key] === 'boolean') {
      effective[key] = flags[key];
    } else {
      effective[key] = isPro;
    }
  }
  const hasAnyCrmTab =
    effective.crm_inbox ||
    effective.quotes_invoices ||
    effective.team_seats ||
    effective.followups ||
    effective.csv_import_export;

  return { effective, raw: flags, hasAnyCrmTab };
}

// CSV escaping with formula injection protection (=, +, -, @, tab, CR)
function escapeCsvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (str.includes('"') || str.includes(',') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

// Safe sequential document number generator with Postgres RPC fallback
async function generateSequentialDocNumber(supabase, clientId, docType) {
  const year = new Date().getFullYear();
  const prefix = docType === 'invoice' ? `INV-${year}-` : `QT-${year}-`;

  // Try atomic Postgres RPC first (defined in supabase-migration.sql)
  try {
    const { data: rpcNum, error: rpcErr } = await supabase.rpc('next_doc_number', {
      p_client_id: clientId,
      p_doc_type: docType,
      p_year: year,
    });
    if (!rpcErr && rpcNum) return String(rpcNum);
  } catch {
    // Fallback to query if RPC not yet installed
  }

  const { data } = await supabase
    .from('quotations')
    .select('doc_number')
    .eq('client_id', clientId)
    .eq('doc_type', docType)
    .ilike('doc_number', `${prefix}%`)
    .order('created_at', { ascending: false })
    .limit(1);

  let nextSeq = 1;
  if (data && data[0]?.doc_number) {
    const match = String(data[0].doc_number).match(/(\d+)$/);
    if (match) nextSeq = Number(match[1]) + 1;
  }
  return `${prefix}${String(nextSeq).padStart(4, '0')}`;
}

export default function createCoreCrmRoutes(supabase) {
  const router = express.Router();

  const getClientId = (req) =>
    req.authClientId ||
    req.headers['x-client-id'] ||
    req.query.client_id ||
    req.body?.client_id ||
    null;

  // --- Supabase Bearer JWT Auth (supports Gmail OAuth & Email OTP) ---
  async function verifyUser(req, res, next) {
    try {
      const token = getBearerToken(req);
      if (!token) {
        return res.status(401).json({ ok: false, error: 'Authentication required (missing Bearer token).' });
      }
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data?.user) {
        return res.status(401).json({ ok: false, error: 'Invalid or expired session token.' });
      }
      req.user = data.user;
      const email = String(data.user.email || '').trim().toLowerCase();
      req.isAdmin = getAdminEmails().includes(email);
      return next();
    } catch {
      return res.status(401).json({ ok: false, error: 'Auth verification failed.' });
    }
  }

  function requireAdmin(req, res, next) {
    if (!req.isAdmin) {
      return res.status(403).json({ ok: false, error: 'Admin access required.' });
    }
    return next();
  }

  // Resolves the seller's client_id & RBAC role (owner | manager | executive)
  async function resolveClientAccess(req, res, next) {
    try {
      if (req.isAdmin) {
        req.userRole = 'admin';
        req.authClientId =
          req.headers['x-client-id'] || req.query.client_id || req.body?.client_id || null;
        return next();
      }

      const userId = req.user?.id;
      const userEmail = String(req.user?.email || '').trim().toLowerCase();

      // 1. Check if user is the client owner (by owner_id or email)
      let ownerClient = null;
      if (userId) {
        const { data } = await supabase
          .from('clients')
          .select('id,plan_tier,is_suspended')
          .eq('owner_id', userId)
          .limit(1)
          .maybeSingle();
        ownerClient = data || null;
      }
      if (!ownerClient && userEmail) {
        const { data } = await supabase
          .from('clients')
          .select('id,plan_tier,is_suspended')
          .eq('email', userEmail)
          .limit(1)
          .maybeSingle();
        ownerClient = data || null;
      }

      if (ownerClient) {
        if (ownerClient.is_suspended) {
          return res.status(403).json({ ok: false, error: 'Account is suspended. Contact support.' });
        }
        req.authClientId = ownerClient.id;
        req.userRole = 'owner';
        return next();
      }

      // 2. Check if user is an invited/active team member (RBAC)
      if (userEmail) {
        const { data: member } = await supabase
          .from('team_members')
          .select('id,client_id,role,status')
          .eq('email', userEmail)
          .neq('status', 'disabled')
          .limit(1)
          .maybeSingle();

        if (member) {
          req.authClientId = member.client_id;
          req.userRole = String(member.role || 'executive').toLowerCase();
          req.teamMemberId = member.id;
          return next();
        }
      }

      return res.status(403).json({ ok: false, error: 'No active seller account linked to this login.' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  function requireOwnerOrAdmin(req, res, next) {
    if (req.isAdmin || req.userRole === 'owner' || req.userRole === 'manager') {
      return next();
    }
    return res.status(403).json({ ok: false, error: 'Only the Account Owner or Manager can perform this action.' });
  }

  // Enforce JWT auth on ALL /api/crm routes
  router.use(verifyUser);

  // Enforce Admin check on all /admin/* routes
  router.use('/admin', requireAdmin);

  // Enforce Client + RBAC resolution on all non-admin seller routes
  router.use((req, res, next) => {
    if (req.path.startsWith('/admin')) return next();
    return resolveClientAccess(req, res, next);
  });

  // Restrict CSV export & team management to Owner/Manager/Admin
  router.use('/leads/export-csv', requireOwnerOrAdmin);
  router.use('/leads/import-csv', requireOwnerOrAdmin);
  router.use('/team/invite', requireOwnerOrAdmin);

  // -------------------------------------------------------
  // NEW: ONBOARDING CHECKLIST PROGRESS (Seller Experience)
  // -------------------------------------------------------
  router.get('/onboarding-status', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      const [clientRes, intRes, leadRes] = await Promise.all([
        supabase.from('clients').select('id,company_name,email,phone,logo_url').eq('id', clientId).maybeSingle(),
        supabase.from('integrations').select('provider,is_enabled,webhook_token').eq('client_id', clientId),
        supabase.from('leads').select('id', { count: 'exact', head: true }).eq('client_id', clientId),
      ]);

      const c = clientRes.data || {};
      const hasProfile = Boolean(c.company_name && (c.phone || c.email));
      const hasIntegration = (intRes.data || []).some((i) => i.is_enabled);
      const hasFirstLead = (leadRes.count || 0) > 0;
      const steps = [
        { key: 'profile', label: 'Company profile & contact details', done: hasProfile },
        { key: 'integration', label: 'Connect at least 1 lead source', done: hasIntegration },
        { key: 'first_lead', label: 'Receive first enquiry / test lead', done: hasFirstLead },
      ];
      const completed = steps.filter((s) => s.done).length;
      return res.json({
        ok: true,
        progress_percent: Math.round((completed / steps.length) * 100),
        completed,
        total: steps.length,
        steps,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // NEW: RBAC-FILTERED LEADS LIST (Executives see assigned leads only)
  // -------------------------------------------------------
  router.get('/leads', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      let query = supabase
        .from('leads')
        .select('*')
        .eq('client_id', clientId)
        .order('created_at', { ascending: false })
        .limit(Math.min(Number(req.query.limit) || 100, 500));

      if (req.userRole === 'executive' && req.teamMemberId) {
        query = query.eq('assigned_to', req.teamMemberId);
      }

      if (req.query.score) {
        query = query.eq('lead_score', String(req.query.score).toLowerCase());
      }

      const { data, error } = await query;
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, role: req.userRole, leads: data || [] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // NEW: ADMIN IMMUTABLE AUDIT LOGS
  // -------------------------------------------------------
  router.get('/admin/audit-logs', async (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 300);
      const { data, error } = await supabase
        .from('audit_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, logs: data || [] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // NEW: ADMIN WEBHOOK RETRY QUEUE STATUS
  // -------------------------------------------------------
  router.get('/admin/webhook-queue', async (req, res) => {
    try {
      const statusFilter = String(req.query.status || '').trim().toLowerCase();
      let query = supabase
        .from('webhook_queue')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100);
      if (['pending', 'processing', 'done', 'dead'].includes(statusFilter)) {
        query = query.eq('status', statusFilter);
      }
      const { data, error } = await query;
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, items: data || [] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });


  // -------------------------------------------------------
  // 0. PER-CLIENT FEATURE FLAGS
  // -------------------------------------------------------
  router.get('/access', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      const { data: client, error } = await supabase
        .from('clients')
        .select('*')
        .eq('id', clientId)
        .maybeSingle();

      if (error || !client) {
        return res.status(404).json({ ok: false, error: 'Client not found' });
      }

      const planTier = String(client.plan_tier || 'trial').toLowerCase();
      const { effective, raw, hasAnyCrmTab } = computeEffectiveFeatures(
        planTier,
        client.feature_flags
      );

      return res.json({
        ok: true,
        plan_tier: planTier,
        allowed: hasAnyCrmTab,
        features: effective,
        raw_flags: raw,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/admin/client-access', async (req, res) => {
    try {
      const { client_id, feature_flags } = req.body || {};
      if (!client_id || !feature_flags || typeof feature_flags !== 'object') {
        return res.status(400).json({
          ok: false,
          error: 'Provide client_id and feature_flags object',
        });
      }

      const cleanFlags = {};
      for (const key of ALL_PRO_FEATURES) {
        if (typeof feature_flags[key] === 'boolean') {
          cleanFlags[key] = feature_flags[key];
        }
      }

      const { data, error } = await supabase
        .from('clients')
        .update({ feature_flags: cleanFlags })
        .eq('id', client_id)
        .select('id,company_name,plan_tier,feature_flags')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });

      const { effective, hasAnyCrmTab } = computeEffectiveFeatures(
        data.plan_tier,
        data.feature_flags
      );
      return res.json({
        ok: true,
        client: data,
        allowed: hasAnyCrmTab,
        features: effective,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 0B. ADMIN SELLER FULL EDIT / SAVE / DELETE
  // -------------------------------------------------------
  router.patch('/admin/clients/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const body = req.body || {};
      if (!id) return res.status(400).json({ ok: false, error: 'Missing client id' });

      const { data: existing, error: exErr } = await supabase
        .from('clients')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (exErr || !existing) {
        return res.status(404).json({ ok: false, error: 'Seller not found' });
      }

      const updates = {};
      if (body.company_name !== undefined) updates.company_name = String(body.company_name || '').trim();
      if (['trial', 'basic', 'pro'].includes(String(body.plan_tier || '').toLowerCase())) {
        updates.plan_tier = String(body.plan_tier).toLowerCase();
      }
      if (typeof body.is_suspended === 'boolean') updates.is_suspended = body.is_suspended;
      if (typeof body.is_active === 'boolean') updates.is_active = body.is_active;
      if (body.plivo_number !== undefined) updates.plivo_number = String(body.plivo_number || '').trim() || null;
      if (body.voice_minutes_limit !== undefined && !Number.isNaN(Number(body.voice_minutes_limit))) {
        updates.voice_minutes_limit = Number(body.voice_minutes_limit);
      }
      if (body.admin_notes !== undefined) updates.admin_notes = String(body.admin_notes || '');
      if (body.trial_extended_until !== undefined) {
        updates.trial_extended_until = body.trial_extended_until || null;
      }
      if (body.trial_ends_at !== undefined) {
        updates.trial_ends_at = body.trial_ends_at || null;
      }
      if (body.ai_settings && typeof body.ai_settings === 'object') {
        const prevAi =
          existing.ai_settings && typeof existing.ai_settings === 'object'
            ? existing.ai_settings
            : {};
        const a = body.ai_settings;
        updates.ai_settings = {
          ...prevAi,
          auto_reply_enabled:
            typeof a.auto_reply_enabled === 'boolean'
              ? a.auto_reply_enabled
              : prevAi.auto_reply_enabled !== false,
          max_replies_per_lead:
            a.max_replies_per_lead !== undefined
              ? Math.max(1, Math.min(Number(a.max_replies_per_lead) || 6, 50))
              : Number(prevAi.max_replies_per_lead || 6),
          default_language:
            a.default_language !== undefined
              ? String(a.default_language || 'auto').slice(0, 60)
              : prevAi.default_language || 'auto',
          knowledge_base:
            a.knowledge_base !== undefined
              ? String(a.knowledge_base || '').slice(0, 6000)
              : prevAi.knowledge_base || '',
          faqs:
            a.faqs !== undefined
              ? String(a.faqs || '').slice(0, 4000)
              : prevAi.faqs || '',
          guardrails:
            a.guardrails !== undefined
              ? String(a.guardrails || '').slice(0, 2000)
              : prevAi.guardrails || '',
          updated_at: new Date().toISOString(),
        };
      }

      if (body.email !== undefined || body.phone !== undefined) {
        const currentSd =
          existing.supplier_details && typeof existing.supplier_details === 'object'
            ? { ...existing.supplier_details }
            : {};
        if (body.email !== undefined) currentSd.email = String(body.email || '').trim().toLowerCase();
        if (body.phone !== undefined) currentSd.phone = String(body.phone || '').trim();
        updates.supplier_details = currentSd;
      }

      if (body.feature_flags && typeof body.feature_flags === 'object') {
        const cleanFlags = {};
        for (const key of ALL_PRO_FEATURES) {
          if (typeof body.feature_flags[key] === 'boolean') {
            cleanFlags[key] = body.feature_flags[key];
          }
        }
        updates.feature_flags = cleanFlags;
      }

      const { data: updated, error: updErr } = await supabase
        .from('clients')
        .update(updates)
        .eq('id', id)
        .select('*')
        .maybeSingle();

      if (updErr) return res.status(500).json({ ok: false, error: updErr.message });
      await logAuditEvent(supabase, {
        actor_id: req.user?.id,
        actor_email: req.user?.email,
        actor_role: 'admin',
        client_id: id,
        action: 'admin_edit_client',
        target_type: 'client',
        target_id: id,
        details: { updated_fields: Object.keys(updates) },
      });
      return res.json({ ok: true, client: updated, message: 'Seller details updated & saved.' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.delete('/admin/clients/:id', async (req, res) => {
    await logAuditEvent(supabase, { actor_id: req.user?.id, actor_email: req.user?.email, actor_role: 'admin', client_id: req.params.id, action: 'delete_client', target_type: 'client', target_id: req.params.id });
    try {
      const { id } = req.params;
      const mode = String(req.query.mode || 'hard').toLowerCase();
      if (!id) return res.status(400).json({ ok: false, error: 'Missing client id' });

      if (mode === 'soft') {
        const { error: softErr } = await supabase
          .from('clients')
          .update({ is_active: false, is_suspended: true })
          .eq('id', id);
        if (softErr) return res.status(500).json({ ok: false, error: softErr.message });
        return res.json({ ok: true, mode: 'soft', message: 'Seller archived & suspended safely.' });
      }

      const { error: delErr } = await supabase.from('clients').delete().eq('id', id);
      if (delErr) {
        return res.status(409).json({
          ok: false,
          error: `Could not permanently delete (linked records may exist): ${delErr.message}`,
        });
      }
      return res.json({ ok: true, mode: 'hard', message: 'Seller permanently deleted.' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 0C. WEBHOOK LOGS API (BS SANGNEX & INDIAMART)
  // -------------------------------------------------------
  router.get('/admin/webhook-logs', async (req, res) => {
    try {
      const provider = String(req.query.provider || 'all').toLowerCase();
      const status = String(req.query.status || 'all').toLowerCase();
      const clientId = String(req.query.client_id || '').trim();
      const limit = Math.min(200, Math.max(10, Number(req.query.limit || 60)));

      let query = supabase
        .from('webhook_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);

      if (provider !== 'all') query = query.eq('provider', provider);
      if (status !== 'all') query = query.eq('status', status);
      if (clientId) query = query.eq('client_id', clientId);

      const { data, error } = await query;
      if (error) {
        const missingTable =
          String(error.message || '').toLowerCase().includes('webhook_logs') &&
          String(error.message || '').toLowerCase().includes('does not exist');
        return res.json({
          ok: false,
          table_missing: missingTable,
          error: missingTable
            ? 'Run sql/webhook_logs.sql once in Supabase SQL Editor to enable webhook error logs.'
            : error.message,
          logs: [],
        });
      }

      return res.json({ ok: true, table_missing: false, logs: data || [] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message, logs: [] });
    }
  });

  router.delete('/admin/webhook-logs', async (req, res) => {
    try {
      const provider = String(req.query.provider || 'all').toLowerCase();
      let query = supabase.from('webhook_logs').delete();
      if (provider !== 'all') {
        query = query.eq('provider', provider);
      } else {
        query = query.not('id', 'is', null);
      }
      const { error } = await query;
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, message: 'Webhook logs cleared.' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 1. FULL WHATSAPP / CRM CHAT INBOX
  // -------------------------------------------------------
  router.get('/messages/:leadId', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { leadId } = req.params;
      if (!clientId || !leadId) {
        return res.status(400).json({ ok: false, error: 'Missing client_id or leadId' });
      }

      const [crmRes, logRes] = await Promise.all([
        supabase
          .from('messages')
          .select('*')
          .eq('client_id', clientId)
          .eq('lead_id', leadId)
          .order('created_at', { ascending: true }),
        supabase
          .from('message_logs')
          .select('*')
          .eq('client_id', clientId)
          .eq('lead_id', leadId)
          .order('created_at', { ascending: true }),
      ]);

      if (crmRes.error) return res.status(500).json({ ok: false, error: crmRes.error.message });

      const crmRows = (crmRes.data || []).map((m) => ({
        ...m,
        source_table: 'messages',
      }));

      const logRows = (logRes.data || []).map((l) => ({
        id: `log-${l.id}`,
        client_id: l.client_id,
        lead_id: l.lead_id,
        direction: l.direction || 'inbound',
        channel: 'whatsapp',
        body: l.original_text || l.translated_text || '',
        translated_body:
          l.original_text && l.translated_text && l.translated_text !== l.original_text
            ? l.translated_text
            : null,
        language_code: l.buyer_lang || null,
        status: l.direction === 'outbound' ? 'sent' : 'delivered',
        created_at: l.created_at,
        source_table: 'message_logs',
      }));

      const merged = [...crmRows];
      for (const lr of logRows) {
        const lrTime = new Date(lr.created_at).getTime();
        const isDup = crmRows.some(
          (cr) =>
            cr.direction === lr.direction &&
            String(cr.body || '').trim() === String(lr.body || '').trim() &&
            Math.abs(new Date(cr.created_at).getTime() - lrTime) < 15000
        );
        if (!isDup) merged.push(lr);
      }

      merged.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      return res.json({ ok: true, messages: merged });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/messages', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const {
        lead_id,
        direction = 'outbound',
        channel = 'whatsapp',
        body = '',
        translated_body = null,
        language_code = null,
        media_url = null,
        media_type = null,
        status = 'sent',
      } = req.body || {};

      if (!clientId || !lead_id || (!body && !media_url)) {
        return res.status(400).json({ ok: false, error: 'Missing client_id, lead_id, or body' });
      }

      const { data, error } = await supabase
        .from('messages')
        .insert({
          client_id: clientId,
          lead_id,
          direction,
          channel,
          body,
          translated_body,
          language_code,
          media_url,
          media_type,
          status,
        })
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });

      await supabase
        .from('leads')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', lead_id)
        .eq('client_id', clientId);

      return res.status(201).json({ ok: true, message: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 2. SAVED QUOTATIONS & GST TAX INVOICES
  // -------------------------------------------------------
  router.get('/quotations', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      let query = supabase
        .from('quotations')
        .select('*')
        .eq('client_id', clientId)
        .order('created_at', { ascending: false });

      if (req.query.lead_id) query = query.eq('lead_id', req.query.lead_id);
      if (req.query.doc_type) query = query.eq('doc_type', req.query.doc_type);

      const { data, error } = await query.limit(100);
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, quotations: data || [] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/quotations', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const {
        lead_id = null,
        doc_type = 'quotation',
        buyer_name,
        buyer_phone = null,
        buyer_gstin = null,
        buyer_city = null,
        gst_rate = 18,
        items = [],
        pdf_url = null,
        notes = null,
      } = req.body || {};

      if (!clientId || !buyer_name) {
        return res.status(400).json({ ok: false, error: 'Missing client_id or buyer_name' });
      }

      const subtotal = items.reduce(
        (sum, item) => sum + Number(item.qty || 1) * Number(item.rate || 0),
        0
      );
      const rate = Number(gst_rate || 0);
      const gstAmount = Number(((subtotal * rate) / 100).toFixed(2));
      const totalAmount = Number((subtotal + gstAmount).toFixed(2));
      const docNumber = await generateSequentialDocNumber(supabase, clientId, doc_type);

      const { data, error } = await supabase
        .from('quotations')
        .insert({
          client_id: clientId,
          lead_id,
          doc_type,
          doc_number: docNumber,
          buyer_name,
          buyer_phone,
          buyer_gstin,
          buyer_city,
          subtotal: Number(subtotal.toFixed(2)),
          gst_rate: rate,
          gst_amount: gstAmount,
          total_amount: totalAmount,
          items_json: items,
          pdf_url,
          notes,
          status: 'sent',
        })
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });

      if (lead_id && doc_type === 'quotation') {
        await supabase
          .from('leads')
          .update({ quote_sent: true })
          .eq('id', lead_id)
          .eq('client_id', clientId);
      }

      return res.status(201).json({ ok: true, quotation: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/quotations/:id/convert-invoice', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { id } = req.params;
      if (!clientId || !id) {
        return res.status(400).json({ ok: false, error: 'Missing client_id or quotation id' });
      }

      const { data: quote, error: qErr } = await supabase
        .from('quotations')
        .select('*')
        .eq('id', id)
        .eq('client_id', clientId)
        .maybeSingle();

      if (qErr || !quote) {
        return res.status(404).json({ ok: false, error: 'Quotation not found' });
      }

      const invoiceNumber = await generateSequentialDocNumber(supabase, clientId, 'invoice');

      const { data: invoice, error: invErr } = await supabase
        .from('quotations')
        .insert({
          client_id: clientId,
          lead_id: quote.lead_id,
          doc_type: 'invoice',
          doc_number: invoiceNumber,
          source_quotation_id: quote.id,
          buyer_name: quote.buyer_name,
          buyer_phone: quote.buyer_phone,
          buyer_gstin: quote.buyer_gstin,
          buyer_city: quote.buyer_city,
          currency: quote.currency,
          subtotal: quote.subtotal,
          gst_rate: quote.gst_rate,
          gst_amount: quote.gst_amount,
          total_amount: quote.total_amount,
          items_json: quote.items_json,
          notes: `Converted from ${quote.doc_number}`,
          status: 'sent',
        })
        .select('*')
        .maybeSingle();

      if (invErr) return res.status(500).json({ ok: false, error: invErr.message });

      await supabase
        .from('quotations')
        .update({ status: 'invoiced', updated_at: new Date().toISOString() })
        .eq('id', quote.id)
        .eq('client_id', clientId);

      return res.status(201).json({ ok: true, invoice });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 3. PRO PLAN TEAM MANAGEMENT
  // -------------------------------------------------------
  router.get('/team', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      const { data, error } = await supabase
        .from('team_members')
        .select('*')
        .eq('client_id', clientId)
        .order('created_at', { ascending: true });

      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, members: data || [], max_seats: PRO_MAX_SEATS });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/team/invite', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { full_name, email, phone = null, role = 'executive' } = req.body || {};
      if (!clientId || !full_name || !email) {
        return res.status(400).json({ ok: false, error: 'Missing client_id, full_name, or email' });
      }

      const { count } = await supabase
        .from('team_members')
        .select('id', { count: 'exact', head: true })
        .eq('client_id', clientId)
        .neq('status', 'disabled');

      if ((count || 0) >= PRO_MAX_SEATS) {
        return res.status(403).json({
          ok: false,
          error: `Seat limit reached (${PRO_MAX_SEATS}/${PRO_MAX_SEATS} seats used on Pro plan).`,
        });
      }

      const { data, error } = await supabase
        .from('team_members')
        .insert({
          client_id: clientId,
          full_name: full_name.trim(),
          email: email.trim().toLowerCase(),
          phone,
          role,
          status: 'invited',
        })
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.status(201).json({ ok: true, member: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/team/:id', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { id } = req.params;
      const { role, status } = req.body || {};
      const updates = {};
      if (role) updates.role = role;
      if (status) updates.status = status;

      const { data, error } = await supabase
        .from('team_members')
        .update(updates)
        .eq('id', id)
        .eq('client_id', clientId)
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, member: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/leads/:id/assign', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { id } = req.params;
      const { assigned_to = null } = req.body || {};

      const { data, error } = await supabase
        .from('leads')
        .update({ assigned_to })
        .eq('id', id)
        .eq('client_id', clientId)
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, lead: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 4. AUTO FOLLOW-UP REMINDERS
  // -------------------------------------------------------
  router.get('/followups', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      const today = new Date().toISOString().slice(0, 10);
      const scope = req.query.scope || 'all';

      let query = supabase
        .from('followup_reminders')
        .select('*')
        .eq('client_id', clientId)
        .eq('status', 'pending')
        .order('due_date', { ascending: true });

      if (scope === 'today') query = query.eq('due_date', today);
      if (scope === 'overdue') query = query.lt('due_date', today);
      if (scope === 'upcoming') query = query.gt('due_date', today);

      const { data, error } = await query.limit(100);
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, reminders: data || [], today });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/followups', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { lead_id, due_date, due_time = null, channel = 'whatsapp', note = null, assigned_to = null } =
        req.body || {};

      if (!clientId || !lead_id || !due_date) {
        return res.status(400).json({ ok: false, error: 'Missing client_id, lead_id, or due_date' });
      }

      const { data, error } = await supabase
        .from('followup_reminders')
        .insert({
          client_id: clientId,
          lead_id,
          due_date,
          due_time,
          channel,
          note,
          assigned_to,
          status: 'pending',
        })
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });

      await supabase
        .from('leads')
        .update({ next_follow_up: due_date })
        .eq('id', lead_id)
        .eq('client_id', clientId);

      return res.status(201).json({ ok: true, reminder: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/followups/:id', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { id } = req.params;
      const { status, due_date, note } = req.body || {};
      const updates = {};
      if (status) {
        updates.status = status;
        if (status === 'done') updates.completed_at = new Date().toISOString();
      }
      if (due_date) updates.due_date = due_date;
      if (note !== undefined) updates.note = note;

      const { data, error } = await supabase
        .from('followup_reminders')
        .update(updates)
        .eq('id', id)
        .eq('client_id', clientId)
        .select('*')
        .maybeSingle();

      if (error) return res.status(500).json({ ok: false, error: error.message });

      if (due_date && data?.lead_id) {
        await supabase
          .from('leads')
          .update({ next_follow_up: due_date })
          .eq('id', data.lead_id)
          .eq('client_id', clientId);
      }

      return res.json({ ok: true, reminder: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 5. BULK CSV IMPORT & EXPORT
  // -------------------------------------------------------
  router.post('/leads/import-csv', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { rows = [] } = req.body || {};
      if (!clientId || !Array.isArray(rows) || rows.length === 0) {
        return res.status(400).json({ ok: false, error: 'Missing client_id or rows array' });
      }

      const { data: existing } = await supabase
        .from('leads')
        .select('buyer_phone')
        .eq('client_id', clientId);

      const seenPhones = new Set(
        (existing || []).map((r) => normalizePhone(r.buyer_phone)).filter(Boolean)
      );

      const toInsert = [];
      let skippedDuplicates = 0;

      for (const row of rows.slice(0, 500)) {
        const phone = normalizePhone(row.phone || row.buyer_phone);
        if (phone && seenPhones.has(phone)) {
          skippedDuplicates += 1;
          continue;
        }
        if (phone) seenPhones.add(phone);

        const city = row.city || row.buyer_city || '';
        const notes = row.notes || row.message || '';
        const origMsg = [city ? `City: ${city}` : '', notes].filter(Boolean).join(' | ');

        toInsert.push({
          client_id: clientId,
          buyer_name: row.name || row.buyer_name || 'Unknown Buyer',
          buyer_phone: phone || '',
          buyer_email: row.email || row.buyer_email || '',
          product_name: row.product_name || row.product || row.requirement || 'General Enquiry',
          source: row.source || 'other',
          original_message: origMsg || '',
          reply_status: 'pending',
          quote_sent: false,
        });
      }

      if (toInsert.length === 0) {
        return res.json({ ok: true, inserted: 0, skipped_duplicates: skippedDuplicates });
      }

      const { error } = await supabase.from('leads').insert(toInsert);
      if (error) return res.status(500).json({ ok: false, error: error.message });

      return res.json({
        ok: true,
        inserted: toInsert.length,
        skipped_duplicates: skippedDuplicates,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/leads/export-csv', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });

      const { data, error } = await supabase
        .from('leads')
        .select('buyer_name,buyer_phone,buyer_email,product_name,source,reply_status,quote_sent,next_follow_up,original_message,created_at')
        .eq('client_id', clientId)
        .order('created_at', { ascending: false })
        .limit(5000);

      if (error) return res.status(500).json({ ok: false, error: error.message });

      const headers = [
        'Name',
        'Phone',
        'Email',
        'Product',
        'Source',
        'Reply Status',
        'Quote Sent',
        'Next Follow-Up',
        'Message',
        'Created At',
      ];
      const lines = [headers.join(',')];
      for (const r of data || []) {
        lines.push(
          [
            r.buyer_name,
            r.buyer_phone,
            r.buyer_email || '',
            r.product_name || '',
            r.source || '',
            r.reply_status || '',
            r.quote_sent ? 'Yes' : 'No',
            r.next_follow_up || '',
            r.original_message || '',
            r.created_at || '',
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="bs-sangnex-leads.csv"');
      return res.send(lines.join('\n'));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 6. ADMIN ONE-STOP LEAD SYNC DIAGNOSTICS + RECENT WEBHOOK ERRORS
  // -------------------------------------------------------
  router.get('/admin/sync-status', async (req, res) => {
    try {
      const [clientsRes, intsRes, leadsRes, logsRes] = await Promise.all([
        supabase
          .from('clients')
          .select('id,company_name,plan_tier,is_active,is_suspended,supplier_details')
          .order('created_at', { ascending: false }),
        supabase
          .from('integrations')
          .select('client_id,provider,is_enabled,credentials,webhook_token,updated_at'),
        supabase
          .from('leads')
          .select('client_id,source,created_at')
          .order('created_at', { ascending: false })
          .limit(2000),
        supabase
          .from('webhook_logs')
          .select('client_id,provider,status,error_message,http_status,token_hint,created_at')
          .in('provider', ['bs_sangnex', 'indiamart'])
          .order('created_at', { ascending: false })
          .limit(200),
      ]);

      if (clientsRes.error) return res.status(500).json({ ok: false, error: clientsRes.error.message });

      const intsByClient = {};
      for (const row of intsRes.data || []) {
        if (!intsByClient[row.client_id]) intsByClient[row.client_id] = {};
        intsByClient[row.client_id][row.provider] = row;
      }

      const leadStats = {};
      for (const l of leadsRes.data || []) {
        if (!leadStats[l.client_id]) {
          leadStats[l.client_id] = { total: 0, last_source: l.source || 'other', last_at: l.created_at };
        }
        leadStats[l.client_id].total += 1;
      }

      const logsByClient = {};
      if (!logsRes.error && Array.isArray(logsRes.data)) {
        for (const lg of logsRes.data) {
          if (!lg.client_id) continue;
          if (!logsByClient[lg.client_id]) logsByClient[lg.client_id] = [];
          if (logsByClient[lg.client_id].length < 3) {
            logsByClient[lg.client_id].push(lg);
          }
        }
      }

      const sellers = (clientsRes.data || []).map((c) => {
        const sd = c.supplier_details && typeof c.supplier_details === 'object' ? c.supplier_details : {};
        const m = intsByClient[c.id] || {};
        const ti = m.tradeindia;
        const tiCreds = ti?.credentials || {};
        const tiMissing = ['api_url', 'user_id', 'profile_id', 'api_key'].filter(
          (k) => !String(tiCreds[k] || '').trim()
        );

        const bs = m.bs_sangnex;
        const im = m.indiamart;
        const wa = m.whatsapp;
        const waCreds = wa?.credentials || {};

        return {
          client_id: c.id,
          company_name: c.company_name || 'Unnamed Seller',
          email: sd.email || '',
          plan_tier: c.plan_tier || 'trial',
          is_active: c.is_active !== false,
          is_suspended: Boolean(c.is_suspended),
          leads: leadStats[c.id] || { total: 0, last_source: null, last_at: null },
          recent_webhook_logs: logsByClient[c.id] || [],
          bs_sangnex: {
            enabled: Boolean(bs?.is_enabled),
            has_token: Boolean(bs?.webhook_token),
            token_hint: maskTokenHint(bs?.webhook_token),
            webhook_url: 'https://akd-saas-backend.onrender.com/api/webhooks/bssangnex/<TOKEN>',
            header_webhook_url: 'https://akd-saas-backend.onrender.com/api/webhook/bssangnex',
          },
          tradeindia: {
            enabled: Boolean(ti?.is_enabled),
            ready: Boolean(ti?.is_enabled) && tiMissing.length === 0,
            missing_fields: tiMissing,
          },
          indiamart: {
            enabled: Boolean(im?.is_enabled),
            webhook_url: 'https://akd-saas-backend.onrender.com/api/webhooks/indiamart/<TOKEN>',
            alias_webhook_url: 'https://akd-saas-backend.onrender.com/api/webhook/indiamart',
            has_token: Boolean(im?.webhook_token),
            token_hint: maskTokenHint(im?.webhook_token),
            webhook_url: 'https://akd-saas-backend.onrender.com/api/webhook/indiamart',
          },
          whatsapp: {
            enabled: Boolean(wa?.is_enabled),
            has_phone_id: Boolean(String(waCreds.phone_number_id || '').trim()),
            has_token: Boolean(String(waCreds.access_token || '').trim()),
          },
        };
      });

      return res.json({
        ok: true,
        sellers,
        webhook_logs_ready: !logsRes.error,
        checked_at: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/admin/test-webhook/:clientId', async (req, res) => {
    try {
      const { clientId } = req.params;
      const provider = String(req.query.provider || 'bs_sangnex').toLowerCase();
      const { data: row } = await supabase
        .from('integrations')
        .select('client_id,is_enabled,webhook_token')
        .eq('client_id', clientId)
        .eq('provider', provider)
        .maybeSingle();

      const label = provider === 'indiamart' ? 'IndiaMART' : 'BS SANGNEX';
      const webhookUrl =
        provider === 'indiamart'
          ? 'https://akd-saas-backend.onrender.com/api/webhook/indiamart'
          : 'https://akd-saas-backend.onrender.com/api/webhook/bssangnex';

      if (!row) {
        await logWebhookEvent(supabase, {
          client_id: clientId,
          provider,
          status: 'failed',
          error_message: `${label} integration row not found (admin test)`,
          http_status: 404,
        });
        return res.json({ ok: false, error: `${label} integration row not found for this seller.` });
      }
      if (!row.webhook_token) {
        await logWebhookEvent(supabase, {
          client_id: clientId,
          provider,
          status: 'failed',
          error_message: `${label} webhook token is empty (admin test)`,
          http_status: 400,
        });
        return res.json({ ok: false, error: `${label} webhook token is empty. Generate/Save token in Seller Settings.` });
      }

      await logWebhookEvent(supabase, {
        client_id: clientId,
        provider,
        status: row.is_enabled ? 'success' : 'skipped',
        error_message: row.is_enabled
          ? `Admin test check OK (${label} enabled & token present)`
          : `${label} token exists, but toggle is OFF`,
        http_status: 200,
        token: row.webhook_token,
      });

      return res.json({
        ok: true,
        enabled: Boolean(row.is_enabled),
        token_hint: maskTokenHint(row.webhook_token),
        webhook_url: webhookUrl,
        message: row.is_enabled
          ? `${label} webhook ready! Match this token in the source portal settings.`
          : `Token exists, but ${label} toggle is currently OFF.`,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/admin/sync-tradeindia/:clientId', async (req, res) => {
    try {
      const { clientId } = req.params;
      const { data: ti } = await supabase
        .from('integrations')
        .select('*')
        .eq('client_id', clientId)
        .eq('provider', 'tradeindia')
        .maybeSingle();

      if (!ti || !ti.is_enabled) {
        return res.json({ ok: false, error: 'TradeIndia is not enabled for this seller.' });
      }

      const creds = ti.credentials || {};
      const missing = ['api_url', 'user_id', 'profile_id', 'api_key'].filter(
        (k) => !String(creds[k] || '').trim()
      );
      if (missing.length > 0) {
        return res.json({
          ok: false,
          error: `Missing TradeIndia credentials: ${missing.join(', ')}`,
        });
      }

      const today = new Date().toISOString().slice(0, 10);
      const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
      const sep = String(creds.api_url).includes('?') ? '&' : '?';
      const url = `${creds.api_url}${sep}userid=${encodeURIComponent(
        creds.user_id
      )}&profile_id=${encodeURIComponent(creds.profile_id)}&key=${encodeURIComponent(
        creds.api_key
      )}&from_date=${sevenDaysAgo}&to_date=${today}`;

      const r = await fetch(url);
      const text = await r.text();
      if (!r.ok) {
        return res.json({
          ok: false,
          http_status: r.status,
          error: `TradeIndia API returned HTTP ${r.status}: ${text.slice(0, 220)}`,
        });
      }

      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        return res.json({
          ok: false,
          error: `TradeIndia returned non-JSON response: ${text.slice(0, 220)}`,
        });
      }

      if (!Array.isArray(payload)) {
        return res.json({
          ok: false,
          error: `TradeIndia returned an object instead of leads array: ${JSON.stringify(payload).slice(0, 220)}`,
        });
      }

      let inserted = 0;
      let skipped = 0;
      for (const item of payload.slice(0, 20)) {
        const buyerPhone = String(item.sender_mobile || item.mobile || '').trim();
        const productName = String(item.subject || item.product_name || 'TradeIndia Enquiry').trim();
        if (!buyerPhone) {
          skipped += 1;
          continue;
        }
        const { data: existing } = await supabase
          .from('leads')
          .select('id')
          .eq('client_id', clientId)
          .eq('buyer_phone', buyerPhone)
          .eq('product_name', productName)
          .limit(1);

        if (existing && existing.length > 0) {
          skipped += 1;
          continue;
        }

        const { error: insErr } = await supabase.from('leads').insert({
          client_id: clientId,
          buyer_name: item.sender_name || 'TradeIndia Buyer',
          buyer_phone: buyerPhone,
          buyer_email: item.sender_email || '',
          product_name: productName,
          original_message: item.message || '',
          source: 'tradeindia',
          reply_status: 'pending',
          quote_sent: false,
        });
        if (!insErr) inserted += 1;
      }

      return res.json({
        ok: true,
        fetched: payload.length,
        inserted,
        skipped,
        range: `${sevenDaysAgo} to ${today}`,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // -------------------------------------------------------
  // 7. ADMIN UNMODERATED TAB
  // -------------------------------------------------------
  router.get('/admin/unmoderated', async (req, res) => {
    try {
      const [signupsRes, leadsRes, clientsRes] = await Promise.all([
        supabase
          .from('signup_leads')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
        supabase
          .from('leads')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
        supabase
          .from('clients')
          .select('id,company_name,plan_tier,supplier_details')
          .order('company_name', { ascending: true }),
      ]);

      const signups = (signupsRes.data || [])
        .filter((s) => !['converted', 'live', 'archived', 'rejected'].includes(String(s.status || '').toLowerCase()))
        .map((s) => ({
          id: s.id,
          item_type: 'signup',
          name: s.company_name || s.full_name || s.email || 'Unregistered Signup',
          full_name: s.full_name || '',
          company_name: s.company_name || '',
          email: s.email || '',
          phone: s.phone || '',
          email_verified: Boolean(s.email_verified),
          status: s.status || 'started',
          created_at: s.updated_at || s.created_at,
          notes: s.admin_notes || '',
        }));

      const enquiries = (leadsRes.data || [])
        .filter(
          (l) =>
            !l.client_id ||
            String(l.reply_status || '').toLowerCase() === 'pending' ||
            !String(l.buyer_email || '').trim()
        )
        .map((l) => ({
          id: l.id,
          item_type: 'enquiry',
          client_id: l.client_id || '',
          name: l.buyer_name || l.buyer_phone || 'Unassigned Enquiry',
          buyer_name: l.buyer_name || '',
          phone: l.buyer_phone || '',
          email: l.buyer_email || '',
          email_verified: Boolean(l.email_verified || (l.buyer_email && String(l.buyer_email).includes('@'))),
          product_name: l.product_name || '',
          message: l.original_message || '',
          source: l.source || 'other',
          status: l.client_id ? (l.reply_status || 'pending') : 'unregistered',
          created_at: l.created_at,
        }));

      const clients = (clientsRes.data || []).map((c) => {
        const sd = c.supplier_details && typeof c.supplier_details === 'object' ? c.supplier_details : {};
        return {
          id: c.id,
          company_name: c.company_name || 'Unnamed Seller',
          email: sd.email || '',
          plan_tier: c.plan_tier || 'trial',
        };
      });

      return res.json({
        ok: true,
        items: [...signups, ...enquiries],
        signups_count: signups.length,
        enquiries_count: enquiries.length,
        clients,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/admin/unmoderated/activate', async (req, res) => {
    try {
      const body = req.body || {};
      const { item_type, id } = body;
      if (!item_type || !id) {
        return res.status(400).json({ ok: false, error: 'Missing item_type or id' });
      }

      if (item_type === 'signup') {
        const companyName = String(body.company_name || body.full_name || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const phone = String(body.phone || '').trim();
        const planTier = ['trial', 'basic', 'pro'].includes(body.plan_tier) ? body.plan_tier : 'trial';

        if (!companyName || !email) {
          return res.status(400).json({ ok: false, error: 'Company Name and Email are required.' });
        }

        const { data: allClients } = await supabase
          .from('clients')
          .select('id,company_name,plan_tier,supplier_details');

        const existingClient = (allClients || []).find((c) => {
          const sd = c.supplier_details && typeof c.supplier_details === 'object' ? c.supplier_details : {};
          return (
            String(sd.email || '').trim().toLowerCase() === email ||
            String(c.company_name || '').trim().toLowerCase() === companyName.toLowerCase()
          );
        });

        let liveClient;
        if (existingClient) {
          const prevSd =
            existingClient.supplier_details && typeof existingClient.supplier_details === 'object'
              ? { ...existingClient.supplier_details }
              : {};
          prevSd.email = email;
          if (phone) prevSd.phone = phone;

          const { data: upd, error: uErr } = await supabase
            .from('clients')
            .update({
              company_name: companyName,
              plan_tier: planTier,
              is_active: true,
              is_suspended: false,
              supplier_details: prevSd,
            })
            .eq('id', existingClient.id)
            .select('id,company_name,plan_tier')
            .maybeSingle();
          if (uErr) return res.status(500).json({ ok: false, error: uErr.message });
          liveClient = upd;
        } else {
          const trialEnds = new Date(Date.now() + 7 * 86400000).toISOString();
          const { data: ins, error: iErr } = await supabase
            .from('clients')
            .insert({
              company_name: companyName,
              plan_tier: planTier,
              is_active: true,
              is_suspended: false,
              trial_ends_at: trialEnds,
              supplier_details: { email, phone: phone || '' },
            })
            .select('id,company_name,plan_tier')
            .maybeSingle();
          if (iErr) return res.status(500).json({ ok: false, error: iErr.message });
          liveClient = ins;
        }

        await supabase
          .from('signup_leads')
          .update({
            status: 'converted',
            company_name: companyName,
            phone: phone || null,
            admin_notes: body.notes || 'Activated & made live by Admin',
            updated_at: new Date().toISOString(),
          })
          .eq('id', id);

        return res.json({
          ok: true,
          message: `Seller "${liveClient.company_name}" is now LIVE (${liveClient.plan_tier.toUpperCase()}).`,
          client: liveClient,
        });
      }

      if (item_type === 'enquiry') {
        const targetClientId = String(body.client_id || '').trim();
        if (!targetClientId) {
          return res.status(400).json({ ok: false, error: 'Select a target Seller to assign this enquiry.' });
        }

        const { data: updated, error } = await supabase
          .from('leads')
          .update({
            client_id: targetClientId,
            buyer_name: String(body.buyer_name || 'Buyer').trim(),
            buyer_phone: String(body.phone || '').trim(),
            buyer_email: String(body.email || '').trim(),
            product_name: String(body.product_name || 'Product Enquiry').trim(),
            original_message: String(body.message || '').trim(),
            reply_status: 'pending',
          })
          .eq('id', id)
          .select('id,buyer_name,client_id,product_name')
          .maybeSingle();

        if (error) return res.status(500).json({ ok: false, error: error.message });
        return res.json({
          ok: true,
          message: `Enquiry "${updated.buyer_name}" updated and LIVE in seller dashboard.`,
          lead: updated,
        });
      }

      return res.status(400).json({ ok: false, error: 'Invalid item_type' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });


  // -------------------------------------------------------
  // NEW: SELLER AI ASSISTANT & KNOWLEDGE BASE SETTINGS
  // -------------------------------------------------------
  router.get('/ai-settings', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });
      const { data, error } = await supabase
        .from('clients')
        .select('id,company_name,ai_settings')
        .eq('id', clientId)
        .maybeSingle();
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, ai_settings: data?.ai_settings || { auto_reply_enabled: true, max_replies_per_lead: 6, knowledge_base: '', faqs: '', guardrails: '', default_language: 'auto' } });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/ai-settings', async (req, res) => {
    try {
      const clientId = getClientId(req);
      if (!clientId) return res.status(400).json({ ok: false, error: 'Missing client_id' });
      const b = req.body || {};
      const clean = {
        auto_reply_enabled: typeof b.auto_reply_enabled === 'boolean' ? b.auto_reply_enabled : true,
        max_replies_per_lead: Math.max(1, Math.min(Number(b.max_replies_per_lead || 6), 15)),
        default_language: String(b.default_language || 'auto').slice(0, 60),
        knowledge_base: String(b.knowledge_base || '').slice(0, 6000),
        faqs: String(b.faqs || '').slice(0, 4000),
        guardrails: String(b.guardrails || '').slice(0, 2000),
        updated_at: new Date().toISOString(),
      };
      const { data, error } = await supabase
        .from('clients')
        .update({ ai_settings: clean })
        .eq('id', clientId)
        .select('id,ai_settings')
        .maybeSingle();
      if (error) return res.status(500).json({ ok: false, error: error.message });
      await logAuditEvent(supabase, {
        actor_id: req.user?.id,
        actor_email: req.user?.email,
        actor_role: req.userRole,
        client_id: clientId,
        action: 'update_ai_settings',
        target_type: 'client',
        target_id: clientId,
      });
      return res.json({ ok: true, ai_settings: data?.ai_settings || clean });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 1-Click Human Intervention: Pause / Resume AI on a specific lead
  router.patch('/leads/:id/ai-status', async (req, res) => {
    try {
      const clientId = getClientId(req);
      const { id } = req.params;
      if (!clientId || !id) return res.status(400).json({ ok: false, error: 'Missing client_id or lead id' });
      const updates = {};
      if (typeof req.body?.ai_paused === 'boolean') updates.ai_paused = req.body.ai_paused;
      if (typeof req.body?.needs_human === 'boolean') updates.needs_human = req.body.needs_human;
      const { data, error } = await supabase
        .from('leads')
        .update(updates)
        .eq('id', id)
        .eq('client_id', clientId)
        .select('id,ai_paused,needs_human,ai_reply_count')
        .maybeSingle();
      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, lead: data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Admin AI & Meta Connector Health
  router.get('/admin/ai-health', async (_req, res) => {
    return res.json({
      ok: true,
      providers: {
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
      },
      checked_at: new Date().toISOString(),
    });
  });

  return router;
}
