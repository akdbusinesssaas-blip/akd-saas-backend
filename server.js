import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import cron from 'node-cron';
import Razorpay from 'razorpay';
import PDFDocument from 'pdfkit';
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

const BRAND_FOOTER = '_Powered by BS Sangnex AI CRM_';
const BRAND_FOOTER_INLINE = 'Powered by BS Sangnex AI CRM';

function appendBrandFooter(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return BRAND_FOOTER;
  if (clean.toLowerCase().includes('powered by bs sangnex ai crm')) return clean;
  return `${clean}\n\n${BRAND_FOOTER}`;
}

function appendTemplateBrandFooter(text = '') {
  const clean = String(text || 'Thank you for your enquiry.').replace(/\s+/g, ' ').trim();
  if (clean.toLowerCase().includes('powered by bs sangnex ai crm')) return clean.slice(0, 900);
  const suffix = ` — ${BRAND_FOOTER_INLINE}`;
  return `${clean.slice(0, 900 - suffix.length)}${suffix}`;
}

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
  pa: 'Punjabi'
};

function getRazorpayClient() {
  const key_id = (process.env.RAZORPAY_KEY_ID || '').trim();
  const key_secret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!key_id || !key_secret) throw new Error('Razorpay API keys not configured on server');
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
    try { return JSON.parse(text); } catch { return { ok: res.ok }; }
  } catch (err) {
    console.error('Google Drive sync error:', err.message);
    return { ok: false, error: err.message };
  }
}

async function callGeminiText(prompt, temperature = 0.2) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return '';
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature }
      })
    }
  );
  if (!res.ok) return '';
  const data = await res.json();
  return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

async function detectAndTranslateMessage(text, sellerLang = 'hi') {
  if (!text) return { detected_lang: 'en', translated: '' };
  const toName = LANG_NAMES[sellerLang] || 'Hindi';
  const prompt = `Detect the language of this WhatsApp buyer message and translate it into ${toName}.
Keep numbers, quantities, prices, GST, HSN, and model specs in English digits.
Return ONLY valid JSON:
{"detected_lang":"en|hi|ta|te|kn|ml|mr|gu|bn|pa","translated":""}

Message:
${text}`;
  try {
    const raw = await callGeminiText(prompt, 0.1);
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      return {
        detected_lang: parsed.detected_lang || 'en',
        translated: parsed.translated || text
      };
    }
  } catch (err) {
    console.error('detectAndTranslateMessage error:', err.message);
  }
  return { detected_lang: 'en', translated: text };
}

async function translateSupplierReply(text, fromLang = 'hi', toLang = 'en') {
  if (!text || !toLang || fromLang === toLang) return text;
  const fromName = LANG_NAMES[fromLang] || 'Hindi or English';
  const toName = LANG_NAMES[toLang] || 'English';
  const prompt = `Translate this supplier business reply from ${fromName} to ${toName}.
Keep numbers, prices (e.g. Rs. 1,500), quantities (e.g. 500 kg), GST, HSN, and model specs in English digits.
Return ONLY the translated message text.

Message:
${text}`;
  try {
    const out = await callGeminiText(prompt, 0.2);
    return out || text;
  } catch (err) {
    console.error('translateSupplierReply error:', err.message);
    return text;
  }
}

async function sendWhatsAppText({ phoneNumberId, accessToken, toPhone, text }) {
  const cleanPhone = String(toPhone || '').replace(/\D/g, '');
  const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const finalBody = appendBrandFooter(text);
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: formattedPhone,
      type: 'text',
      text: { body: finalBody }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'WhatsApp text send failed');
  return data;
}

function findMatchingCatalogItem(catalog, queryText = '') {
  if (!Array.isArray(catalog) || catalog.length === 0) return null;
  const words = String(queryText || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  if (words.length > 0) {
    const match = catalog.find((item) => {
      const hay = `${item.product_name || ''} ${Array.isArray(item.specifications) ? item.specifications.join(' ') : item.specification || ''}`.toLowerCase();
      return words.some((w) => hay.includes(w));
    });
    if (match) return match;
  }
  return catalog[0];
}

function extractQuantity(text = '') {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(?:kg|gm|mtr|pcs|box|ton|ltr|ft|roll|set|pkt|pieces|units?)?/i);
  const q = m ? Number(m[1]) : 1;
  return q > 0 ? q : 1;
}

