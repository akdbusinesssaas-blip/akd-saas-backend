// routes/core-crm-routes.js (ES Module)
// Mount in server.js:
//   import createCoreCrmRoutes from './routes/core-crm-routes.js';
//   app.use('/api/crm', createCoreCrmRoutes(supabase));

import express from 'express';

const PRO_MAX_SEATS = 5;

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (str.includes('"') || str.includes(',') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d+]/g, '');
}

async function generateSequentialDocNumber(supabase, clientId, docType) {
  const year = new Date().getFullYear();
  const prefix = docType === 'invoice' ? `INV-${year}-` : `QT-${year}-`;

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

  // Helper: read clientId from header, query, or body
  const getClientId = (req) =>
    req.headers['x-client-id'] || req.query.client_id || req.body?.client_id || null;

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

      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .eq('client_id', clientId)
        .eq('lead_id', leadId)
        .order('created_at', { ascending: true });

      if (error) return res.status(500).json({ ok: false, error: error.message });
      return res.json({ ok: true, messages: data || [] });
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
        .single();

      if (error) return res.status(500).json({ ok: false, error: error.message });

      // Keep lead's last_message_at fresh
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
        .single();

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
        .single();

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
        .single();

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
  // 3. PRO PLAN TEAM MANAGEMENT (5 SEATS)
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
        .single();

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
        .single();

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
        .single();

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
        .single();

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
        .single();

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

      // Fetch existing phones to skip duplicates cleanly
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

        toInsert.push({
          client_id: clientId,
          buyer_name: row.name || row.buyer_name || 'Unknown Buyer',
          buyer_phone: phone || null,
          buyer_city: row.city || row.buyer_city || null,
          product: row.product || row.requirement || 'General Enquiry',
          source: row.source || 'other',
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
        .select('buyer_name,buyer_phone,buyer_city,product,source,quote_sent,next_follow_up,created_at')
        .eq('client_id', clientId)
        .order('created_at', { ascending: false })
        .limit(5000);

      if (error) return res.status(500).json({ ok: false, error: error.message });

      const headers = [
        'Name',
        'Phone',
        'City',
        'Product',
        'Source',
        'Quote Sent',
        'Next Follow-Up',
        'Created At',
      ];
      const lines = [headers.join(',')];
      for (const r of data || []) {
        lines.push(
          [
            r.buyer_name,
            r.buyer_phone,
            r.buyer_city,
            r.product,
            r.source,
            r.quote_sent ? 'Yes' : 'No',
            r.next_follow_up || '',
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

  return router;
}
