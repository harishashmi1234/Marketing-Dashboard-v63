// api/drips.js
// Vercel Serverless Function — WhatsApp & Email DRIP-CAMPAIGN reporting.
// Reads one published Google Sheet CSV per channel (one row per drip STEP), groups rows into
// campaigns, and computes per-step rates. Falls back to sample data so the section renders even
// before a sheet is connected.
//
//   GET /api/drips  -> { whatsapp:{ configured, sample, campaigns:[...] }, email:{ … } }
//
// Sheet format — first row = headers, then ONE ROW PER STEP. Recognized headers (case-insensitive):
//   WhatsApp: Campaign · Audience · Step · Step Name · Sent · Delivered · Read · Responses
//   Email:    Campaign · Audience · Trigger · Step · Step Name · Sent · Opens · Clicks · Responses · Conversions
//   (Counts are enough — the dashboard computes every rate. Rows with the same Campaign are one drip.)
//
// Env: WHATSAPP_DRIPS_CSV_URL, EMAIL_DRIPS_CSV_URL  (File → Share → Publish to web → CSV)

/* ---------- CSV + helpers ---------- */
function parseCSV(text) {
  const rows = []; let row = [], field = '', i = 0, inQuotes = false;
  const s = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  while (i < s.length) {
    const c = s[i];
    if (inQuotes) { if (c === '"') { if (s[i + 1] === '"') { field += '"'; i += 2; continue; } inQuotes = false; i++; continue; } field += c; i++; continue; }
    if (c === '"') { inQuotes = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += c; i++;
  }
  row.push(field); rows.push(row);
  if (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return rows;
}
function lc(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function num(x) { const n = Number(String(x == null ? '' : x).replace(/[,%\s]/g, '')); return isFinite(n) ? n : 0; }
function findCol(H, aliases) {
  for (const a of aliases) { const i = H.indexOf(a); if (i >= 0) return i; }
  for (let i = 0; i < H.length; i++) { if (aliases.some((a) => H[i].includes(a))) return i; }
  return -1;
}
function rate(a, b) { return b > 0 ? Math.round((a / b) * 1000) / 10 : 0; }   // % to 1 dp
function avg(arr) { return arr.length ? Math.round((arr.reduce((s, x) => s + x, 0) / arr.length) * 10) / 10 : 0; }

/* ---------- grouping ---------- */
function groupWhatsApp(rows) {
  const H = rows[0].map(lc);
  const c = { campaign: findCol(H, ['campaign', 'drip', 'journey', 'name']), audience: findCol(H, ['audience', 'contacts', 'recipients']), step: findCol(H, ['step number', 'step', 'sequence']), stepName: findCol(H, ['step name', 'message', 'template']), sent: findCol(H, ['sent', 'messages sent']), delivered: findCol(H, ['delivered', 'delivery']), read: findCol(H, ['read']), responses: findCol(H, ['responses', 'responded', 'replies', 'reply']) };
  const by = {};
  rows.slice(1).forEach((r, idx) => {
    const name = (r[c.campaign] || '').trim(); if (!name) return;
    const g = by[name] || (by[name] = { name, audience: 0, rawSteps: [] });
    g.audience = Math.max(g.audience, num(r[c.audience]));
    const sent = num(r[c.sent]) || num(r[c.audience]) || g.audience;
    const delivered = num(r[c.delivered]); const read = num(r[c.read]); const responses = num(r[c.responses]);
    g.rawSteps.push({ n: num(r[c.step]) || (g.rawSteps.length + 1), name: (r[c.stepName] || ('Step ' + (g.rawSteps.length + 1))).trim(), sent, delivered, read, responses, order: idx });
  });
  return Object.values(by).map((g) => {
    const steps = g.rawSteps.sort((a, b) => (a.n - b.n) || (a.order - b.order)).map((s) => ({
      n: s.n, name: s.name, sent: s.sent, delivered: s.delivered, read: s.read, responses: s.responses,
      deliveryRate: rate(s.delivered, s.sent), readRate: rate(s.read, s.delivered || s.sent), responseRate: rate(s.responses, s.delivered || s.sent)
    }));
    return { name: g.name, audience: g.audience, stepCount: steps.length, steps, avgDelivery: avg(steps.map((s) => s.deliveryRate)), avgRead: avg(steps.map((s) => s.readRate)), avgResponse: avg(steps.map((s) => s.responseRate)) };
  });
}

function groupEmail(rows) {
  const H = rows[0].map(lc);
  const c = { campaign: findCol(H, ['campaign', 'drip', 'journey', 'name']), audience: findCol(H, ['audience', 'contacts', 'recipients']), trigger: findCol(H, ['trigger', 'condition']), step: findCol(H, ['step number', 'step', 'sequence']), stepName: findCol(H, ['step name', 'email', 'subject']), sent: findCol(H, ['sent', 'emails sent']), opens: findCol(H, ['opens', 'opened', 'open']), clicks: findCol(H, ['clicks', 'clicked', 'click']), responses: findCol(H, ['responses', 'responded', 'replies', 'reply']), conversions: findCol(H, ['conversions', 'converted', 'conversion', 'purchases', 'goal']) };
  const by = {};
  rows.slice(1).forEach((r, idx) => {
    const name = (r[c.campaign] || '').trim(); if (!name) return;
    const g = by[name] || (by[name] = { name, audience: 0, trigger: '', rawSteps: [] });
    g.audience = Math.max(g.audience, num(r[c.audience]));
    if (!g.trigger && c.trigger >= 0) g.trigger = (r[c.trigger] || '').trim();
    g.rawSteps.push({ n: num(r[c.step]) || (g.rawSteps.length + 1), name: (r[c.stepName] || ('Email ' + (g.rawSteps.length + 1))).trim(), sent: num(r[c.sent]), opens: num(r[c.opens]), clicks: num(r[c.clicks]), responses: num(r[c.responses]), conversions: num(r[c.conversions]), order: idx });
  });
  return Object.values(by).map((g) => {
    const ordered = g.rawSteps.sort((a, b) => (a.n - b.n) || (a.order - b.order));
    let prevSent = g.audience || (ordered[0] && ordered[0].sent) || 0;
    const steps = ordered.map((s, i) => {
      const base = i === 0 ? (g.audience || s.sent) : prevSent;
      const dropOff = base > 0 ? Math.round(((base - s.sent) / base) * 1000) / 10 : 0;
      prevSent = s.sent;
      return { n: s.n, name: s.name, sent: s.sent, opens: s.opens, clicks: s.clicks, responses: s.responses, conversions: s.conversions, openRate: rate(s.opens, s.sent), clickRate: rate(s.clicks, s.sent), responseRate: rate(s.responses, s.sent), dropOff: Math.max(0, dropOff) };
    });
    const conversions = steps.reduce((m, s) => m + s.conversions, 0);
    return { name: g.name, audience: g.audience, trigger: g.trigger, stepCount: steps.length, sequence: steps.map((s) => s.name), steps, finalConversion: rate(conversions, g.audience), overallDropOff: steps.length ? Math.max(0, Math.round(((g.audience - (steps[steps.length - 1].sent)) / (g.audience || 1)) * 1000) / 10) : 0 };
  });
}

/* ---------- sample fallback ---------- */
function sampleWhatsApp() {
  return groupWhatsApp([
    ['Campaign', 'Audience', 'Step', 'Step Name', 'Sent', 'Delivered', 'Read', 'Responses'],
    ['STEM Admissions Nurture', '4200', '1', 'Welcome + brochure', '4200', '4100', '3120', '540'],
    ['STEM Admissions Nurture', '4200', '2', 'Program benefits', '4100', '3980', '2610', '410'],
    ['STEM Admissions Nurture', '4200', '3', 'Limited-time offer', '3980', '3850', '2100', '360'],
    ['VEX Robotics Reengage', '1800', '1', 'Miss you + demo', '1800', '1760', '1240', '190'],
    ['VEX Robotics Reengage', '1800', '2', 'Success stories', '1760', '1700', '980', '150']
  ]);
}
function sampleEmail() {
  return groupEmail([
    ['Campaign', 'Audience', 'Trigger', 'Step', 'Step Name', 'Sent', 'Opens', 'Clicks', 'Responses', 'Conversions'],
    ['Bootcamp Nurture', '6000', 'Signed up, no purchase', '1', 'Welcome to GSL', '6000', '2880', '720', '160', '0'],
    ['Bootcamp Nurture', '6000', 'Signed up, no purchase', '2', 'What you will build', '5400', '2160', '540', '120', '0'],
    ['Bootcamp Nurture', '6000', 'Signed up, no purchase', '3', 'Early-bird offer', '4900', '1960', '620', '140', '210'],
    ['School Partner Drip', '900', 'Requested school demo', '1', 'Thanks + deck', '900', '540', '180', '60', '0'],
    ['School Partner Drip', '900', 'Requested school demo', '2', 'Case studies', '820', '410', '150', '45', '0'],
    ['School Partner Drip', '900', 'Requested school demo', '3', 'Book a call', '760', '380', '160', '70', '58']
  ]);
}

/* ---------- CSV loader ---------- */
async function loadCSV(url, kind) {
  const text = await (await fetch(url)).text();
  const rows = parseCSV(text);
  if (rows.length < 2) return [];
  return kind === 'whatsapp' ? groupWhatsApp(rows) : groupEmail(rows);
}

/* ---------- Gallabox (WhatsApp) ----------
 * Auth = headers { apiKey, apiSecret } (generate in Gallabox → Settings → API keys).
 * NOTE: Gallabox's public API centres on contacts/messages/broadcasts. Whether it exposes SEQUENCE
 * (drip) step analytics depends on your plan — this maps what it returns and needs your account to
 * finalise the exact endpoint. Returns null (→ falls back) until verified against your data. */
async function loadGallabox() {
  const key = process.env.GALLABOX_API_KEY, secret = process.env.GALLABOX_API_SECRET;
  if (!key || !secret) return null;
  try {
    // Connection check + placeholder for the drip/sequence report endpoint (to be confirmed with a
    // sample response from your account). Kept defensive so a wrong endpoint just falls back.
    const r = await fetch('https://server.gallabox.com/devapi/sequences', { headers: { apiKey: key, apiSecret: secret, 'Content-Type': 'application/json' } });
    if (!r.ok) return { connected: true, campaigns: [] };
    const data = await r.json();
    // TODO(map): shape Gallabox's sequence-analytics payload into the WhatsApp drip model once we
    // have a real response. Until then, report connected with no mapped campaigns.
    return { connected: true, campaigns: Array.isArray(data) && data._mapped ? data._mapped : [] };
  } catch (e) { return { connected: true, campaigns: [], error: String(e && e.message ? e.message : e) }; }
}

/* ---------- Zoho (Email) ----------
 * OAuth2 refresh-token flow. Which Zoho product holds your drips matters:
 *   • Zoho Campaigns / Marketing Automation → has step open/click reports via API.
 *   • Zoho CRM → journeys exist but step-level email analytics are limited via API.
 * Set ZOHO_DC (in|com|eu|…), ZOHO_CLIENT_ID/SECRET, ZOHO_REFRESH_TOKEN. */
async function zohoToken() {
  const dc = process.env.ZOHO_DC || 'in';
  const body = new URLSearchParams({ refresh_token: process.env.ZOHO_REFRESH_TOKEN, client_id: process.env.ZOHO_CLIENT_ID, client_secret: process.env.ZOHO_CLIENT_SECRET, grant_type: 'refresh_token' });
  const j = await (await fetch('https://accounts.zoho.' + dc + '/oauth/v2/token', { method: 'POST', body })).json();
  return j.access_token || '';
}
async function loadZoho() {
  if (!process.env.ZOHO_CLIENT_ID || !process.env.ZOHO_CLIENT_SECRET || !process.env.ZOHO_REFRESH_TOKEN) return null;
  try {
    const token = await zohoToken();
    if (!token) return { connected: false, campaigns: [] };
    // TODO(map): call the right Zoho reports endpoint (Campaigns/Marketing Automation) and shape the
    // per-step open/click/drop-off into the Email drip model. Confirmed once we know your product.
    return { connected: true, campaigns: [] };
  } catch (e) { return { connected: true, campaigns: [], error: String(e && e.message ? e.message : e) }; }
}

/* ---------- channel routers (provider → sheet → sample) ---------- */
async function loadWhatsApp() {
  const g = await loadGallabox();
  if (g) {
    if (g.campaigns && g.campaigns.length) return { configured: true, source: 'gallabox', sample: false, campaigns: g.campaigns };
    return { configured: true, source: 'gallabox', sample: true, pending: true, note: 'Gallabox connected — finalising which drip/sequence report to pull; showing sample meanwhile.', campaigns: sampleWhatsApp() };
  }
  if (process.env.WHATSAPP_DRIPS_CSV_URL) { try { return { configured: true, source: 'sheet', sample: false, campaigns: await loadCSV(process.env.WHATSAPP_DRIPS_CSV_URL, 'whatsapp') }; } catch (e) { return { configured: true, source: 'sheet', sample: false, error: String(e.message || e), campaigns: [] }; } }
  return { configured: false, source: 'sample', sample: true, campaigns: sampleWhatsApp() };
}
async function loadEmail() {
  const z = await loadZoho();
  if (z) {
    if (z.campaigns && z.campaigns.length) return { configured: true, source: 'zoho', sample: false, campaigns: z.campaigns };
    return { configured: true, source: 'zoho', sample: true, pending: true, note: 'Zoho connected — finalising the drip report mapping; showing sample meanwhile.', campaigns: sampleEmail() };
  }
  if (process.env.EMAIL_DRIPS_CSV_URL) { try { return { configured: true, source: 'sheet', sample: false, campaigns: await loadCSV(process.env.EMAIL_DRIPS_CSV_URL, 'email') }; } catch (e) { return { configured: true, source: 'sheet', sample: false, error: String(e.message || e), campaigns: [] }; } }
  return { configured: false, source: 'sample', sample: true, campaigns: sampleEmail() };
}

// Debug peeks — once credentials are added, open /api/drips?debug=zoho (or gallabox) to see the raw
// provider payload so the exact field mapping can be finalised. Returns only the provider's own data.
async function debugZoho() {
  if (!process.env.ZOHO_REFRESH_TOKEN) return { error: 'Zoho not configured' };
  try {
    const token = await zohoToken(); if (!token) return { error: 'Could not get Zoho token (check client id/secret/refresh token/DC).' };
    const dc = process.env.ZOHO_DC || 'in';
    const base = 'https://campaigns.zoho.' + dc + '/api/v1.1';
    const hdr = { Authorization: 'Zoho-oauthtoken ' + token };
    const recent = await (await fetch(base + '/recentcampaigns?resfmt=JSON&range=25', { headers: hdr })).json();
    return { ok: true, base, recent };
  } catch (e) { return { error: String(e && e.message ? e.message : e) }; }
}
async function debugGallabox() {
  const key = process.env.GALLABOX_API_KEY, secret = process.env.GALLABOX_API_SECRET;
  if (!key || !secret) return { error: 'Gallabox not configured' };
  const hdr = { apiKey: key, apiSecret: secret, 'Content-Type': 'application/json' };
  const out = {};
  for (const path of ['sequences', 'broadcasts', 'campaigns']) {
    try { const r = await fetch('https://server.gallabox.com/devapi/' + path, { headers: hdr }); out[path] = { status: r.status, body: await r.json().catch(() => null) }; }
    catch (e) { out[path] = { error: String(e && e.message ? e.message : e) }; }
  }
  return { ok: true, probes: out };
}

// One-time helper: exchange a Zoho "grant code" (from the API console) for a refresh token, so the
// user never has to run a command. Open /api/drips?zoho_exchange=<code> after setting client id/secret.
async function zohoExchange(code) {
  const dc = process.env.ZOHO_DC || 'in';
  if (!process.env.ZOHO_CLIENT_ID || !process.env.ZOHO_CLIENT_SECRET) return { error: 'Add ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET in Vercel first, then redeploy and retry.' };
  const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: process.env.ZOHO_CLIENT_ID, client_secret: process.env.ZOHO_CLIENT_SECRET, code });
  try {
    const j = await (await fetch('https://accounts.zoho.' + dc + '/oauth/v2/token', { method: 'POST', body })).json();
    if (j.refresh_token) return { ok: true, refresh_token: j.refresh_token, next: 'Copy this refresh_token and add it in Vercel as ZOHO_REFRESH_TOKEN, then redeploy.' };
    return { ok: false, zoho: j, hint: 'No refresh token returned. The code likely expired (they last only a couple of minutes) or the scope/DC is wrong. Generate a fresh code and retry immediately.' };
  } catch (e) { return { error: String(e && e.message ? e.message : e) }; }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const q = (req.query) || {};
  if (q.zoho_exchange) { res.status(200).json(await zohoExchange(String(q.zoho_exchange))); return; }
  if (q.debug === 'zoho') { res.status(200).json(await debugZoho()); return; }
  if (q.debug === 'gallabox') { res.status(200).json(await debugGallabox()); return; }
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
  try {
    const [whatsapp, email] = await Promise.all([loadWhatsApp(), loadEmail()]);
    res.status(200).json({ ok: true, fetchedAt: new Date().toISOString(), whatsapp, email });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e), whatsapp: { campaigns: [] }, email: { campaigns: [] } });
  }
};

module.exports._test = { parseCSV, num, rate, groupWhatsApp, groupEmail };