function generateMultiProductPdfBuffer({ client, supplier = {}, buyerCompany = '', buyerName = '', buyerGst = '', buyerPhone = '', buyerEmail = '', items = [] }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const sup = { ...(client.supplier_details || {}), ...(supplier || {}) };
      doc.fontSize(18).font('Helvetica-Bold').fillColor('#111111').text(client.company_name || 'BS Sangnex Partner');
      doc.fontSize(9.5).font('Helvetica').fillColor('#444444');
      if (sup.contact_person) doc.text(`Contact Person: ${sup.contact_person}`);
      if (sup.gst) doc.text(`Supplier GSTIN: ${sup.gst}`);
      if (sup.phone || sup.email) doc.text([sup.phone ? `Phone: ${sup.phone}` : '', sup.email ? `Email: ${sup.email}` : ''].filter(Boolean).join('  |  '));
      if (sup.address) doc.text(`Address: ${sup.address}`);

      doc.moveUp(2);
      doc.fontSize(10).font('Helvetica-Bold').fillColor('#2563eb').text('OFFICIAL QUOTATION', { align: 'right' });
      doc.fontSize(9).font('Helvetica').fillColor('#555555').text(`Date: ${new Date().toLocaleDateString('en-IN')}`, { align: 'right' });
      doc.text(`Quote No: QT-${Date.now().toString().slice(-6)}`, { align: 'right' });

      doc.moveDown(1.2);
      doc.moveTo(40, doc.y).lineTo(555, doc.y).strokeColor('#dddddd').stroke();
      doc.moveDown(0.8);

      doc.fillColor('#000000').fontSize(10.5).font('Helvetica-Bold').text('Quotation To (Buyer):');
      doc.font('Helvetica').fontSize(9.5);
      if (buyerCompany) doc.text(`Company: ${buyerCompany}`);
      doc.text(`Contact Person: ${buyerName || 'Valued Customer'}`);
      if (buyerGst) doc.text(`Buyer GSTIN: ${buyerGst}`);
      if (buyerPhone || buyerEmail) doc.text([buyerPhone ? `Phone: ${buyerPhone}` : '', buyerEmail ? `Email: ${buyerEmail}` : ''].filter(Boolean).join('  |  '));
      doc.moveDown(0.9);

      let totalBase = 0;
      let totalGst = 0;
      (items || []).forEach((item, idx) => {
        const qty = Number(item.qty ?? item.quantity ?? 1) || 1;
        const rate = Number(item.price || 0);
        const gstRate = Number(item.gst_rate ?? 18);
        const unit = item.unit || 'pcs';
        const lineBase = rate * qty;
        const lineGst = (lineBase * gstRate) / 100;
        const lineTotal = lineBase + lineGst;
        totalBase += lineBase;
        totalGst += lineGst;

        doc.fontSize(10.5).font('Helvetica-Bold').fillColor('#111111').text(`${idx + 1}. ${item.product_name || 'Product'}`);
        const specs = Array.isArray(item.specifications) ? item.specifications.slice(0, 50) : item.specification ? [item.specification] : [];
        if (specs.length > 0) {
          doc.fontSize(8.5).font('Helvetica').fillColor('#444444');
          specs.forEach((s, sIdx) => doc.text(`   • Spec ${sIdx + 1}: ${s}`));
        }
        doc.fontSize(9.5).font('Helvetica').fillColor('#000000').text(`   Qty: ${qty} ${unit}  |  Rate: Rs. ${rate.toFixed(2)}/${unit}  |  Base: Rs. ${lineBase.toFixed(2)}  |  GST (${gstRate}%): Rs. ${lineGst.toFixed(2)}  |  Line Total: Rs. ${lineTotal.toFixed(2)}`);
        doc.moveDown(0.55);
      });

      const grandTotal = totalBase + totalGst;
      doc.moveTo(40, doc.y).lineTo(555, doc.y).strokeColor('#dddddd').stroke();
      doc.moveDown(0.8);
      doc.fontSize(10.5).font('Helvetica-Bold').text('Grand Summary:');
      doc.font('Helvetica').fontSize(9.5).text(`Total Base Amount: Rs. ${totalBase.toFixed(2)}`).text(`Total GST Amount: Rs. ${totalGst.toFixed(2)}`);
      doc.font('Helvetica-Bold').fontSize(11.5).text(`Grand Total (Incl. GST): Rs. ${grandTotal.toFixed(2)}`);
      doc.moveDown(1);
      doc.fontSize(9.5).font('Helvetica-Bold').fillColor('#b45309').text('Terms & Conditions:');
      doc.font('Helvetica').fontSize(8.5).fillColor('#333333').text('• Loading / Forwarding / Transportation charges extra as actual.').text('• Prices are subject to order confirmation.');
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function generateQuotationPdfBuffer({ client, buyerName, buyerPhone, productName, message }) {
  const item = findMatchingCatalogItem(client.quotation_catalog, `${productName} ${message}`);
  const qty = extractQuantity(message);
  const items = item ? [{ ...item, qty, quantity: qty }] : [{ product_name: productName || 'Product Enquiry', price: 0, gst_rate: 18, unit: 'pcs', qty, quantity: qty }];
  return generateMultiProductPdfBuffer({ client, buyerName, buyerPhone, items });
}

async function sendQuotationEmails({ client, buyerName, buyerEmail, supplierEmail, pdfBuffer, grandTotal }) {
  const recipients = [buyerEmail, supplierEmail].map((e) => (e || '').trim()).filter(Boolean);
  if (recipients.length === 0) throw new Error('No recipient email provided');
  const safeCompany = (client.company_name || 'BS_Sangnex').replace(/\s+/g, '_');
  const result = await sendToGoogleDrive({
    action: 'send_quotation_email',
    recipients,
    senderName: client.company_name || 'BS Sangnex Partner',
    subject: `Official Quotation from ${client.company_name || 'BS Sangnex Partner'}`,
    body: `Namaste ${buyerName || 'Sir/Madam'},\n\nPlease find attached the official quotation from ${client.company_name}.\nGrand Total (Incl. GST): Rs. ${Number(grandTotal || 0).toFixed(2)}\n\nNote: Loading / Forwarding / Transportation charges extra as actual.\n\nRegards,\n${client.company_name}\n\nPowered by BS Sangnex AI CRM`,
    filename: `${safeCompany}_Quotation.pdf`,
    pdfBase64: pdfBuffer.toString('base64')
  });
  if (!result.ok) throw new Error(result.error || 'Apps Script email failed');
}

async function uploadWhatsAppMedia({ phoneNumberId, accessToken, buffer, filename }) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), filename);
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form
  });
  const data = await res.json();
  if (!res.ok || !data.id) throw new Error(data?.error?.message || 'WhatsApp media upload failed');
  return data.id;
}

