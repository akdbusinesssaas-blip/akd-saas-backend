import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import cron from 'node-cron';
import Razorpay from 'razorpay';
import PDFDocument from 'pdfkit';
import { createClient } from '@supabase/supabase-js';
import voiceCallingRoutes from './voice-calling-routes.js';
import createCoreCrmRoutes, { logWebhookEvent } from './routes/core-crm-routes.js';
import connectorSyncRoute from './Connector Sync Route.js';

const app = express();
app.use(cors());
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(voiceCallingRoutes);
app.use('/api/webhooks', connectorSyncRoute);

const supabase = createClient(
process.env.SUPABASE_URL,
process.env.SUPABASE_SERVICE_ROLE_KEY
);
app.use('/api/crm', createCoreCrmRoutes(supabase));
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
if (!apiKey) {
console.error('Gemini error: GEMINI_API_KEY is missing on Render');
return '';
}
const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
for (const model of models) {
try {
const res = await fetch(
`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
{
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
contents: [{ parts: [{ text: prompt }] }],
generationConfig: { temperature }
})
}
);
if (!res.ok) {
const errBody = await res.text().catch(() => '');
console.error(`Gemini ${model} HTTP ${res.status}:`, errBody.slice(0, 200));
continue;
}
const data = await res.json();
const out = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
if (out) return out;
} catch (err) {
console.error(`Gemini ${model} fetch error:`, err.message);
}
}
return '';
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
const brandingEnabled = sup.use_branding !== false;
const wantLogo = brandingEnabled && sup.show_logo !== false && Boolean(sup.logo_url);
const wantLetterhead = brandingEnabled && sup.show_letterhead !== false && letterheadMode !== 'default' && Boolean(sup.letterhead_url);
const wantSignature = brandingEnabled && sup.show_signature !== false && Boolean(sup.signature_url);
const [logoBuf, letterheadBuf, signatureBuf] = await Promise.all([
wantLogo ? fetchImageBuffer(sup.logo_url) : Promise.resolve(null),
wantLetterhead ? fetchImageBuffer(sup.letterhead_url) : Promise.resolve(null),
wantSignature ? fetchImageBuffer(sup.signature_url) : Promise.resolve(null)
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
let bannerDrawH = 104;
try {
const imgObj = doc.openImage(letterheadBuf);
const aspect = imgObj.width && imgObj.height ? imgObj.height / imgObj.width : 0.18;
bannerDrawH = Math.min(138, Math.max(56, Math.round(W * aspect)));
doc.image(imgObj, 0, 0, { width: W, height: bannerDrawH });
} catch (_e) {
try { doc.image(letterheadBuf, 0, 0, { width: W }); } catch (_e2) { /* skip */ }
}
doc.rect(0, bannerDrawH, W, 3).fill(BLUE);
const barY = bannerDrawH + 10;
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
const specsText = specs.map((s) => `• ${String(s).replace(/^spec\s*\d+\s*[:\-]\s*/i, '').trim()}`).join('\n');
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
doc.font('Helvetica-Bold').fontSize(7.4).fillColor(BLUE).text(linkTxt, sx + pw, fY, { lineBreak: false });
doc.link(sx + pw, fY - 1, lw, 11, 'https://bssangnex.info');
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
message: aiReply,
timestamp: new Date().toLocaleString('en-IN')
});
return { leadId: leadRow.id, replyStatus, aiReply, buyerLang: detected_lang, translatedMessage: translated };
}
app.get('/', (_req, res) => {
res.json({ ok: true, service: 'BS Sangnex AI CRM Backend' });
});
app.post('/api/ai/generate-specs', async (req, res) => {
try {
const { productName, unit, hint, existingSpecs } = req.body || {};
const cleanName = String(productName || '').trim();
if (!cleanName) return res.status(400).json({ error: 'Please enter a Product Name first.' });
const prompt = `Generate concise, professional B2B product specifications for an Indian supplier quotation.
Product Name: ${cleanName}
Unit: ${String(unit || 'pcs').trim()}
Extra Hint/Notes: ${String(hint || existingSpecs || 'None').trim()}

Rules:
- Return 8 to 12 practical specification lines suitable for a GST quotation PDF.
- Format each item as "Label: Value" (short, crisp, industry-standard, English only).
- Do NOT invent specific brand names, phone numbers, or fake certifications. Use realistic standard ranges or placeholders like "(As per order)" where buyer-specific.
- Suggest the typical Indian GST rate number (0, 5, 12, 18, or 28).
- Return ONLY valid JSON in this exact shape:
{"specifications":["Material: ...","Size/Dimensions: ..."],"suggested_gst_rate":18}`;
const raw = await callGeminiText(prompt, 0.25);
if (!raw) return res.status(502).json({ error: 'AI service did not respond. Please try again.' });
const match = raw.match(/\{[\s\S]*\}/);
let parsed = null;
if (match) {
try { parsed = JSON.parse(match[0]); } catch (_e) { parsed = null; }
}
const specs = Array.isArray(parsed?.specifications)
? parsed.specifications.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 50)
: raw.split('\n').map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim()).filter((l) => l && l.includes(':')).slice(0, 20);
const rawGst = Number(parsed?.suggested_gst_rate);
const suggestedGst = [0, 5, 12, 18, 28].includes(rawGst) ? rawGst : 18;
if (specs.length === 0) return res.status(502).json({ error: 'Could not generate specifications. Try adding a clearer product name.' });
return res.json({ ok: true, specifications: specs, suggested_gst_rate: suggestedGst });
} catch (err) {
console.error('AI generate-specs error:', err.message);
return res.status(500).json({ error: err.message });
}
});
app.post('/api/quotation/generate', async (req, res) => {
try {
const { clientId, supplier, buyerCompany, buyerName, buyerGst, buyerPhone, buyerEmail, supplierEmail, items, mode, sendEmail } = req.body || {};
if (!clientId || !Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Select at least 1 product' });
const { data: client } = await supabase.from('clients').select('*').eq('id', clientId).single();
if (!client) return res.status(404).json({ error: 'Client not found' });
const pdfBuffer = await generateMultiProductPdfBuffer({ client, supplier, buyerCompany, buyerName, buyerGst, buyerPhone, buyerEmail, items });
if (mode === 'pdf_link') {
const safeName = `${(client.company_name || 'BS_Sangnex').replace(/[^a-zA-Z0-9_-]/g, '_')}_QT_${Date.now().toString().slice(-6)}.pdf`;
const storagePath = `quotations/${client.id}/${safeName}`;
let pdfUrl = '';
try {
const { error: upErr } = await supabase.storage.from('brand-assets').upload(storagePath, pdfBuffer, { contentType: 'application/pdf', upsert: true });
if (!upErr) {
const { data: pubData } = supabase.storage.from('brand-assets').getPublicUrl(storagePath);
pdfUrl = pubData?.publicUrl || '';
}
} catch (_e) { /* graceful fallback */ }
return res.json({ ok: true, pdfUrl, filename: safeName });
}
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
const incomingToken = String(req.params.webhookToken || '').trim();
try {
const { data: imInt } = await supabase.from('integrations').select('client_id, is_enabled').eq('webhook_token', incomingToken).single();
if (!imInt || !imInt.is_enabled) {
await logWebhookEvent(supabase, {
client_id: imInt?.client_id || null,
provider: 'indiamart',
status: 'failed',
error_message: !imInt ? 'Invalid IndiaMART webhook token' : 'IndiaMART integration is disabled',
http_status: 404,
token: incomingToken,
payload: req.body
});
return res.status(404).json({ error: 'Integration not found or disabled' });
}
const { data: client } = await supabase.from('clients').select('*').eq('id', imInt.client_id).single();
if (!client) {
await logWebhookEvent(supabase, {
client_id: imInt.client_id,
provider: 'indiamart',
status: 'failed',
error_message: 'Client record not found for this IndiaMART token',
http_status: 404,
token: incomingToken,
payload: req.body
});
return res.status(404).json({ error: 'Client not found' });
}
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
await logWebhookEvent(supabase, {
client_id: client.id,
provider: 'indiamart',
status: 'success',
error_message: `Lead synced (reply: ${result.replyStatus})`,
http_status: 200,
token: incomingToken,
payload: req.body
});
res.json({ ok: true, ...result });
} catch (err) {
await logWebhookEvent(supabase, {
client_id: null,
provider: 'indiamart',
status: 'failed',
error_message: err.message,
http_status: 500,
token: incomingToken,
payload: req.body
});
res.status(500).json({ error: err.message });
}
});
app.post('/api/webhooks/bssangnex/:webhookToken', async (req, res) => {
const incomingToken = String(req.params.webhookToken || '').trim();
try {
const { data: intRow } = await supabase.from('integrations').select('client_id, is_enabled').eq('webhook_token', incomingToken).single();
if (!intRow) {
await logWebhookEvent(supabase, {
client_id: null,
provider: 'bs_sangnex',
status: 'failed',
error_message: 'Invalid BS SANGNEX webhook token',
http_status: 404,
token: incomingToken,
payload: req.body
});
return res.status(404).json({ ok: false, error: 'Invalid BS SANGNEX webhook token' });
}
const { data: client } = await supabase.from('clients').select('*').eq('id', intRow.client_id).single();
if (!client) {
await logWebhookEvent(supabase, {
client_id: intRow.client_id,
provider: 'bs_sangnex',
status: 'failed',
error_message: 'Client record not found for this BS SANGNEX token',
http_status: 404,
token: incomingToken,
payload: req.body
});
return res.status(404).json({ ok: false, error: 'Client not found' });
}
const body = req.body || {};
if (body.event === 'connection_test') {
await logWebhookEvent(supabase, {
client_id: client.id,
provider: 'bs_sangnex',
status: 'success',
error_message: 'Connection test OK',
http_status: 200,
token: incomingToken,
payload: body
});
return res.json({ ok: true, message: 'BS SANGNEX connected to BS Sangnex AI CRM!', company_name: client.company_name });
}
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
await logWebhookEvent(supabase, {
client_id: client.id,
provider: 'bs_sangnex',
status: 'success',
error_message: `Synced ${results.length} lead(s)`,
http_status: 200,
token: incomingToken,
payload: body
});
res.json({ ok: true, synced_count: results.length, results });
} catch (err) {
await logWebhookEvent(supabase, {
client_id: null,
provider: 'bs_sangnex',
status: 'failed',
error_message: err.message,
http_status: 500,
token: incomingToken,
payload: req.body
});
res.status(500).json({ ok: false, error: err.message });
}
});
app.post('/api/webhook/bssangnex', async (req, res) => {
const token = String(req.headers['x-api-key'] || '').trim();
try {
if (!token || token.length < 8) {
await logWebhookEvent(supabase, {
client_id: null,
provider: 'bs_sangnex',
status: 'failed',
error_message: 'Missing or invalid x-api-key header',
http_status: 401,
token,
payload: req.body
});
return res.status(401).json({ ok: false, error: 'Missing or invalid x-api-key header' });
}
const { data: intRow } = await supabase.from('integrations').select('client_id, is_enabled').eq('webhook_token', token).single();
if (!intRow) {
await logWebhookEvent(supabase, {
client_id: null,
provider: 'bs_sangnex',
status: 'failed',
error_message: 'Invalid BS SANGNEX API Key',
http_status: 403,
token,
payload: req.body
});
return res.status(403).json({ ok: false, error: 'Invalid BS SANGNEX API Key' });
}
const { data: client } = await supabase.from('clients').select('*').eq('id', intRow.client_id).single();
if (!client) {
await logWebhookEvent(supabase, {
client_id: intRow.client_id,
provider: 'bs_sangnex',
status: 'failed',
error_message: 'Client record not found for this BS SANGNEX API Key',
http_status: 404,
token,
payload: req.body
});
return res.status(404).json({ ok: false, error: 'Client not found' });
}
const body = req.body || {};
if (body.event === 'connection_test') {
await logWebhookEvent(supabase, {
client_id: client.id,
provider: 'bs_sangnex',
status: 'success',
error_message: 'Connection test OK',
http_status: 200,
token,
payload: body
});
return res.json({ ok: true, message: 'BS SANGNEX connected to BS Sangnex AI CRM!', company_name: client.company_name });
}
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
await logWebhookEvent(supabase, {
client_id: client.id,
provider: 'bs_sangnex',
status: 'success',
error_message: `Synced ${results.length} lead(s)`,
http_status: 200,
token,
payload: body
});
res.json({ ok: true, synced_count: results.length, results });
} catch (err) {
await logWebhookEvent(supabase, {
client_id: null,
provider: 'bs_sangnex',
status: 'failed',
error_message: err.message,
http_status: 500,
token,
payload: req.body
});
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
// Save/Update Lead with bilingual data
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
// Auto PDF Quotation + Bilingual Caption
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
message: finalCaption,
timestamp: new Date().toLocaleString('en-IN')
});
} catch (err) {
console.error('WhatsApp webhook error:', err.message);
}
});
// Seller Reply (in Seller Language) -> Auto-Translate to Buyer Language -> Send via Meta WhatsApp Cloud API
app.post('/api/whatsapp/reply', async (req, res) => {
try {
const { clientId, leadId, buyerPhone, replyText, buyerLang, sellerLang } = req.body || {};
if (!clientId || !buyerPhone || !replyText) return res.status(400).json({ error: 'clientId, buyerPhone and replyText are required' });
const targetLang = buyerLang || 'en';
const rawReply = replyText.trim();
const translatedCore = await translateSupplierReply(rawReply, sellerLang || 'hi', targetLang);
const finalMessage = appendBrandFooter(translatedCore);
const { data: waInt } = await supabase.from('integrations').select('*').eq('client_id', clientId).eq('provider', 'whatsapp').eq('is_enabled', true).single();
const phoneNumberId = waInt?.credentials?.phone_number_id?.trim();
const accessToken = waInt?.credentials?.access_token?.trim();
const hasMeta = Boolean(phoneNumberId && accessToken);
if (hasMeta) {
await sendWhatsAppText({ phoneNumberId, accessToken, toPhone: buyerPhone, text: translatedCore });
}
await supabase.from('message_logs').insert({
client_id: clientId,
lead_id: leadId || null,
direction: 'outbound',
buyer_lang: targetLang,
original_text: rawReply,
translated_text: finalMessage
});
if (leadId && hasMeta) await supabase.from('leads').update({ reply_status: 'sent' }).eq('id', leadId);
return res.json({
ok: true,
mode: hasMeta ? 'cloud_api' : 'manual',
buyer_lang: targetLang,
original_reply: rawReply,
translated_text: finalMessage,
sent_text: finalMessage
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
try {
const { data: paidClient } = await supabase.from('clients').select('company_name, supplier_details').eq('id', clientId).single();
const payEntity = req.body?.payload?.payment?.entity || {};
const amountInr = payEntity.amount ? `Rs. ${(Number(payEntity.amount) / 100).toFixed(2)}` : (tier === 'pro' ? 'Pro Plan' : 'Basic Plan');
const payId = payEntity.id || subEntity.id || '-';
const sellerEmail = (payEntity.email || paidClient?.supplier_details?.email || '').trim();
const adminEmail = (process.env.ADMIN_EMAIL || '').trim();
const companyLabel = paidClient?.company_name || 'BS Sangnex Seller';
const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
if (adminEmail) {
await sendToGoogleDrive({
action: 'send_quotation_email',
recipients: [adminEmail],
senderName: 'BS Sangnex AI CRM',
subject: `Payment Received: ${companyLabel} (${tier.toUpperCase()}) - ${amountInr}`,
body: `New subscription payment received!\n\nCompany: ${companyLabel}\nPlan: ${tier.toUpperCase()}\nAmount: ${amountInr}\nPayment/Sub ID: ${payId}\nSeller Email: ${sellerEmail || '-'}\nEvent: ${event}\nTime: ${nowStr}`
});
}
if (sellerEmail) {
await sendToGoogleDrive({
action: 'send_quotation_email',
recipients: [sellerEmail],
senderName: 'BS Sangnex AI CRM',
subject: `Payment Confirmed: BS Sangnex AI CRM (${tier.toUpperCase()} Plan)`,
body: `Hello ${companyLabel},\n\nThank you! Your payment has been confirmed and your ${tier.toUpperCase()} Plan is now active.\n\nAmount Paid: ${amountInr}\nPayment/Sub ID: ${payId}\nDate: ${nowStr}\n\nDashboard: https://bssangnex.info/dashboard\n\nRegards,\nBS Sangnex AI CRM Team`
});
}
} catch (notifyErr) {
console.error('Payment email alert skipped:', notifyErr.message);
}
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
const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`BS Sangnex AI CRM Backend running on port ${PORT}`);
});

