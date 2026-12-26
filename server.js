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

const BRAND_FOOTER = '⚡ _Powered by BS Sangnex AI CRM_';
const BRAND_FOOTER_INLINE = '⚡ Powered by BS Sangnex AI CRM';

function appendBrandFooter(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return BRAND_FOOTER;
  if (clean.includes('BS Sangnex AI CRM')) return clean;
  return `${clean}\n\n${BRAND_FOOTER}`;
}

function appendTemplateBrandFooter(text = '') {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return BRAND_FOOTER_INLINE;
  if (clean.includes('BS Sangnex AI CRM')) return clean;
  return `${clean} — ${BRAND_FOOTER_INLINE}`;
}

async function fetchImageBuffer(url) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(cleanUrl, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);
    if (buf.length < 16 || buf.length > 3 * 1024 * 1024) return null;
    // Allow only PNG (89 50 4E 47) or JPEG (FF D8 FF) so PDFKit never throws
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    if (!isPng && !isJpg) return null;
    return buf;
  } catch (err) {
    console.error('PDF image fetch skipped:', err.message);
    return null;
  }
}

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
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: formattedPhone,
      type: 'text',
      text: { body: appendBrandFooter(text) }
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

async function generateMultiProductPdfBuffer({ client, supplier = {}, buyerCompany = '', buyerName = '', buyerGst = '', buyerPhone = '', buyerEmail = '', items = [] }) {
  const sup = { ...(client.supplier_details || {}), ...(supplier || {}) };
  const letterheadMode = ['header_banner', 'full_page'].includes(sup.letterhead_mode) ? sup.letterhead_mode : 'default';

  const [logoBuf, letterheadBuf, signatureBuf] = await Promise.all([
    sup.logo_url ? fetchImageBuffer(sup.logo_url) : Promise.resolve(null),
    letterheadMode !== 'default' && sup.letterhead_url ? fetchImageBuffer(sup.letterhead_url) : Promise.resolve(null),
    sup.signature_url ? fetchImageBuffer(sup.signature_url) : Promise.resolve(null)
  ]);

  const effectiveMode = letterheadMode === 'full_page' && letterheadBuf
    ? 'full_page'
    : letterheadMode === 'header_banner' && letterheadBuf
      ? 'header_banner'
      : 'default';

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const W = 595.28;
      const H = 841.89;
      const M = 36;
      const CW = W - M * 2; // 523.28pt
      const NAVY = '#0f172a';
      const BLUE = '#2563eb';
      const SLATE_700 = '#334155';
      const SLATE_600 = '#475569';
      const SLATE_500 = '#64748b';
      const SLATE_300 = '#cbd5e1';
      const SLATE_200 = '#e2e8f0';
      const SLATE_50 = '#f8fafc';
      const AMBER_BG = '#fffbeb';
      const AMBER_BORDER = '#fde68a';
      const AMBER_ACCENT = '#d97706';
      const AMBER_TEXT = '#92400e';

      const quoteNo = `QT-${Date.now().toString().slice(-6)}`;
      const dateStr = new Date().toLocaleDateString('en-IN');
      const companyTitle = client.company_name || 'BS Sangnex Partner';
      const bottomLimit = effectiveMode === 'full_page' ? H - 110 : H - 62;

      const drawFullPageBg = () => {
        if (effectiveMode === 'full_page' && letterheadBuf) {
          try {
            doc.image(letterheadBuf, 0, 0, { width: W, height: H });
          } catch (_e) { /* skip invalid image draw */ }
        }
      };

      const drawHeaderAndMeta = () => {
        if (effectiveMode === 'full_page') {
          drawFullPageBg();
          // Safe top area below seller's pre-printed A4 letterhead header
          const barY = 126;
          doc.rect(M, barY, CW, 26).fill('#f1f5f9');
          doc.rect(M, barY, 4, 26).fill(BLUE);
          doc.font('Helvetica-Bold').fontSize(9).fillColor(BLUE).text('OFFICIAL QUOTATION', M + 12, barY + 8, { width: 160, lineBreak: false });
          doc.font('Helvetica-Bold').fontSize(8.2).fillColor(NAVY).text(`Quote No: ${quoteNo}   |   Date: ${dateStr}   |   Valid: 7 Days`, M + 180, barY + 8.5, { width: CW - 190, align: 'right', lineBreak: false });
          return barY + 38;
        }

        if (effectiveMode === 'header_banner') {
          try {
            doc.image(letterheadBuf, 0, 0, { fit: [W, 108], align: 'center', valign: 'center' });
          } catch (_e) { /* skip */ }
          doc.rect(0, 108, W, 3).fill(BLUE);
          const barY = 118;
          doc.rect(M, barY, CW, 24).fill(SLATE_50);
          doc.rect(M, barY, CW, 24).strokeColor(SLATE_200).lineWidth(0.6).stroke();
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(BLUE).text('OFFICIAL QUOTATION', M + 10, barY + 7.5, { width: 150, lineBreak: false });
          doc.font('Helvetica-Bold').fontSize(8.2).fillColor(NAVY).text(`Quote No: ${quoteNo}   |   Date: ${dateStr}   |   Valid: 7 Days`, M + 170, barY + 7.5, { width: CW - 180, align: 'right', lineBreak: false });
          return barY + 36;
        }

        // Default Corporate Navy Banner (+ optional Company Logo)
        const bannerH = 104;
        doc.rect(0, 0, W, bannerH).fill(NAVY);
        doc.rect(0, bannerH, W, 4).fill(BLUE);

        let textX = M;
        if (logoBuf) {
          doc.roundedRect(M, 24, 54, 54, 6).fill('#ffffff');
          try {
            doc.image(logoBuf, M + 4, 28, { fit: [46, 46], align: 'center', valign: 'center' });
          } catch (_e) { /* skip */ }
          textX = M + 66;
        }

        doc.font('Helvetica-Bold').fontSize(20).fillColor('#ffffff').text(companyTitle, textX, 24, { width: 310 - (textX - M), ellipsis: true, lineBreak: false });
        if (sup.contact_person) {
          doc.font('Helvetica').fontSize(9.2).fillColor(SLATE_300).text(`Contact Person: ${sup.contact_person}`, textX, 50, { width: 310 - (textX - M), ellipsis: true, lineBreak: false });
        }
        const contactLine = [sup.phone ? `Phone: ${sup.phone}` : '', sup.email ? `Email: ${sup.email}` : ''].filter(Boolean).join('   |   ');
        if (contactLine) {
          doc.font('Helvetica').fontSize(8.2).fillColor('#94a3b8').text(contactLine, textX, 66, { width: 330 - (textX - M), ellipsis: true, lineBreak: false });
        }

        // Right-side OFFICIAL QUOTATION pill badge + meta
        const badgeW = 144;
        const badgeX = W - M - badgeW;
        doc.roundedRect(badgeX, 22, badgeW, 21, 4).fill(BLUE);
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff').text('OFFICIAL QUOTATION', badgeX, 28, { width: badgeW, align: 'center', lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(8.8).fillColor('#ffffff').text(`Quote No: ${quoteNo}`, badgeX - 20, 50, { width: badgeW + 20, align: 'right', lineBreak: false });
        doc.font('Helvetica').fontSize(8.2).fillColor(SLATE_300).text(`Date: ${dateStr}`, badgeX - 20, 63, { width: badgeW + 20, align: 'right', lineBreak: false });
        doc.font('Helvetica').fontSize(8.2).fillColor(SLATE_300).text('Valid: 7 Days', badgeX - 20, 76, { width: badgeW + 20, align: 'right', lineBreak: false });

        return bannerH + 22;
      };

      const cols = [
        { label: '#', w: 26, align: 'center' },
        { label: 'PRODUCT & SPECIFICATIONS', w: 195.28, align: 'left' },
        { label: 'QTY', w: 50, align: 'right' },
        { label: 'RATE', w: 72, align: 'right' },
        { label: 'GST %', w: 44, align: 'right' },
        { label: 'TAX', w: 62, align: 'right' },
        { label: 'TOTAL', w: 74, align: 'right' }
      ];

      const drawTableHeader = (yPos) => {
        const hdrH = 24;
        doc.rect(M, yPos, CW, hdrH).fill(NAVY);
        doc.font('Helvetica-Bold').fontSize(7.6).fillColor('#ffffff');
        let cx = M;
        cols.forEach((col) => {
          const pad = col.align === 'center' ? 0 : 7;
          doc.text(col.label, cx + pad, yPos + 8, { width: col.w - pad * 2, align: col.align, lineBreak: false });
          cx += col.w;
        });
        return yPos + hdrH;
      };

      let y = drawHeaderAndMeta();

      // 2-Column Rounded FROM / TO Cards
      const cardGap = 14;
      const cardW = (CW - cardGap) / 2;
      const cardH = 82;

      // FROM Card
      doc.roundedRect(M, y, cardW, cardH, 6).fillAndStroke(SLATE_50, SLATE_200);
      doc.rect(M + 12, y, 36, 2.2).fill(BLUE);
      doc.font('Helvetica-Bold').fontSize(7.3).fillColor(BLUE).text('QUOTATION FROM (SELLER)', M + 12, y + 12, { width: cardW - 24, lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(10.8).fillColor(NAVY).text(companyTitle, M + 12, y + 25, { width: cardW - 24, ellipsis: true, lineBreak: false });
      doc.font('Helvetica').fontSize(8).fillColor(SLATE_600);
      let fromLineY = y + 40;
      if (sup.contact_person) { doc.text(`Contact: ${sup.contact_person}`, M + 12, fromLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); fromLineY += 11; }
      if (sup.gst) { doc.text(`GSTIN: ${sup.gst}`, M + 12, fromLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); fromLineY += 11; }
      const supPhoneMail = [sup.phone ? `Ph: ${sup.phone}` : '', sup.email || ''].filter(Boolean).join(' | ');
      if (supPhoneMail) { doc.text(supPhoneMail, M + 12, fromLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); fromLineY += 11; }
      if (sup.address && fromLineY < y + cardH - 8) { doc.text(sup.address, M + 12, fromLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); }

      // TO Card
      const toX = M + cardW + cardGap;
      doc.roundedRect(toX, y, cardW, cardH, 6).fillAndStroke(SLATE_50, SLATE_200);
      doc.rect(toX + 12, y, 36, 2.2).fill(BLUE);
      doc.font('Helvetica-Bold').fontSize(7.3).fillColor(BLUE).text('QUOTATION TO (BUYER)', toX + 12, y + 12, { width: cardW - 24, lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(10.8).fillColor(NAVY).text(buyerCompany || buyerName || 'Valued Buyer', toX + 12, y + 25, { width: cardW - 24, ellipsis: true, lineBreak: false });
      doc.font('Helvetica').fontSize(8).fillColor(SLATE_600);
      let toLineY = y + 40;
      if (buyerCompany && buyerName) { doc.text(`Contact: ${buyerName}`, toX + 12, toLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); toLineY += 11; }
      if (buyerGst) { doc.text(`GSTIN: ${buyerGst}`, toX + 12, toLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); toLineY += 11; }
      if (buyerPhone) { doc.text(`Phone: ${buyerPhone}`, toX + 12, toLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); toLineY += 11; }
      if (buyerEmail) { doc.text(`Email: ${buyerEmail}`, toX + 12, toLineY, { width: cardW - 24, ellipsis: true, lineBreak: false }); }

      y += cardH + 20;
      y = drawTableHeader(y);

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

        const specs = Array.isArray(item.specifications)
          ? item.specifications.slice(0, 50).filter(Boolean)
          : item.specification
            ? [item.specification]
            : [];
        const specsText = specs.map((s, sIdx) => `• Spec ${sIdx + 1}: ${s}`).join('\n');
        doc.font('Helvetica').fontSize(7.4);
        const specsH = specs.length > 0 ? doc.heightOfString(specsText, { width: cols[1].w - 18 }) + 6 : 0;
        const rowH = Math.max(30, 22 + specsH);

        if (y + rowH > bottomLimit) {
          doc.addPage();
          drawFullPageBg();
          y = effectiveMode === 'full_page' ? 128 : 44;
          y = drawTableHeader(y);
        }

        const bg = idx % 2 === 0 ? '#ffffff' : SLATE_50;
        doc.rect(M, y, CW, rowH).fillAndStroke(bg, SLATE_200);

        let cx = M;
        doc.font('Helvetica-Bold').fontSize(8.2).fillColor(SLATE_500).text(String(idx + 1), cx, y + 9, { width: cols[0].w, align: 'center', lineBreak: false });
        cx += cols[0].w;

        doc.font('Helvetica-Bold').fontSize(9.2).fillColor(NAVY).text(item.product_name || 'Product', cx + 7, y + 8, { width: cols[1].w - 14, lineBreak: false });
        if (specs.length > 0) {
          doc.font('Helvetica').fontSize(7.4).fillColor(SLATE_500).text(specsText, cx + 11, y + 21, { width: cols[1].w - 18 });
        }
        cx += cols[1].w;

        doc.font('Helvetica').fontSize(8.2).fillColor(SLATE_700).text(`${qty} ${unit}`, cx + 4, y + 9, { width: cols[2].w - 11, align: 'right', lineBreak: false });
        cx += cols[2].w;

        doc.text(`Rs. ${rate.toFixed(2)}/${unit}`, cx + 4, y + 9, { width: cols[3].w - 11, align: 'right', lineBreak: false });
        cx += cols[3].w;

        doc.text(`${gstRate}%`, cx + 4, y + 9, { width: cols[4].w - 11, align: 'right', lineBreak: false });
        cx += cols[4].w;

        doc.text(`Rs. ${lineGst.toFixed(2)}`, cx + 4, y + 9, { width: cols[5].w - 11, align: 'right', lineBreak: false });
        cx += cols[5].w;

        doc.font('Helvetica-Bold').fontSize(8.7).fillColor(NAVY).text(`Rs. ${lineTotal.toFixed(2)}`, cx + 4, y + 9, { width: cols[6].w - 11, align: 'right', lineBreak: false });

        y += rowH;
      });

      doc.moveTo(M, y).lineTo(M + CW, y).strokeColor(NAVY).lineWidth(1.2).stroke();
      y += 22;

      const grandTotal = totalBase + totalGst;
      const summaryBlockH = 180;
      if (y + summaryBlockH > bottomLimit) {
        doc.addPage();
        drawFullPageBg();
        y = effectiveMode === 'full_page' ? 128 : 44;
      }

      // Left: Amber Terms & Conditions Box
      const termsW = 282;
      const termsH = 74;
      doc.roundedRect(M, y, termsW, termsH, 5).fillAndStroke(AMBER_BG, AMBER_BORDER);
      doc.rect(M, y, 3.5, termsH).fill(AMBER_ACCENT);
      doc.font('Helvetica-Bold').fontSize(8.2).fillColor(AMBER_TEXT).text('TERMS & CONDITIONS', M + 12, y + 12, { lineBreak: false });
      doc.font('Helvetica').fontSize(7.9).fillColor(SLATE_700).text('•  Loading / Forwarding / Transportation charges extra as actual.', M + 12, y + 29, { width: termsW - 22 });
      doc.text('•  Prices are subject to order confirmation.', M + 12, y + 52, { width: termsW - 22 });

      // Right: Summary Box + Blue GRAND TOTAL Bar
      const sumW = 222;
      const sumX = W - M - sumW;
      const sumH = 48;
      doc.roundedRect(sumX, y, sumW, sumH, 5).fillAndStroke(SLATE_50, SLATE_200);
      doc.font('Helvetica').fontSize(8.5).fillColor(SLATE_600).text('Total Base Amount', sumX + 12, y + 9, { lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(8.8).fillColor(NAVY).text(`Rs. ${totalBase.toFixed(2)}`, sumX + 100, y + 9, { width: sumW - 112, align: 'right', lineBreak: false });
      doc.moveTo(sumX + 12, y + 25).lineTo(sumX + sumW - 12, y + 25).strokeColor(SLATE_200).lineWidth(0.5).stroke();
      doc.font('Helvetica').fontSize(8.5).fillColor(SLATE_600).text('Total GST Amount', sumX + 12, y + 31, { lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(8.8).fillColor(NAVY).text(`Rs. ${totalGst.toFixed(2)}`, sumX + 100, y + 31, { width: sumW - 112, align: 'right', lineBreak: false });

      const gtY = y + sumH + 6;
      doc.roundedRect(sumX, gtY, sumW, 30, 5).fill(BLUE);
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff').text('GRAND TOTAL (INCL. GST)', sumX + 12, gtY + 10.5, { lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(11.5).fillColor('#ffffff').text(`Rs. ${grandTotal.toFixed(2)}`, sumX + 110, gtY + 9, { width: sumW - 122, align: 'right', lineBreak: false });

      // Authorised Signatory (+ optional uploaded signature/stamp image)
      const sigY = gtY + 46;
      doc.font('Helvetica').fontSize(8.2).fillColor(SLATE_600).text(`For ${companyTitle}`, W - M - 180, sigY, { width: 180, align: 'right', lineBreak: false });
      if (signatureBuf) {
        try {
          doc.image(signatureBuf, W - M - 128, sigY + 12, { fit: [120, 36], align: 'right', valign: 'bottom' });
        } catch (_e) { /* skip */ }
      }
      doc.moveTo(W - M - 150, sigY + 52).lineTo(W - M, sigY + 52).strokeColor(SLATE_300).lineWidth(0.8).stroke();
      doc.font('Helvetica-Bold').fontSize(8.2).fillColor(NAVY).text('Authorised Signatory', W - M - 160, sigY + 56, { width: 160, align: 'right', lineBreak: false });

      doc.font('Helvetica-Oblique').fontSize(7.6).fillColor(SLATE_500).text('Thank you for your business!', M, sigY + 42, { lineBreak: false });
      doc.text('This is a computer-generated quotation.', M, sigY + 53, { lineBreak: false });

      // Stamp subtle clickable footer on all pages
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const fY = effectiveMode === 'full_page' ? H - 22 : H - 40;
        if (effectiveMode !== 'full_page') {
          doc.moveTo(M, fY - 8).lineTo(W - M, fY - 8).strokeColor(SLATE_200).lineWidth(0.6).stroke();
        }
        const prefix = 'Generated via BS Sangnex AI CRM  ·  ';
        const linkTxt = 'https://bssangnex.info';
        doc.font('Helvetica').fontSize(7.4);
        const pw = doc.widthOfString(prefix);
        doc.font('Helvetica-Bold').fontSize(7.4);
        const lw = doc.widthOfString(linkTxt);
        const sx = (W - (pw + lw)) / 2;
        doc.font('Helvetica').fontSize(7.4).fillColor(SLATE_500).text(prefix, sx, fY, { lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(7.4).fillColor(BLUE).text(linkTxt, sx + pw, fY, { link: 'https://bssangnex.info', underline: false, lineBreak: false });
      }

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
    body: `Namaste ${buyerName || 'Sir/Madam'},\n\nPlease find attached the official quotation from ${client.company_name}.\nGrand Total (Incl. GST): Rs. ${Number(grandTotal || 0).toFixed(2)}\n\nNote: Loading / Forwarding / Transportation charges extra as actual.\n\nRegards,\n${client.company_name}`,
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
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: formattedPhone,
      type: 'document',
      document: { id: mediaId, filename: filename || 'Quotation.pdf', caption: appendBrandFooter(caption || 'Please find attached our official quotation.') }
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
            { type: 'text', text: appendTemplateBrandFooter((aiReply || 'Thank you for your enquiry.').slice(0, 440)).slice(0, 500) }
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