async function sendWhatsAppDocument({ phoneNumberId, accessToken, toPhone, mediaId, filename, caption }) {
  const cleanPhone = String(toPhone || '').replace(/\D/g, '');
  const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const finalCaption = appendBrandFooter(caption || 'Please find attached our official quotation.');
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: formattedPhone,
      type: 'document',
      document: { id: mediaId, filename: filename || 'Quotation.pdf', caption: finalCaption }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'WhatsApp document send failed');
  return data;
}

function formatQuotationCatalog(catalog, queryText = '') {
  if (!Array.isArray(catalog) || catalog.length === 0) return 'No structured catalog added.';
  const words = String(queryText || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  let matched = catalog.slice(0, 1000);
  if (words.length > 0 && matched.length > 25) {
    const scored = matched.filter((item) => {
      const hay = `${item.product_name || ''} ${Array.isArray(item.specifications) ? item.specifications.join(' ') : item.specification || ''}`.toLowerCase();
      return words.some((w) => hay.includes(w));
    });
    matched = scored.length > 0 ? scored.slice(0, 25) : matched.slice(0, 25);
  } else {
    matched = matched.slice(0, 25);
  }
  return matched.map((item, idx) => {
    const base = Number(item.price || 0);
    const gstRate = Number(item.gst_rate ?? 18);
    const withGst = (base * (1 + gstRate / 100)).toFixed(2);
    const specs = Array.isArray(item.specifications) ? item.specifications.slice(0, 50).join(', ') : item.specification || '-';
    return `${idx + 1}. Product: ${item.product_name || '-'} | Specs: ${specs} | Rate: Rs.${base}/${item.unit || 'pcs'} + ${gstRate}% GST (Total Rs.${withGst}/${item.unit || 'pcs'})`;
  }).join('\n');
}

async function generateAiReply({ companyName, aiContext, quotationCatalog, buyerName, productName, message }) {
  const catalogText = formatQuotationCatalog(quotationCatalog, `${productName} ${message}`);
  const fallback = `Namaste ${buyerName || 'Sir/Madam'}, thank you for your enquiry for ${productName || 'our product'} at ${companyName}. Applicable GST extra. Loading / Forwarding / Transportation charges extra as actual.`;
  try {
    const prompt = `You are a professional sales assistant for "${companyName}".
Company Info: ${aiContext || 'Standard supplier'}.
Catalog:
${catalogText}

Buyer: ${buyerName || 'Customer'}
Product: ${productName || 'Product'}
Message: ${message || 'Interested in quotation'}

Write a short 2-line WhatsApp caption introducing the attached PDF Quotation, mentioning applicable GST % and "Loading / Forwarding / Transportation charges extra as actual."`;
    const reply = await callGeminiText(prompt, 0.3);
    return reply || fallback;
  } catch (err) {
    return fallback;
  }
}

async function sendWhatsAppTemplate({ phoneNumberId, accessToken, templateName, toPhone, buyerName, companyName, aiReply }) {
  const cleanPhone = String(toPhone || '').replace(/\D/g, '');
  const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const tpl = (templateName || 'enquiry_welcome_utility').trim();
  const templatePayload = tpl === 'hello_world'
    ? { name: 'hello_world', language: { code: 'en_US' } }
    : {
        name: tpl,
        language: { code: 'en' },
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: (buyerName || 'Customer').slice(0, 60) },
            { type: 'text', text: (companyName || 'BS Sangnex Partner').slice(0, 60) },
            { type: 'text', text: appendTemplateBrandFooter(aiReply) }
          ]
        }]
      };
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: formattedPhone, type: 'template', template: templatePayload })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'WhatsApp API error');
  return data;
}

async function processIncomingLead({ client, buyerName, buyerPhone, buyerEmail, productName, message, source }) {
  const sellerLang = client.preferred_language || 'hi';
  const { detected_lang, translated } = message
    ? await detectAndTranslateMessage(message, sellerLang)
    : { detected_lang: 'en', translated: '' };

  const { data: leadRow, error: leadErr } = await supabase
    .from('leads')
    .insert({
      client_id: client.id,
      buyer_name: buyerName || 'Buyer',
      buyer_phone: buyerPhone || '',
      buyer_email: buyerEmail || '',
      product_name: productName || '-',
      source: source || 'indiamart',
      reply_status: 'pending',
      buyer_lang: detected_lang,
      original_message: message || '',
      translated_message: translated || ''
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
    message: translated || message
  });

  const { data: waIntegration } = await supabase
    .from('integrations')
    .select('*')
    .eq('client_id', client.id)
    .eq('provider', 'whatsapp')
    .single();

  let replyStatus = 'skipped';
  if (client.is_active && waIntegration?.is_enabled && waIntegration?.credentials?.phone_number_id && waIntegration?.credentials?.access_token && buyerPhone) {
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
    message: appendBrandFooter(aiReply),
    timestamp: new Date().toLocaleString('en-IN')
  });

  return { leadId: leadRow.id, replyStatus, aiReply, buyerLang: detected_lang, translatedMessage: translated };
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'BS Sangnex AI CRM Backend' });
});

app.post('/api/quotation/generate', async (req, res) => {
  try {
    const { clientId, supplier, buyerCompany, buyerName, buyerGst, buyerPhone, buyerEmail, supplierEmail, items, mode, sendEmail } = req.body || {};
    if (!clientId || !Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Select at least 1 product' });
    const { data: client } = await supabase.from('clients').select('*').eq('id', clientId).single();
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const pdfBuffer = await generateMultiProductPdfBuffer({ client, supplier, buyerCompany, buyerName, buyerGst, buyerPhone, buyerEmail, items });
    if (sendEmail === true || mode === 'email') {
      const grandTotal = items.reduce((sum, it) => {
        const qty = Number(it.qty ?? it.quantity ?? 1) || 1;
        const base = Number(it.price || 0) * qty;
        return sum + base + (base * Number(it.gst_rate ?? 18)) / 100;
      }, 0);
      await sendQuotationEmails({ client, buyerName, buyerEmail, supplierEmail: supplierEmail || supplier?.email || client.supplier_details?.email || '', pdfBuffer, grandTotal });
      return res.json({ ok: true, message: 'Quotation PDF sent to Buyer & Supplier email!' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="Quotation.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/quotation-pdf/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase.from('integrations').select('client_id').eq('webhook_token', req.params.webhookToken).single();
    if (!imInt) return res.status(404).send('Invalid webhook token');
    const { data: client } = await supabase.from('clients').select('*').eq('id', imInt.client_id).single();
    if (!client) return res.status(404).send('Client not found');
    const pdfBuffer = await generateQuotationPdfBuffer({
      client,
      buyerName: req.query.buyer || 'Sample Buyer',
      buyerPhone: req.query.phone || '',
      productName: req.query.product || '',
      message: req.query.qty ? `${req.query.qty} units` : '10 units'
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Quotation.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.get('/api/register-wa/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase.from('integrations').select('client_id').eq('webhook_token', req.params.webhookToken).single();
    if (!imInt) return res.status(404).json({ error: 'Invalid webhook token' });
    const { data: waInt } = await supabase.from('integrations').select('*').eq('client_id', imInt.client_id).eq('provider', 'whatsapp').single();
    const phoneId = waInt?.credentials?.phone_number_id?.trim();
    const token = waInt?.credentials?.access_token?.trim();
    if (!phoneId || !token) return res.status(400).json({ error: 'Save Phone Number ID and Access Token first' });
    const r = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin: '123456' })
    });
    res.status(r.status).json(await r.json());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/test-lead/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase.from('integrations').select('client_id').eq('webhook_token', req.params.webhookToken).single();
    if (!imInt) return res.status(404).json({ error: 'Invalid webhook token' });
    const { data: client } = await supabase.from('clients').select('*').eq('id', imInt.client_id).single();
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
    res.json({ status: 'ok', message: 'Test lead processed!', ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/webhooks/indiamart/:webhookToken', async (req, res) => {
  try {
    const { data: imInt } = await supabase.from('integrations').select('client_id, is_enabled').eq('webhook_token', req.params.webhookToken).single();
    if (!imInt || !imInt.is_enabled) return res.status(404).json({ error: 'Integration not found or disabled' });
    const { data: client } = await supabase.from('clients').select('*').eq('id', imInt.client_id).single();
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const body = req.body?.RESPONSE || req.body || {};
    const result = await processIncomingLead({
      client,
      buyerName: body.SENDER_NAME || body.sender_name || 'IndiaMART Buyer',
      buyerPhone: body.SENDER_MOBILE || body.sender_mobile || '',
      buyerEmail: body.SENDER_EMAIL || body.sender_email || '',
      productName: body.QUERY_PRODUCT_NAME || body.SUBJECT || body.subject || 'Product Enquiry',
      message: body.QUERY_MESSAGE || body.query_message || '',
      source: 'indiamart'
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/webhooks/bssangnex/:webhookToken', async (req, res) => {
  try {
    const { data: intRow } = await supabase.from('integrations').select('client_id, is_enabled').eq('webhook_token', String(req.params.webhookToken || '').trim()).single();
    if (!intRow) return res.status(404).json({ ok: false, error: 'Invalid BS SANGNEX webhook token' });
    const { data: client } = await supabase.from('clients').select('*').eq('id', intRow.client_id).single();
    if (!client) return res.status(404).json({ ok: false, error: 'Client not found' });
    const body = req.body || {};
    if (body.event === 'connection_test') return res.json({ ok: true, message: 'BS SANGNEX connected to BS Sangnex AI CRM!', company_name: client.company_name });
    const list = Array.isArray(body.leads) && body.leads.length > 0 ? body.leads.slice(0, 50) : [body];
    const results = [];
    for (const lead of list) {
      const message = `${lead.buyer_city ? `City: ${lead.buyer_city}. ` : ''}${lead.quantity ? `Qty: ${lead.quantity}. ` : ''}${lead.message || ''}`.trim();
      results.push(await processIncomingLead({
        client,
        buyerName: lead.buyer_name || 'BS SANGNEX Buyer',
        buyerPhone: lead.buyer_phone || lead.buyer_mobile || '',
        buyerEmail: lead.buyer_email || '',
        productName: lead.product_name || 'Product Enquiry',
        message,
        source: 'bs_sangnex'
      }));
    }
    res.json({ ok: true, synced_count: results.length, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/webhook/bssangnex', async (req, res) => {
  try {
    const token = String(req.headers['x-api-key'] || '').trim();
    if (!token || token.length < 8) return res.status(401).json({ ok: false, error: 'Missing or invalid x-api-key header' });
    const { data: intRow } = await supabase.from('integrations').select('client_id, is_enabled').eq('webhook_token', token).single();
    if (!intRow) return res.status(403).json({ ok: false, error: 'Invalid BS SANGNEX API Key' });
    const { data: client } = await supabase.from('clients').select('*').eq('id', intRow.client_id).single();
    if (!client) return res.status(404).json({ ok: false, error: 'Client not found' });
    const body = req.body || {};
    if (body.event === 'connection_test') return res.json({ ok: true, message: 'BS SANGNEX connected to BS Sangnex AI CRM!', company_name: client.company_name });
    const list = Array.isArray(body.leads) && body.leads.length > 0 ? body.leads.slice(0, 50) : [body];
    const results = [];
    for (const lead of list) {
      const message = `${lead.buyer_city ? `City: ${lead.buyer_city}. ` : ''}${lead.quantity ? `Qty: ${lead.quantity}. ` : ''}${lead.message || ''}`.trim();
      results.push(await processIncomingLead({
        client,
        buyerName: lead.buyer_name || 'BS SANGNEX Buyer',
        buyerPhone: lead.buyer_phone || lead.buyer_mobile || '',
        buyerEmail: lead.buyer_email || '',
        productName: lead.product_name || 'Product Enquiry',
        message,
        source: 'bs_sangnex'
      }));
    }
    res.json({ ok: true, synced_count: results.length, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Meta WhatsApp Webhook Verification
app.get('/api/webhooks/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN || 'akd_wa_verify_2026';
  if (mode === 'subscribe' && token === verifyToken) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

// Incoming WhatsApp Message -> Auto-Detect Language -> Translate to Seller Language -> Save Lead + Send PDF Quote
app.post('/api/webhooks/whatsapp', async (req, res) => {
  res.sendStatus(200);
  try {
    const change = req.body?.entry?.[0]?.changes?.[0]?.value;
    const phoneNumberId = change?.metadata?.phone_number_id;
    const msg = change?.messages?.[0];
    if (!phoneNumberId || !msg) return;

    const buyerPhone = msg.from;
    const buyerName = change?.contacts?.[0]?.profile?.name || 'WhatsApp Buyer';
    const textBody = msg.text?.body?.trim() || '';
    if (!textBody) return;

    const { data: integrations } = await supabase.from('integrations').select('*').eq('provider', 'whatsapp').eq('is_enabled', true);
    const waInt = (integrations || []).find((i) => i.credentials?.phone_number_id?.trim() === phoneNumberId);
    if (!waInt) return;

    const { data: client } = await supabase.from('clients').select('*').eq('id', waInt.client_id).single();
    if (!client || !client.is_active) return;

    const sellerLang = client.preferred_language || 'hi';
    const { detected_lang, translated } = await detectAndTranslateMessage(textBody, sellerLang);

    const { data: existingLeads } = await supabase
      .from('leads')
      .select('id')
      .eq('client_id', client.id)
      .eq('buyer_phone', buyerPhone)
      .order('created_at', { ascending: false })
      .limit(1);

    let leadId = existingLeads?.[0]?.id;
    if (leadId) {
      await supabase.from('leads').update({
        buyer_lang: detected_lang,
        original_message: textBody,
        translated_message: translated
      }).eq('id', leadId);
    } else {
      const { data: newLead } = await supabase.from('leads').insert({
        client_id: client.id,
        source: 'whatsapp',
        buyer_name: buyerName,
        buyer_phone: buyerPhone,
        product_name: translated.slice(0, 120),
        reply_status: 'pending',
        buyer_lang: detected_lang,
        original_message: textBody,
        translated_message: translated
      }).select().single();
      leadId = newLead?.id;
    }

    await supabase.from('message_logs').insert({
      client_id: client.id,
      lead_id: leadId || null,
      direction: 'inbound',
      buyer_lang: detected_lang,
      original_text: textBody,
      translated_text: translated
    });

    await sendToGoogleDrive({
      action: 'log_chat',
      company_name: client.company_name,
      source: 'whatsapp',
      buyer_name: buyerName,
      buyer_phone: buyerPhone,
      product_name: `WhatsApp (${detected_lang})`,
      direction: 'Inbound (Buyer)',
      message: `${textBody}\n→ [${sellerLang}]: ${translated}`,
      timestamp: new Date().toLocaleString('en-IN')
    });

    // Auto PDF Quotation + Bilingual Caption (+ BS Sangnex AI CRM footer)
    const accessToken = waInt.credentials.access_token.trim();
    const pdfBuffer = await generateQuotationPdfBuffer({ client, buyerName, buyerPhone, productName: translated, message: translated });
    const filename = `${(client.company_name || 'BS_Sangnex').replace(/\s+/g, '_')}_Quotation.pdf`;
    const mediaId = await uploadWhatsAppMedia({ phoneNumberId, accessToken, buffer: pdfBuffer, filename });
    const englishCaption = await generateAiReply({ companyName: client.company_name, aiContext: client.ai_business_context, quotationCatalog: client.quotation_catalog, buyerName, productName: translated, message: translated });
    const finalCaption = detected_lang !== 'en' ? await translateSupplierReply(englishCaption, 'en', detected_lang) : englishCaption;

    await sendWhatsAppDocument({ phoneNumberId, accessToken, toPhone: buyerPhone, mediaId, filename, caption: finalCaption });

    if (leadId) await supabase.from('leads').update({ reply_status: 'sent' }).eq('id', leadId);
    await sendToGoogleDrive({
      action: 'log_chat',
      company_name: client.company_name,
      source: 'whatsapp',
      buyer_name: buyerName,
      buyer_phone: buyerPhone,
      product_name: 'PDF Quotation Sent',
      direction: `Outbound (${detected_lang})`,
      message: appendBrandFooter(finalCaption),
      timestamp: new Date().toLocaleString('en-IN')
    });
  } catch (err) {
    console.error('WhatsApp webhook error:', err.message);
  }
});

// Seller Reply (in Seller Language) -> Auto-Translate to Buyer Language -> Send via Meta Cloud API OR Manual Mode fallback (+ Brand Footer)
app.post('/api/whatsapp/reply', async (req, res) => {
  try {
    const { clientId, leadId, buyerPhone, replyText, buyerLang, sellerLang } = req.body || {};
    if (!clientId || !buyerPhone || !replyText) return res.status(400).json({ error: 'clientId, buyerPhone and replyText are required' });

    const targetLang = buyerLang || 'en';
    const translatedReply = await translateSupplierReply(replyText.trim(), sellerLang || 'hi', targetLang);
    const finalSentText = appendBrandFooter(translatedReply);

    const { data: waInt } = await supabase
      .from('integrations')
      .select('*')
      .eq('client_id', clientId)
      .eq('provider', 'whatsapp')
      .eq('is_enabled', true)
      .single();

    const phoneNumberId = waInt?.credentials?.phone_number_id?.trim();
    const accessToken = waInt?.credentials?.access_token?.trim();

    if (!phoneNumberId || !accessToken) {
      return res.json({
        ok: true,
        mode: 'manual',
        buyer_lang: targetLang,
        original_reply: replyText.trim(),
        translated_text: finalSentText,
        sent_text: finalSentText
      });
    }

    await sendWhatsAppText({ phoneNumberId, accessToken, toPhone: buyerPhone, text: finalSentText });

    await supabase.from('message_logs').insert({
      client_id: clientId,
      lead_id: leadId || null,
      direction: 'outbound',
      buyer_lang: targetLang,
      original_text: replyText.trim(),
      translated_text: finalSentText
    });

    if (leadId) await supabase.from('leads').update({ reply_status: 'sent' }).eq('id', leadId);
    return res.json({
      ok: true,
      mode: 'cloud_api',
      buyer_lang: targetLang,
      original_reply: replyText.trim(),
      translated_text: finalSentText,
      sent_text: finalSentText
    });
  } catch (err) {
    console.error('WhatsApp reply error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/billing/create-subscription', async (req, res) => {
  try {
    const planTier = (req.body?.planTier || req.body?.plan_tier || 'basic').toLowerCase();
    const clientId = req.body?.clientId || req.body?.client_id;
    let client = null;
    if (clientId) {
      const { data } = await supabase.from('clients').select('*').eq('id', clientId).single();
      client = data;
    } else {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!token) return res.status(401).json({ error: 'Unauthorized' });
      const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !user) return res.status(401).json({ error: 'Invalid session' });
      const { data } = await supabase.from('clients').select('*').eq('owner_id', user.id).single();
      client = data;
    }
    if (!client) return res.status(404).json({ error: 'Client record not found' });
    const planId = planTier === 'pro' ? (process.env.RAZORPAY_PLAN_PRO || '').trim() : (process.env.RAZORPAY_PLAN_BASIC || '').trim();
    if (!planId) return res.status(400).json({ error: `Razorpay plan ID missing for ${planTier}` });
    const { rzp, key_id } = getRazorpayClient();
    const subscription = await rzp.subscriptions.create({ plan_id: planId, total_count: 12, customer_notify: 1, notes: { client_id: client.id, plan_tier: planTier } });
    res.json({ subscription_id: subscription.id, key_id });
  } catch (err) {
    res.status(400).json({ error: err?.error?.description || err?.message || 'Subscription creation failed' });
  }
});

app.post('/api/webhooks/razorpay', async (req, res) => {
  try {
    const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    const signature = req.headers['x-razorpay-signature'];
    if (secret && signature && req.rawBody) {
      const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
      if (expected !== signature) return res.status(400).json({ error: 'Invalid webhook signature' });
    }
    const event = req.body?.event;
    const subEntity = req.body?.payload?.subscription?.entity;
    const clientId = subEntity?.notes?.client_id;
    const planTier = subEntity?.notes?.plan_tier;
    if (clientId) {
      if (event === 'subscription.activated' || event === 'subscription.charged') {
        const tier = planTier === 'pro' ? 'pro' : 'basic';
        await supabase.from('clients').update({ plan_tier: tier, max_seats: tier === 'pro' ? 5 : 1, is_active: true, razorpay_subscription_id: subEntity.id }).eq('id', clientId);
      } else if (event === 'subscription.halted' || event === 'subscription.cancelled') {
        await supabase.from('clients').update({ plan_tier: 'trial', max_seats: 1 }).eq('id', clientId);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function verifyAdminRequest(req, res) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) { res.status(401).json({ error: 'Token missing' }); return null; }
  const { data: { user }, error } = await supabase.auth.getUser(token);
  const adminEmail = (process.env.ADMIN_EMAIL || 'akdbusinesssaas@gmail.com').trim().toLowerCase();
  if (error || !user || (user.email || '').toLowerCase() !== adminEmail) { res.status(403).json({ error: 'Admin access denied' }); return null; }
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
  (usersResp?.data?.users || []).forEach((u) => { userMap[u.id] = u; });

  const now = new Date();
  const months12 = [];
  const monthIndex = {};
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const entry = { key, label: d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }), total_enquiries: 0, replied_count: 0, failed_count: 0 };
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
    const clientInts = (integrations || []).filter((i) => i.client_id === c.id);
    const waRow = clientInts.find((i) => i.provider === 'whatsapp');
    const clientLeads = (leads || []).filter((l) => l.client_id === c.id);
    if (c.is_active) {
      if (c.plan_tier === 'basic') { mrr += 999; activePaid++; }
      else if (c.plan_tier === 'pro') { mrr += 1999; activePaid++; }
    }
    return {
      ...c,
      email: owner.email || '',
      owner_name: meta.full_name || '',
      phone: meta.phone || '',
      website: meta.website || '',
      providers: clientInts.filter((i) => i.is_enabled).map((i) => i.provider),
      total_leads: clientLeads.length,
      sent_replies: clientLeads.filter((l) => l.reply_status === 'sent').length,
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
    stats: { mrr, totalClients: enrichedClients.length, activePaid, totalLeads: (leads || []).length, totalRepliesSent },
    monthly_stats_12m: months12,
    clients: enrichedClients
  };
}

app.get('/api/admin/overview', async (req, res) => {
  if (!(await verifyAdminRequest(req, res))) return;
  try { res.json(await buildAdminOverviewData()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/admin/clients/:id', async (req, res) => {
  if (!(await verifyAdminRequest(req, res))) return;
  try {
    const clientId = req.params.id;
    const { company_name, ai_business_context, plan_tier, is_active, owner_name, phone, website, preferred_language, whatsapp } = req.body;
    const { data: existingClient, error: fetchErr } = await supabase.from('clients').select('*').eq('id', clientId).single();
    if (fetchErr || !existingClient) return res.status(404).json({ error: 'Client not found' });

    const clientUpdate = {};
    if (company_name !== undefined) clientUpdate.company_name = company_name;
    if (ai_business_context !== undefined) clientUpdate.ai_business_context = ai_business_context;
    if (preferred_language !== undefined) clientUpdate.preferred_language = preferred_language;
    if (plan_tier !== undefined) { clientUpdate.plan_tier = plan_tier; clientUpdate.max_seats = plan_tier === 'pro' ? 5 : 1; }
    if (is_active !== undefined) clientUpdate.is_active = is_active;
    if (Object.keys(clientUpdate).length > 0) await supabase.from('clients').update(clientUpdate).eq('id', clientId);

    if (existingClient.owner_id && (owner_name !== undefined || phone !== undefined || website !== undefined || company_name !== undefined)) {
      const { data: userData } = await supabase.auth.admin.getUserById(existingClient.owner_id);
      const oldMeta = userData?.user?.user_metadata || {};
      await supabase.auth.admin.updateUserById(existingClient.owner_id, {
        user_metadata: { ...oldMeta, ...(company_name !== undefined ? { company_name } : {}), ...(owner_name !== undefined ? { full_name: owner_name } : {}), ...(phone !== undefined ? { phone } : {}), ...(website !== undefined ? { website } : {}) }
      });
    }

    if (whatsapp) {
      await supabase.from('integrations').upsert({
        client_id: clientId,
        provider: 'whatsapp',
        is_enabled: Boolean(whatsapp.is_enabled),
        credentials: {
          phone_number_id: (whatsapp.phone_number_id || '').trim(),
          access_token: (whatsapp.access_token || '').trim(),
          template_name: (whatsapp.template_name || 'enquiry_welcome_utility').trim()
        }
      }, { onConflict: 'client_id,provider' });
    }

    const overview = await buildAdminOverviewData();
    await sendToGoogleDrive({ action: 'sync_companies', companies: overview.clients });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/sync-drive', async (req, res) => {
  if (!(await verifyAdminRequest(req, res))) return;
  try {
    const overview = await buildAdminOverviewData();
    const result = await sendToGoogleDrive({ action: 'sync_companies', companies: overview.clients }, req.body?.webhook_url);
    if (!result.ok) return res.status(400).json({ error: result.error || 'Google Drive Webhook URL not configured' });
    res.json({ ok: true, synced: overview.clients.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

cron.schedule('*/2 * * * *', async () => {
  try {
    const { data: tiInts } = await supabase.from('integrations').select('*').eq('provider', 'tradeindia').eq('is_enabled', true);
    for (const ti of tiInts || []) {
      const creds = ti.credentials || {};
      if (!creds.api_url || !creds.user_id || !creds.profile_id || !creds.api_key) continue;
      const { data: client } = await supabase.from('clients').select('*').eq('id', ti.client_id).single();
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
        const { data: existing } = await supabase.from('leads').select('id').eq('client_id', client.id).eq('buyer_phone', buyerPhone).eq('product_name', productName).limit(1);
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
  console.log(`BS Sangnex AI CRM Backend running on port ${PORT}`);
});
