// Zoit — three-lane legal drafting server
// Lanes: "client" (client-editable), "final" (clean draft, team-controlled), "team" (privileged, team-only)
// Every edit is attributed to its author. Edits by anyone other than the Team Head stay pending
// until the Team Head confirms (or rejects) them.

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const HTMLtoDOCX = require('html-to-docx');
const sanitizeHtml = require('sanitize-html');
const { JSDOM } = require('jsdom');
const htmlToPdfmake = require('html-to-pdfmake');
const PdfPrinter = require('pdfmake');
const mammoth = require('mammoth');                  // .docx → HTML (fallback)
const { docxToHtml } = require('./lib/docx-import'); // .docx → HTML, keeping Word's formatting
const { sendMail, mailConfigured } = require('./lib/mailer');
const { TEMPLATES, render: renderTemplate } = require('./lib/templates');
const { OAuth2Client } = require('google-auth-library');
const jose = require('jose');
const pdfParse = require('pdf-parse/lib/pdf-parse.js'); // PDF → text

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* no .env: settings come from the environment */ }
const PORT = process.env.PORT || 3000;
// Serverless hosts (Vercel) only allow writing to /tmp — which is temporary there.
const DB_PATH = process.env.DB_PATH || (process.env.VERCEL ? '/tmp/lexdraft.db' : path.join(__dirname, 'lexdraft.db'));
// With TURSO_DATABASE_URL set, everything lives in a Turso cloud database (SQLite, kept permanently),
// so the site can run on hosts with no lasting disk, like Vercel. Otherwise it's a local SQLite file.
// (Vercel's Turso integration may add its own prefix to the names, so any libsql:// URL setting is accepted.)
const cloudKey = ['TURSO_DATABASE_URL', 'LIBSQL_URL'].find((k) => process.env[k])
  || Object.keys(process.env).find((k) => /DATABASE_URL$|_URL$/.test(k) && String(process.env[k]).startsWith('libsql://'));
const CLOUD_DB = cloudKey ? process.env[cloudKey] : '';
const CLOUD_TOKEN = process.env.TURSO_AUTH_TOKEN || process.env.LIBSQL_AUTH_TOKEN
  || (cloudKey && process.env[cloudKey.replace(/(DATABASE_)?URL$/, 'AUTH_TOKEN')]) || '';
function openCloudDb(url, authToken) {
  const raw = new (require('libsql'))(url, { authToken });
  const strip = (row) => { if (row) delete row._metadata; return row; };
  return {
    exec: (sql) => raw.exec(sql),
    prepare(sql) {
      const st = raw.prepare(sql);
      return { get: (...a) => strip(st.get(...a)), all: (...a) => st.all(...a).map(strip), run: (...a) => st.run(...a) };
    },
  };
}
const db = CLOUD_DB ? openCloudDb(CLOUD_DB, CLOUD_TOKEN) : new DatabaseSync(DB_PATH);
if (CLOUD_DB) console.log(`Using the cloud database from ${cloudKey}`);
const LANES = ['client', 'final', 'team'];
const STATUSES = ['drafting', 'client_review', 'negotiation', 'approved', 'executed'];
// Distinct, legible-on-paper colours handed out to users in order
const PALETTE = ['#3b4fd8', '#0f8a7e', '#d0571b', '#a23ec9', '#c2283f', '#2f8f2f', '#b8860b', '#1f7fbf', '#8a5a2b', '#d63d8f'];

// ---------- schema ----------
if (!CLOUD_DB) db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('client','team')),
    title TEXT,
    color TEXT,
    head INTEGER NOT NULL DEFAULT 0,
    pass_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    matter_no TEXT NOT NULL,
    client_id INTEGER REFERENCES users(id),
    counterparty TEXT,
    matter_date TEXT,         -- a date the lawyer sets for the matter (hearing, deadline, signing…), YYYY-MM-DD
    page_setup TEXT,          -- page size & margins in twips (from an imported Word file); A4 / 1in by default
    status TEXT NOT NULL DEFAULT 'drafting',
    created_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    lane TEXT NOT NULL,
    content TEXT NOT NULL,
    note TEXT,
    author_id INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_versions_lane ON versions(draft_id, lane, id);
  -- attributed token stream per lane: confirmed text + pending insertions/deletions with authors
  CREATE TABLE IF NOT EXISTS lane_state (
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    lane TEXT NOT NULL,
    tokens TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (draft_id, lane)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    lane TEXT NOT NULL,
    body TEXT NOT NULL,
    quote TEXT,              -- the passage of the document the remark is pinned to
    author_id INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  -- an associate's request for the team draft to be uploaded to the clean draft, awaiting the Team Head
  CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('promote-team')),
    content TEXT NOT NULL,
    requested_by INTEGER NOT NULL REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  -- who may see a matter (besides the Team Head and the lawyer who opened it), by email
  CREATE TABLE IF NOT EXISTS matter_access (
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    added_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (draft_id, email)
  );
  -- private links that let one person into one matter without a password (only a hash is stored)
  CREATE TABLE IF NOT EXISTS share_links (
    token_hash TEXT PRIMARY KEY,
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id INTEGER NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    lane TEXT,
    action TEXT NOT NULL,
    author_id INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
`);

try { db.exec('ALTER TABLE drafts ADD COLUMN matter_date TEXT'); } catch { /* already there */ }
// newer columns, added to existing databases
for (const sql of [
  'ALTER TABLE share_links ADD COLUMN name TEXT',                          // the client name the link expects
  'ALTER TABLE share_links ADD COLUMN attempts INTEGER DEFAULT 0',         // wrong-name tries
  'ALTER TABLE share_links ADD COLUMN emailed INTEGER NOT NULL DEFAULT 0', // sent to the person's inbox (not a copied link)
  'ALTER TABLE users ADD COLUMN sess_gen INTEGER NOT NULL DEFAULT 0',      // bumped to sign someone out everywhere
  'ALTER TABLE users ADD COLUMN perm_upload INTEGER NOT NULL DEFAULT 0',   // associate may upload to the clean draft
  'ALTER TABLE users ADD COLUMN perm_confirm INTEGER NOT NULL DEFAULT 0',  // associate may confirm/reject changes
  'ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0',      // removed from the team
  'ALTER TABLE users ADD COLUMN firm_id INTEGER',                          // the law firm a lawyer belongs to (clients: none)
  'ALTER TABLE drafts ADD COLUMN firm_id INTEGER',                         // the firm that owns the matter
  'ALTER TABLE users ADD COLUMN tour_done INTEGER NOT NULL DEFAULT 0',     // has seen the first-time tutorial
  'ALTER TABLE users ADD COLUMN last_seen INTEGER',
  'ALTER TABLE users ADD COLUMN trial_until INTEGER',                       // the end of a new lawyer's 14-day free trial
  'ALTER TABLE users ADD COLUMN plan TEXT',                                // each lawyer's own plan: monthly or yearly
  'ALTER TABLE users ADD COLUMN seat_status TEXT',                         // a lawyer's paid seat: 'active' or 'pending' (₹250/month each)
  'ALTER TABLE users ADD COLUMN seat_until INTEGER',                       // paid up to (owner-activated or paid online)
  'ALTER TABLE users ADD COLUMN invite_sent INTEGER NOT NULL DEFAULT 0',   // the associate's invite goes out once their seat is paid                        // last time they used the site (owner dashboard: who is on now)
  'ALTER TABLE drafts ADD COLUMN sample INTEGER NOT NULL DEFAULT 0',       // the sample matter every new firm starts with
  'ALTER TABLE drafts ADD COLUMN parent_id INTEGER',                       // a further document inside a matter (null = the matter itself)
  'ALTER TABLE drafts ADD COLUMN folder TEXT',                             // the folder a document sits in, within its matter
  'ALTER TABLE drafts ADD COLUMN folders TEXT',                            // a matter's folders, kept even while empty (JSON list)
  'ALTER TABLE drafts ADD COLUMN doc_name TEXT',
  'ALTER TABLE users ADD COLUMN phone TEXT',
  'ALTER TABLE users ADD COLUMN storage_extra_gb INTEGER NOT NULL DEFAULT 0', // extra storage bought, in GB, on top of the free 1 GB                               // mobile number for Razorpay, so checkout can skip its contact screen                           // the document's own name (the matter's first one: "Main draft")
]) { try { db.exec(sql); } catch { /* already there */ } }
// Each law firm is its own private workspace with its own Team Head, team, matters and plan.
db.exec(`CREATE TABLE IF NOT EXISTS firms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER NOT NULL
)`);
try { db.exec('ALTER TABLE firms ADD COLUMN demo INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
const isDemoFirm = (fid) => !!(fid && db.prepare('SELECT demo FROM firms WHERE id = ?').get(fid)?.demo);

// ---------- plans: every lawyer's seat is paid for (the Team Head too) ----------
// A firm picks one plan; each seat is paid at that price and stays active for the plan's period.
const PLANS = {
  monthly: { id: 'monthly', name: 'Standard', cycle: 'month', price: 250, days: 30 },
  yearly: { id: 'yearly', name: 'Standard', cycle: 'year', price: 2499, days: 365 },
};
const CURRENCY = process.env.PLAN_CURRENCY || '₹';
const getFirm = (id) => (id ? db.prepare('SELECT * FROM firms WHERE id = ?').get(id) : null);
const planOf = (firm) => PLANS[firm?.plan] || PLANS.monthly; // firms from before seats start on Standard monthly
const seatsUsed = (firmId) => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'team' AND disabled = 0 AND firm_id = ?").get(firmId).n;
const mattersUsed = (firmId) => db.prepare('SELECT COUNT(*) AS n FROM drafts WHERE firm_id = ? AND sample = 0 AND parent_id IS NULL').get(firmId).n; // the sample is free; documents inside a matter don't count
function createFirm(name) {
  return db.prepare('INSERT INTO firms (name, plan, created_at) VALUES (?,?,?)').run(String(name || 'My firm').trim().slice(0, 80) || 'My firm', 'monthly', Date.now()).lastInsertRowid;
}
// what a person may do: the Team Head can do everything; associates as the Team Head allows
const canUploadClean = (u) => !!u?.head || (u?.role === 'team' && !!u.perm_upload);
const canConfirm = (u) => !!u?.head || (u?.role === 'team' && !!u.perm_confirm);

// ---------- helpers ----------
const now = () => Date.now();

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, salt, 64), Buffer.from(hash, 'hex'));
}
const publicUser = (u) => u && ({ id: u.id, name: u.name, email: u.email, role: u.role, title: u.title, color: u.color, head: !!u.head,
  canUpload: canUploadClean(u), canConfirm: canConfirm(u) });
// what a given viewer may see about someone: a client gets names and colours only, never a lawyer's email or permissions
const publicUserFor = (u, viewer) => u && (viewer?.role === 'team' || u.id === viewer?.id
  ? publicUser(u)
  : { id: u.id, name: u.name, role: u.role, title: u.title, color: u.color, head: !!u.head });
// the signed-in person's own view of their firm and plan
// ---------- seats: every lawyer (the Team Head too) is ₹250 a month ----------
// A firm's lawyers can only use Zoit while their seat is active. An associate's invite email
// goes out only once their seat has been paid for.
// Every lawyer has their own plan. A new account gets a 14-day free trial; after it, they can still sign in
// and look, but editing needs a paid plan ("Upgrade"). Clients never pay.
//   'active' — paid (and not run out), or an early account from before plans began
//   'trial'  — inside the free trial
//   'expired' — trial over, or the paid period ran out
const TRIAL_DAYS = 14;
function seatState(u) {
  if (!u || u.role !== 'team') return null;
  if (isOwner(u)) return 'active'; // the site owner always has Zoit
  if (u.seat_status === 'active' && (!u.seat_until || u.seat_until > now())) return 'active';
  if (u.trial_until && u.trial_until > now()) return 'trial';
  return 'expired';
}
const seatActive = (u) => !u || u.role !== 'team' || seatState(u) !== 'expired';
const userPlan = (u) => PLANS[u?.plan] || PLANS.monthly;
const startTrial = (uid) => db.prepare("UPDATE users SET trial_until = COALESCE(trial_until, ?) WHERE id = ?").run(now() + TRIAL_DAYS * 86400000, uid);
const firmSeats = (firmId) => db.prepare("SELECT id, name, email, head, seat_status, seat_until, invite_sent, pass_hash FROM users WHERE role = 'team' AND disabled = 0 AND firm_id = ? ORDER BY head DESC, name").all(firmId)
  .map((x) => ({ id: x.id, name: x.name, email: x.email, head: !!x.head, status: x.seat_status === 'active' ? 'active' : 'pending', until: x.seat_until, inviteSent: !!x.invite_sent, joined: !!x.pass_hash }));
function firmInfo(u) {
  if (u?.role !== 'team' || !u.firm_id) return null;
  const f = getFirm(u.firm_id);
  return { id: f.id, name: f.name };
}
// a lawyer's paid plan: extended by its period from today (or from when it would have run out)
function activateSeat(uid, origin, days) {
  const u = getUser(uid);
  if (!u || u.role !== 'team') return null;
  days = days || userPlan(u).days;
  const until = Math.max(now(), u.seat_until || 0) + days * 86400000;
  db.prepare("UPDATE users SET seat_status = 'active', seat_until = ? WHERE id = ?").run(until, uid);
  sendInvite(uid, origin);
  return getUser(uid);
}
// an associate's welcome email, once, when their Team Head adds them
function sendInvite(uid, origin) {
  const u = getUser(uid);
  if (u && !u.head && u.firm_id && !u.invite_sent && !isDemoFirm(u.firm_id)) {
    const head = db.prepare('SELECT name FROM users WHERE firm_id = ? AND head = 1').get(u.firm_id);
    sendMail({
      to: u.email, subject: 'You have been added to Zoit',
      heading: 'Welcome to the team', lines: [`Dear ${u.name},`, `${head?.name || 'Your Team Head'} has added you to ${getFirm(u.firm_id)?.name || 'the firm'} on Zoit.`, u.pass_hash ? 'Sign in to Zoit and start drafting with your team.' : 'Use the button below to choose your password (the link is personal to you), or just continue with Google on Zoit.'],
      button: u.pass_hash ? 'Open Zoit' : 'Set up my account', url: u.pass_hash ? (origin || process.env.PUBLIC_URL || 'https://zoit.in') : makeAccountLink(u.id, null, origin),
    });
    db.prepare('UPDATE users SET invite_sent = 1 WHERE id = ?').run(uid);
  }
}
// the shared demo logins: every visitor gets the tour (the browser remembers it per visit)
const isDemoAccount = (u) => /@lexdraft.test$/i.test(u?.email || '');
// the site owner(s): OWNER_EMAIL, comma-separated. Only they can open the dashboard at /admin.
const OWNERS = String(process.env.OWNER_EMAIL || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
const isOwner = (u) => !!u && OWNERS.includes(String(u.email).toLowerCase());
const meUser = (u) => u && { ...publicUser(u), firm: firmInfo(u), seat: seatState(u), seatUntil: u.seat_until || null, trialUntil: u.trial_until || null,
  plan: u.role === 'team' ? (({ id, name, cycle, price }) => ({ id, name, cycle, price }))(userPlan(u)) : null, demo: isDemoAccount(u), owner: isOwner(u), tourDone: isDemoAccount(u) ? false : !!u.tour_done };
// a new law firm: its own workspace on the Free plan, with this person as Team Head
function createHead(name, email, passHash, firmName) {
  const fid = createFirm(firmName || `${String(name).trim()}'s firm`);
  // the Team Head's own seat is paid like everyone's (the site owner's firm, and local testing, start active)
  const seat = OWNERS.includes(String(email).toLowerCase()) || DEMO ? 'active' : 'pending'; // everyone else: a free trial (below)
  const id = db.prepare('INSERT INTO users (name, email, role, title, color, head, pass_hash, firm_id, seat_status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(String(name).trim().slice(0, 80), email, 'team', 'Team Head', PALETTE[0], 1, passHash, fid, seat, Date.now()).lastInsertRowid;
  if (seat !== 'active') startTrial(id);
  try { seedSampleMatter(fid, getUser(id)); } catch (err) { console.error('sample matter:', err.message); } // never block sign-up
  return id;
}

// Every new firm starts with one sample matter that shows the features: a client's edits waiting for
// confirmation, remarks on both sides, a team-only note, and an upload request. The sample client is
// a made-up person who can't sign in, and the sample doesn't count towards the plan's matters.
function seedSampleMatter(firmId, head) {
  const t = now();
  const client = getUser(db.prepare('INSERT INTO users (name, email, role, title, color, pass_hash, created_at) VALUES (?,?,?,?,?,?,?)')
    .run('Aarav Mehta (sample)', `sample-client-${firmId}-${crypto.randomBytes(4).toString('hex')}@zoit.invalid`, 'client', 'Mehta Ventures Pvt. Ltd.', PALETTE[2], '!sample', t).lastInsertRowid);
  const id = db.prepare('INSERT INTO drafts (title, matter_no, client_id, counterparty, matter_date, status, created_by, firm_id, sample, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('Sample · Mutual NDA — Northwind', 'SAMPLE-0001', client.id, 'Northwind Analytics LLC', new Date().toISOString().slice(0, 10), 'negotiation', head.id, firmId, 1, t, t).lastInsertRowid;
  const html = clean(textToHtml(`MUTUAL NON-DISCLOSURE AGREEMENT

This Mutual Non-Disclosure Agreement (the "Agreement") is entered into as of the Effective Date by and between Mehta Ventures Pvt. Ltd. ("Company") and Northwind Analytics LLC ("Counterparty").

1. DEFINITION OF CONFIDENTIAL INFORMATION
"Confidential Information" means all non-public information disclosed by either party, whether oral, written or electronic, that is marked confidential or would reasonably be understood to be confidential.

2. OBLIGATIONS
The receiving party shall hold Confidential Information in strict confidence and shall not disclose it to any third party without the prior written consent of the disclosing party.

3. TERM
This Agreement shall remain in effect for two (2) years from the Effective Date.

4. GOVERNING LAW
This Agreement shall be governed by the laws of India, and the courts at Mumbai shall have exclusive jurisdiction.`));
  for (const lane of LANES) initLane(id, lane, html, head, 'Sample draft');
  // the client proposes two changes — they wait for the Team Head to confirm or reject
  saveLane(id, 'client', html.replace('two (2) years', 'three (3) years')
    .replace('of the disclosing party.', 'of the disclosing party, except to its employees and advisors who need to know.'), client);
  // the firm's own working copy, with a note only lawyers can see (stripped when it goes to the client or clean draft)
  saveLane(id, 'team', html
    + '<h3>5. RETURN OF MATERIALS</h3><p style="text-align: justify">Upon written request, the receiving party shall promptly return or destroy all Confidential Information.</p>'
    + '<p><span style="background-color: #fff3a3"><strong>[TEAM NOTE:</strong> Client wants a 3-year term. Our fallback is 30 months. Do NOT share with the client.]</span></p>', head);
  grantAccess(id, client.email, head.id);
  const c = db.prepare('INSERT INTO comments (draft_id, lane, body, quote, author_id, created_at) VALUES (?,?,?,?,?,?)');
  c.run(id, 'client', 'We need a longer term — our product roadmap runs three years.', 'three (3) years', client.id, t - 3500000);
  c.run(id, 'client', 'Noted — we will reflect this after internal review.', null, head.id, t - 3000000);
  c.run(id, 'team', 'Should advisors sign their own NDAs before they see anything?', 'RETURN OF MATERIALS', head.id, t - 1700000);
  logActivity(id, 'final', 'opened the sample case', head.id);
  logActivity(id, 'client', 'proposed changes to the term and disclosure clauses', client.id);
}
const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);

function nextColor() {
  const used = db.prepare('SELECT color, COUNT(*) AS n FROM users GROUP BY color').all();
  const count = Object.fromEntries(used.map((r) => [r.color, r.n]));
  return PALETTE.reduce((best, c) => ((count[c] || 0) < (count[best] || 0) ? c : best), PALETTE[0]);
}

// ---------- rich text: documents are sanitised HTML ----------
const CSS_LEN = /^\d+(\.\d+)?(pt|px|em|rem|%)$/;
const CSS_COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|[a-z]+)$/i;
const SANITIZE = {
  allowedTags: ['p', 'br', 'div', 'span', 'strong', 'em', 'u', 's', 'sub', 'sup', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li',
    'blockquote', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'a', 'hr', 'img', 'font'],
  allowedAttributes: {
    '*': ['style'], a: ['href', 'target'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'],
    img: ['src', 'alt', 'width', 'height'], font: ['face', 'color', 'size'], div: ['class'], hr: ['class'],
  },
  allowedClasses: { div: ['page-break'], hr: ['page-break'] },
  allowedStyles: {
    '*': {
      'font-family': [/^[\w\s,'"-]+$/], 'font-size': [CSS_LEN, /^(xx?x?-)?(small|large)$|^medium$/],
      color: [CSS_COLOR], 'background-color': [CSS_COLOR], 'text-align': [/^(left|right|center|justify)$/],
      'line-height': [/^\d+(\.\d+)?$/, CSS_LEN], 'margin-left': [CSS_LEN], 'padding-left': [CSS_LEN],
      'margin-right': [CSS_LEN], 'margin-top': [CSS_LEN], 'margin-bottom': [CSS_LEN], 'text-indent': [/^-?\d+(\.\d+)?(pt|px|em)$/],
      'text-transform': [/^(uppercase|lowercase|capitalize|none)$/], 'font-variant': [/^(small-caps|normal)$/],
      'letter-spacing': [/^(normal|-?\d+(\.\d+)?(pt|px|em))$/],
      'text-decoration': [/^[\w\s-]+$/], 'text-decoration-line': [/^[\w\s-]+$/], 'font-weight': [/^(bold|normal|\d{3})$/],
      'font-style': [/^(italic|normal)$/], 'page-break-after': [/^always$/], width: [CSS_LEN, /^auto$/],
      'vertical-align': [/^(sub|super|baseline|top|middle|bottom)$/], border: [/^[\w\s#.(),%-]+$/],
      'border-collapse': [/^collapse$/], 'list-style-type': [/^[\w-]+$/],
      // what a paste from Word needs to keep its layout exactly
      'border-top': [/^[\w\s#.(),%-]+$/], 'border-right': [/^[\w\s#.(),%-]+$/], 'border-bottom': [/^[\w\s#.(),%-]+$/], 'border-left': [/^[\w\s#.(),%-]+$/],
      padding: [/^(\d+(\.\d+)?(pt|px|em|%)?\s?){1,4}$/], 'padding-top': [CSS_LEN], 'padding-right': [CSS_LEN], 'padding-bottom': [CSS_LEN],
      'tab-size': [/^\d+(\.\d+)?(pt|px|em)?$/], 'white-space': [/^(pre|pre-wrap|normal)$/],
    },
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['data', 'https'] },
  transformTags: { b: 'strong', i: 'em', strike: 's', del: 's', ins: 'u' },
  exclusiveFilter: (f) => f.tag === 'img' && !/^(data:image\/(png|jpe?g|gif|webp);base64,|https:)/i.test(f.attribs.src || ''),
};
const clean = (html) => sanitizeHtml(String(html || ''), SANITIZE).trim();

// plain legal text → starter HTML (used for seeds and new matters)
function textToHtml(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let first = true;
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    if (first) { first = false; return `<h1 style="text-align: center">${esc(l.trim())}</h1>`; }
    if (/^\d+\.\s+[A-Z][A-Z\s,&-]+$/.test(l.trim())) return `<h3>${esc(l.trim())}</h3>`;
    return `<p style="text-align: justify">${esc(l)}</p>`;
  }).join('');
}

// ---------- page setup (twips: 1440 per inch) ----------
const DEFAULT_PAGE = { w: 11906, h: 16838, top: 1440, right: 1440, bottom: 1440, left: 1440 }; // A4, 1-inch margins
function cleanPage(p) {
  if (!p || typeof p !== 'object') return null;
  const out = {};
  for (const k of Object.keys(DEFAULT_PAGE)) {
    if (p[k] === undefined || p[k] === null) { out[k] = DEFAULT_PAGE[k]; continue; } // not given: the usual
    const v = Number(p[k]);
    if (!Number.isFinite(v) || v < 0 || v > 40000) return null; // given but impossible: refuse
    out[k] = Math.round(v);
  }
  if (out.w < 2880 || out.h < 2880 || out.left + out.right >= out.w - 1440 || out.top + out.bottom >= out.h - 1440) return null;
  return out;
}
const pageOf = (draft) => { try { return cleanPage(JSON.parse(draft.page_setup)) || DEFAULT_PAGE; } catch { return DEFAULT_PAGE; } };

// ---------- attributed diff engine ----------
// A lane's state is a stream of tokens: { t: text, a?: authorId (pending insertion), d?: authorId (pending deletion) }.
// Tokens are HTML tags, entities, whitespace, words and punctuation.
// Confirmed document = tokens without `a`. Working document = tokens without `d`.
const tokenize = (s) => s.match(/<[^>]*>|&[#\w]+;|\s+|[\w'’-]+|[^\s\w<&]/g) || [];
const BLOCK = /^<\/?(p|h[1-6]|li|ul|ol|div|blockquote|table|thead|tbody|tr|td|th|hr|br)\b/i;

function diffOps(A, B) {
  const ops = [];
  let p = 0; while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0; while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  for (let k = 0; k < p; k++) ops.push(['=', k, k]);
  const n = A.length - p - s, m = B.length - p - s;
  if (n * m > 4e6) {
    for (let i = 0; i < n; i++) ops.push(['-', p + i]);
    for (let j = 0; j < m; j++) ops.push(['+', null, p + j]);
  } else {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[p + i] === B[p + j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[p + i] === B[p + j]) { ops.push(['=', p + i, p + j]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(['-', p + i++]);
      else ops.push(['+', null, p + j++]);
    }
    while (i < n) ops.push(['-', p + i++]);
    while (j < m) ops.push(['+', null, p + j++]);
  }
  for (let k = 0; k < s; k++) ops.push(['=', A.length - s + k, B.length - s + k]);
  return cleanupOps(ops, A, B);
}

// Make changes read like a person made them: absorb small coincidental matches
// (a shared space, a bracket, a short word inside a rewrite) into the surrounding
// change, and put each block's deletions before its insertions.
function cleanupOps(ops, A, B) {
  const chars = (run, kind) => run.ops.filter((o) => o[0] === kind).reduce((n, o) => n + (kind === '+' ? B[o[2]] : A[o[1]]).length, 0);
  for (let pass = 0; pass < 500; pass++) {
    const runs = [];
    for (const op of ops) {
      const eq = op[0] === '=', last = runs[runs.length - 1];
      if (last && last.eq === eq) last.ops.push(op); else runs.push({ eq, ops: [op] });
    }
    let merged = false;
    for (let i = 1; i < runs.length - 1 && !merged; i++) {
      const r = runs[i];
      if (!r.eq) continue;
      const text = r.ops.map((o) => A[o[1]]).join('');
      const p = runs[i - 1], q = runs[i + 1];
      const small = text.length <= Math.max(chars(p, '-'), chars(p, '+')) && text.length <= Math.max(chars(q, '-'), chars(q, '+'));
      const filler = text.length <= 3 && !/\w/.test(text);
      if ((small || filler) && !text.includes('\n') && !r.ops.some((o) => BLOCK.test(A[o[1]]))) { // never merge across paragraphs
        r.eq = false;
        r.ops = [...r.ops.map((o) => ['-', o[1]]), ...r.ops.map((o) => ['+', null, o[2]])];
        merged = true;
      }
    }
    ops = [];
    let block = [];
    const flush = () => { ops.push(...block.filter((o) => o[0] === '-'), ...block.filter((o) => o[0] === '+')); block = []; };
    for (const r of runs) { if (r.eq) { flush(); ops.push(...r.ops); } else block.push(...r.ops); }
    flush();
    if (!merged) break;
  }
  return ops;
}

// Fold a new working text into the stream, attributing every change to `authorId`.
// The Team Head's edits are confirmed immediately.
// Two people editing at once: each saves "what I started from" (base) and "what I have now" (mine),
// while the sheet may already hold someone else's newer save (theirs). Merge word by word: keep both
// people's changes; only where both changed the very same words does the later save win.
function changeRuns(ops, B) {
  const runs = [];
  let cur = null, at = 0;
  for (const [op, a, b] of ops) {
    if (op === '=') { if (cur) { runs.push(cur); cur = null; } at = a + 1; continue; }
    if (!cur) cur = { s: op === '-' ? a : at, e: op === '-' ? a : at, ins: [] };
    if (op === '-') { cur.e = a + 1; at = a + 1; } else cur.ins.push(B[b]);
  }
  if (cur) runs.push(cur);
  return runs;
}
function merge3(base, mine, theirs) {
  const O = tokenize(base), M = tokenize(mine), T = tokenize(theirs);
  const all = [...changeRuns(diffOps(O, T), T).map((x) => ({ ...x, me: false })), ...changeRuns(diffOps(O, M), M).map((x) => ({ ...x, me: true }))]
    .sort((x, y) => x.s - y.s || (x.me ? 1 : -1)); // at the same spot: their insertion first, then mine
  // their insertion that my insertion at the same spot already contains (I saved from a copy that had
  // their words): add it only once
  for (const t of all) if (!t.me && t.s === t.e && all.some((m) => m.me && m.s === t.s && m.e === t.s && m.ins.join('').includes(t.ins.join('')))) t.seen = true;
  const out = [];
  let pos = 0;
  for (let i = 0; i < all.length;) {
    const group = [all[i]];
    let end = all[i].e;
    while (i + group.length < all.length && all[i + group.length].s < end) { end = Math.max(end, all[i + group.length].e); group.push(all[i + group.length]); }
    i += group.length;
    const clash = group.some((x) => x.me) && group.some((x) => !x.me);
    for (const x of clash ? group.filter((y) => y.me) : group.filter((y) => !y.seen)) {
      if (x.s < pos) continue; // overlaps a change already applied
      out.push(...O.slice(pos, x.s), ...x.ins);
      pos = x.e;
    }
  }
  out.push(...O.slice(pos));
  return out.join('');
}

function applyEdit(stream, text, authorId, isHead) {
  const live = [];
  stream.forEach((tok, i) => { if (!tok.d) live.push(i); });
  const A = live.map((i) => stream[i].t), B = tokenize(text);
  const out = [];
  let s = 0;
  const flushTo = (k) => { while (s < k) out.push(stream[s++]); };
  const flushDeleted = () => { while (s < stream.length && stream[s].d) out.push(stream[s++]); };
  for (const [op, a, b] of diffOps(A, B)) {
    if (op === '=') { flushTo(live[a]); out.push(stream[live[a]]); s = live[a] + 1; }
    else if (op === '-') {
      flushTo(live[a]);
      const tok = stream[live[a]];
      s = live[a] + 1;
      if (!tok.a && !isHead) out.push({ t: tok.t, d: authorId, w: Date.now() }); // confirmed text struck out, pending
      // a pending insertion that is deleted again simply disappears; the Head's deletions are final
    } else {
      flushDeleted();
      out.push(isHead ? { t: B[b] } : { t: B[b], a: authorId, w: Date.now() });
    }
  }
  flushTo(stream.length);
  return out;
}

// Group pending tokens into confirmable changes ("hunks"): one author's edits within one
// paragraph form a single change, so formatting (e.g. <strong>…</strong>) is confirmed as a whole.
function hunkIds(stream) {
  const ids = new Array(stream.length).fill(-1);
  let h = -1, by0 = null, open = false;
  for (let i = 0; i < stream.length; i++) {
    const tok = stream[i], by = tok.d || tok.a;
    if (!by) { if (open && (BLOCK.test(tok.t) || tok.t.includes('\n'))) open = false; continue; }
    if (!open || by !== by0) { h++; by0 = by; open = true; }
    ids[i] = h;
  }
  return { ids, count: h + 1 };
}

function segments(stream) {
  const { ids, count } = hunkIds(stream);
  const segs = [];
  stream.forEach((tok, i) => {
    const k = tok.d ? 'del' : tok.a ? 'ins' : 'eq';
    const by = tok.d || tok.a || null, h = ids[i];
    const last = segs[segs.length - 1];
    if (last && last.k === k && last.by === by && last.h === h) { last.t += tok.t; if (tok.w > (last.at || 0)) last.at = tok.w; }
    else segs.push({ k, t: tok.t, by, h, ...(tok.w ? { at: tok.w } : {}) });
  });
  return { segs, pending: count };
}

function resolveHunks(stream, hunk, accept) {
  const { ids } = hunkIds(stream);
  const out = [];
  stream.forEach((tok, i) => {
    const hit = hunk === 'all' ? ids[i] >= 0 : ids[i] === hunk;
    if (!hit) return out.push(tok);
    if (tok.d) { if (!accept) out.push({ t: tok.t }); } // accept deletion → gone; reject → restored
    else if (tok.a) { if (accept) out.push({ t: tok.t }); } // accept insertion → confirmed; reject → dropped
  });
  return out;
}
const workingText = (stream) => stream.filter((t) => !t.d).map((t) => t.t).join('');

// When a client's change is confirmed, carry it into the other sheets too. Each change is
// described as "this exact passage → that passage" (with enough surrounding words to find it
// once), and replaced in the other sheet only where that passage still reads the same — so
// anything the team wrote separately is left alone.
function acceptedEdits(stream, target) {
  const { ids, count } = hunkIds(stream);
  const order = target === 'all' ? [...Array(count).keys()] : [target];
  const done = new Set();
  const textWith = (acceptedSet) => stream.map((tok, i) => {
    if (ids[i] < 0) return tok.t; // already-confirmed text
    const on = acceptedSet.has(ids[i]);
    if (tok.d) return on ? '' : tok.t; // a deletion: gone once accepted, otherwise still there
    return on ? tok.t : ''; // an insertion: only there once accepted
  }).join('');
  const edits = [];
  for (const h of order) {
    const before = textWith(done);
    done.add(h);
    const after = textWith(done);
    let p = 0;
    while (p < before.length && p < after.length && before[p] === after[p]) p++;
    let q = 0;
    while (q < before.length - p && q < after.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
    edits.push({ before, after, p, oldEnd: before.length - q, newEnd: after.length - q });
  }
  return edits;
}
// replace one edit inside another sheet's text; null if the passage isn't there (unchanged) any more
function placeEdit(text, e) {
  for (const ctx of [24, 48, 96, 200, 400]) {
    const a = Math.max(0, e.p - ctx), b = Math.min(e.before.length, e.oldEnd + ctx);
    const find = e.before.slice(a, b);
    const at = text.indexOf(find);
    if (at < 0) return null;
    if (text.indexOf(find, at + 1) >= 0 && (a > 0 || b < e.before.length)) continue; // not unique yet: widen
    const replace = find.slice(0, e.p - a) + e.after.slice(e.p, e.newEnd) + find.slice(e.oldEnd - a);
    return text.slice(0, at) + replace + text.slice(at + find.length);
  }
  return null;
}
function carryClientChanges(draftId, stream, target, user) {
  const edits = acceptedEdits(stream, target);
  const result = {};
  for (const lane of ['team', 'final']) {
    let text = workingText(getState(draftId, lane).stream);
    let placed = 0;
    for (const e of edits) {
      const next = placeEdit(text, e);
      if (next !== null) { text = next; placed++; }
    }
    if (placed) {
      saveLane(draftId, lane, text, user, `Client changes confirmed by ${user.name}`, true);
      laneChanged(draftId, lane, user, 'promote');
    }
    result[lane] = { placed, total: edits.length };
  }
  return result;
}

function getState(draftId, lane) {
  const row = db.prepare('SELECT tokens, rev FROM lane_state WHERE draft_id = ? AND lane = ?').get(draftId, lane);
  return row ? { stream: JSON.parse(row.tokens), rev: row.rev } : { stream: [], rev: 0 };
}
function putState(draftId, lane, stream) {
  db.prepare(`INSERT INTO lane_state (draft_id, lane, tokens, rev) VALUES (?,?,?,1)
              ON CONFLICT(draft_id, lane) DO UPDATE SET tokens = excluded.tokens, rev = rev + 1`).run(draftId, lane, JSON.stringify(stream));
}

// ---------- versions ----------
function latest(draftId, lane) {
  return db.prepare(`SELECT v.*, u.name AS author_name, u.color AS author_color FROM versions v LEFT JOIN users u ON u.id = v.author_id
                     WHERE v.draft_id = ? AND v.lane = ? ORDER BY v.id DESC LIMIT 1`).get(draftId, lane);
}
function logActivity(draftId, lane, action, authorId) {
  db.prepare('INSERT INTO activity (draft_id, lane, action, author_id, created_at) VALUES (?,?,?,?,?)').run(draftId, lane, action, authorId, now());
}

// Record a version row. Rapid autosaves by one author within 2 minutes coalesce into one version.
function recordVersion(draftId, lane, content, authorId, note, forceNew) {
  const last = latest(draftId, lane);
  const t = now();
  if (!forceNew && last && last.author_id === authorId && !last.note && t - last.updated_at < 120000)
    db.prepare('UPDATE versions SET content = ?, updated_at = ? WHERE id = ?').run(content, t, last.id);
  else
    db.prepare('INSERT INTO versions (draft_id, lane, content, note, author_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(draftId, lane, content, note || null, authorId, t, t);
  db.prepare('UPDATE drafts SET updated_at = ? WHERE id = ?').run(t, draftId);
  return latest(draftId, lane);
}

// Save new working text for a lane as `user`: attribute it, then version it.
try { db.exec('ALTER TABLE drafts ADD COLUMN tracking TEXT'); } catch { /* already there */ }
const trackingOn = (draftId, lane) => { try { return !!JSON.parse(db.prepare('SELECT tracking FROM drafts WHERE id = ?').get(draftId)?.tracking || '{}')[lane]; } catch { return false; } };
function saveLane(draftId, lane, html, user, note, forceNew = false, tracked = false) {
  const content = clean(html);
  const { stream } = getState(draftId, lane);
  // confirmers' edits need no confirming — unless Track Changes is on for this sheet
  putState(draftId, lane, applyEdit(stream, content, user.id, canConfirm(user) && !tracked));
  return recordVersion(draftId, lane, content, user.id, note, forceNew);
}

function initLane(draftId, lane, html, user, note) {
  const content = clean(html);
  putState(draftId, lane, tokenize(content).map((t) => ({ t })));
  return recordVersion(draftId, lane, content, user.id, note, true);
}

// strip internal notes so privileged content never reaches the clean draft
// (a whole paragraph containing a team note is dropped; a bare note is cut out)
function stripTeamNotes(html) {
  return html
    .replace(/<p\b[^>]*>(?:(?!<\/p>)[\s\S])*?\[TEAM NOTE:[\s\S]*?<\/p>/g, '')
    .replace(/\[TEAM NOTE:[\s\S]*?\]/g, '');
}

// ---------- associate requests (approved or declined by the Team Head) ----------
// One open request per associate per kind: asking again refreshes it with the latest text.
function upsertRequest(draftId, kind, content, userId) {
  const open = db.prepare("SELECT id FROM requests WHERE draft_id = ? AND kind = ? AND requested_by = ? AND status = 'pending'").get(draftId, kind, userId);
  if (open) db.prepare('UPDATE requests SET content = ?, created_at = ? WHERE id = ?').run(content, now(), open.id);
  else db.prepare('INSERT INTO requests (draft_id, kind, content, requested_by, created_at) VALUES (?,?,?,?,?)').run(draftId, kind, content, userId, now());
}
const REQUEST_WORDS = { 'promote-team': 'upload the team draft to the clean draft' };

// Every matter is private. It is visible only to: the Team Head, the lawyer who opened it,
// its client, and the email addresses it has been shared with. Checked on every request.
function hasAccess(user, draftId) {
  return !!db.prepare('SELECT 1 FROM matter_access WHERE draft_id = ? AND email = ?').get(draftId, String(user.email).toLowerCase());
}
// A matter can hold several documents. Each extra document is a row whose parent_id is the matter;
// who may see it, and the matter's details (client, date, status, sharing), always come from the matter.
const rootOf = (d) => (d?.parent_id ? db.prepare('SELECT * FROM drafts WHERE id = ?').get(d.parent_id) || d : d);
function canSeeDraft(user, doc) {
  const draft = rootOf(doc);
  if (!draft || !user) return false;
  // Lawyers see every matter of their own firm (one shared set of documents for the whole team),
  // and never another firm's. Clients see only the matters that are theirs or shared with them.
  if (user.role === 'team') return draft.firm_id === user.firm_id;
  return draft.client_id === user.id || hasAccess(user, draft.id);
}
function grantAccess(draftId, email, byId) {
  db.prepare('INSERT OR IGNORE INTO matter_access (draft_id, email, added_by, created_at) VALUES (?,?,?,?)').run(draftId, String(email).toLowerCase().trim(), byId ?? null, now());
}
function canSeeLane(user, lane) { return lane !== 'team' || user.role === 'team'; }
function canEditLane(user, draft, lane) {
  // nobody types into the clean draft: it only ever changes when the Team Head uploads the team draft
  if (lane === 'final') return false;
  if (user.role === 'team') return !(draft.parent_id && lockedForAssociate(user, draft)); // a document the Team Head made is theirs to change
  return lane === 'client' && canSeeDraft(user, draft) && !['approved', 'executed'].includes(rootOf(draft).status); // the matter's status
}

function laneInfo(user, draft, lane) {
  const v = latest(draft.id, lane);
  const { stream, rev } = getState(draft.id, lane);
  const { segs, pending } = segments(stream);
  return v && {
    content: v.content, versionId: v.id, updatedAt: v.updated_at, author: v.author_name, authorColor: v.author_color,
    editable: canEditLane(user, draft, lane), rev, pending, segments: segs, tracking: trackingOn(draft.id, lane),
  };
}

// ---------- seed ----------
// Demo accounts & sample matters exist only for local testing. On a live server (NODE_ENV=production,
// or DEMO=false) none are created: the Team Head comes from the HEAD_EMAIL / HEAD_PASSWORD / HEAD_NAME settings.
const LIVE = process.env.NODE_ENV === 'production' || !!process.env.RENDER;
// On Vercel without a cloud database, data lives in /tmp and resets, so it runs as a demo with sample accounts.
const DEMO = process.env.DEMO ? process.env.DEMO === 'true' : ((!!process.env.VERCEL && !CLOUD_DB) || !LIVE);
if (!DEMO && db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
  const email = String(process.env.HEAD_EMAIL || '').toLowerCase().trim();
  const pw = String(process.env.HEAD_PASSWORD || '');
  if (email && pw.length >= 8) {
    db.prepare('INSERT INTO users (name, email, role, title, color, head, pass_hash, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(process.env.HEAD_NAME || 'Team Head', email, 'team', 'Team Head', PALETTE[0], 1, hashPassword(pw), now());
    console.log(`Created the Team Head account for ${email}`);
  } else {
    console.warn('No accounts yet: set HEAD_EMAIL and HEAD_PASSWORD (8+ characters) to create the Team Head.');
  }
}
// The Team Head / Associate / Client demo logins: a separate demo firm anyone can try, created once.
// Off on the live site (set DEMO_LOGINS=true to bring the buttons back); on when running locally for testing.
const DEMO_LOGINS = process.env.DEMO_LOGINS ? process.env.DEMO_LOGINS === 'true' : false;
try { // two servers starting at once may race to create them; the loser just skips
if ((DEMO || DEMO_LOGINS) && !db.prepare('SELECT 1 FROM users WHERE email = ?').get('counsel@lexdraft.test')) {
  const addUser = db.prepare('INSERT INTO users (name, email, role, title, color, head, pass_hash, created_at) VALUES (?,?,?,?,?,?,?,?)');
  const mk = (...a) => getUser(addUser.run(...a).lastInsertRowid);
  const counsel = mk('Priya Raman', 'counsel@lexdraft.test', 'team', 'Team Head', PALETTE[0], 1, hashPassword('counsel123'), now());
  const associate = mk('Daniel Cho', 'associate@lexdraft.test', 'team', 'Associate', PALETTE[1], 0, hashPassword('associate123'), now());
  const client = mk('Aarav Mehta', 'client@lexdraft.test', 'client', 'Mehta Ventures Pvt. Ltd.', PALETTE[2], 0, hashPassword('client123'), now());

  const nda = `MUTUAL NON-DISCLOSURE AGREEMENT

This Mutual Non-Disclosure Agreement (the "Agreement") is entered into as of the Effective Date by and between Mehta Ventures Pvt. Ltd. ("Company") and Northwind Analytics LLC ("Counterparty").

1. DEFINITION OF CONFIDENTIAL INFORMATION
"Confidential Information" means any non-public information disclosed by either party, whether orally, in writing, or by inspection, that is designated as confidential or would reasonably be understood to be confidential.

2. OBLIGATIONS
The receiving party shall hold Confidential Information in strict confidence and shall not disclose it to any third party without prior written consent of the disclosing party.

3. TERM
This Agreement shall remain in effect for a period of two (2) years from the Effective Date.

4. GOVERNING LAW
This Agreement shall be governed by the laws of India, and the courts at Mumbai shall have exclusive jurisdiction.`;

  const t = now();
  const draftId = db.prepare('INSERT INTO drafts (title, matter_no, client_id, status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('Mutual NDA — Northwind Analytics', 'LD-2026-0142', client.id, 'negotiation', counsel.id, t, t).lastInsertRowid;
  db.prepare('UPDATE drafts SET counterparty = ? WHERE id = ?').run('Northwind Analytics LLC', draftId);
  const ndaHtml = clean(textToHtml(nda));
  for (const lane of LANES) initLane(draftId, lane, ndaHtml, counsel, 'Initial draft');

  // client proposes changes (pending)
  saveLane(draftId, 'client', ndaHtml.replace('two (2) years', 'three (3) years')
    .replace('of the disclosing party.', 'of the disclosing party, except to its employees and advisors who have a need to know.'), client);
  // associate drafts in the team lane (pending)
  saveLane(draftId, 'team', ndaHtml
    + '<h3>5. RETURN OF MATERIALS</h3><p style="text-align: justify">Upon written request, the receiving party shall promptly return or destroy all Confidential Information.</p>'
    + '<p><span style="background-color: #fff3a3"><strong>[TEAM NOTE:</strong> Client wants a 3-year term. Fallback position is 30 months. Do NOT share with the client.]</span></p>', associate);
  // associate asks for the team draft to go into the clean draft (awaits the Team Head)
  upsertRequest(draftId, 'promote-team', stripTeamNotes(latest(draftId, 'team').content), associate.id);
  grantAccess(draftId, associate.email, counsel.id);
  grantAccess(draftId, client.email, counsel.id);

  const c = db.prepare('INSERT INTO comments (draft_id, lane, body, quote, author_id, created_at) VALUES (?,?,?,?,?,?)');
  c.run(draftId, 'client', 'We need a longer term — our product roadmap runs three years.', 'three (3) years', client.id, t - 3500000);
  c.run(draftId, 'client', 'Noted. We will reflect this in the clean draft after internal review.', null, counsel.id, t - 3000000);
  c.run(draftId, 'team', 'Should the "advisors" carve-out require their own written NDAs?', 'RETURN OF MATERIALS', associate.id, t - 1700000);
  logActivity(draftId, 'final', 'opened the case', counsel.id);
  logActivity(draftId, 'client', 'proposed changes to the term and disclosure clauses', client.id);
  logActivity(draftId, 'team', 'added a Return of Materials clause', associate.id);

  const lease = `COMMERCIAL LEASE AGREEMENT

This Lease is made between Harbour Estates Ltd. ("Landlord") and Mehta Ventures Pvt. Ltd. ("Tenant").

1. PREMISES
Landlord leases to Tenant the office premises at Unit 1204, Harbour Tower, Mumbai.

2. RENT
Tenant shall pay monthly rent of INR 4,50,000, payable in advance on the first day of each month.

3. SECURITY DEPOSIT
Tenant shall deposit an amount equal to six (6) months' rent as security.`;
  const t2 = now() - 2 * 86400000;
  const leaseId = db.prepare('INSERT INTO drafts (title, matter_no, client_id, status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('Commercial Lease — Harbour Tower', 'LD-2026-0157', client.id, 'drafting', counsel.id, t2, t2).lastInsertRowid;
  for (const lane of LANES) initLane(leaseId, lane, textToHtml(lease), counsel, 'Initial draft');
  logActivity(leaseId, 'final', 'opened the case', counsel.id);
  // the demo accounts are their own firm, walled off from every real one
  const fid = createFirm('Raman & Associates (demo)');
  db.prepare("UPDATE firms SET plan = 'team', demo = 1 WHERE id = ?").run(fid);
  db.prepare('UPDATE users SET firm_id = ? WHERE id IN (?, ?)').run(fid, counsel.id, associate.id);
  db.prepare('UPDATE drafts SET firm_id = ? WHERE id IN (?, ?)').run(fid, draftId, leaseId);
}
} catch (err) { console.warn('demo accounts:', err.message); }
// Lawyers and matters from before firms existed (or from the seed above) become one firm.
if (db.prepare("SELECT 1 FROM users WHERE role = 'team' AND firm_id IS NULL").get()) {
  const fid = createFirm(process.env.FIRM_NAME || 'My firm');
  db.prepare("UPDATE users SET firm_id = ? WHERE role = 'team' AND firm_id IS NULL").run(fid);
  db.prepare('UPDATE drafts SET firm_id = ? WHERE firm_id IS NULL').run(fid);
}

// lawyers who were already using Zoit before seats were introduced keep working
db.prepare("UPDATE users SET seat_status = 'active' WHERE role = 'team' AND seat_status IS NULL").run();
db.prepare("UPDATE users SET trial_until = ? WHERE role = 'team' AND (seat_status IS NULL OR seat_status != 'active') AND trial_until IS NULL").run(now() + TRIAL_DAYS * 86400000);

// ---------- realtime (Server-Sent Events) ----------
const streams = new Set(); // { res, user, draftId }

function presenceFor(draftId, viewer) {
  const seen = new Map();
  for (const s of streams) if (s.draftId === draftId) seen.set(s.user.id, publicUserFor(s.user, viewer));
  return [...seen.values()];
}
// presence goes out to each open stream in the form that viewer is allowed to see
function broadcastPresence(draftId) {
  const draft = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
  for (const s of streams) {
    if (s.draftId !== draftId || !canSeeDraft(s.user, draft)) continue;
    s.res.write(`event: presence\ndata: ${JSON.stringify({ draftId, lane: null, users: presenceFor(draftId, s.user) })}\n\n`);
  }
}
function broadcast(draftId, type, payload = {}, { lane = null, excludeUserId = null } = {}) {
  const draft = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
  for (const s of streams) {
    if (excludeUserId && s.user.id === excludeUserId) continue;
    if (!canSeeDraft(s.user, draft)) continue;
    if (lane && !canSeeLane(s.user, lane)) continue;
    s.res.write(`event: ${type}\ndata: ${JSON.stringify({ draftId, lane, ...payload })}\n\n`);
  }
}
db.exec('CREATE TABLE IF NOT EXISTS lane_last (draft_id INTEGER NOT NULL, lane TEXT NOT NULL, user_id INTEGER, at INTEGER, PRIMARY KEY (draft_id, lane))');
const laneChanged = (draftId, lane, user, kind = 'edit') => {
  db.prepare('INSERT INTO lane_last (draft_id, lane, user_id, at) VALUES (?,?,?,?) ON CONFLICT(draft_id, lane) DO UPDATE SET user_id = excluded.user_id, at = excluded.at').run(draftId, lane, user.id, now());
  broadcast(draftId, 'lane', { by: user.name, byId: user.id, kind }, { lane });
};

// ---------- app ----------
const app = express();
app.set('trust proxy', 1); // Render/other hosts sit behind a proxy: use the real https address
app.use(express.json({ limit: '15mb' })); // room for pasted images
// pages, scripts and styles are checked for updates on every load, so a new release shows up straight away
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res, file) => { if (/\.(html|js|css)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); } }));

function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map((c) => {
    const i = c.indexOf('=');
    return [c.slice(0, i).trim(), decodeURIComponent(c.slice(i + 1))];
  }));
}
// Sessions. With SESSION_SECRET set (do this on any serverless host), the cookie itself is signed,
// so every server instance can verify it. Without it, sessions live in the database.
const SESSION_SECRET = process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16 ? process.env.SESSION_SECRET
  : process.env.VERCEL && !CLOUD_DB ? 'zoit-vercel-demo-only-secret' : null; // Vercel demo (no shared database): cookies must survive across instances
// A random key kept in the database itself, so every server instance shares it without anyone handling secrets.
function storedKey(name) {
  db.exec('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)').run(name, crypto.randomBytes(32).toString('hex'));
  return db.prepare('SELECT value FROM app_settings WHERE key = ?').get(name).value;
}
const SESSION_DAYS = 31;
const sign = (data) => crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
function userFromToken(token) {
  if (!token) return null;
  if (SESSION_SECRET && token.startsWith('s.')) {
    const parts = token.split('.');
    const [, uid, exp] = parts;
    const gen = parts.length === 5 ? parts[3] : '0'; // older cookies (before generations) count as generation 0
    const sig = parts[parts.length - 1];
    const expected = sign(parts.length === 5 ? `${uid}.${exp}.${gen}` : `${uid}.${exp}`);
    if (!sig || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    if (Number(exp) < Date.now()) return null;
    const u = getUser(Number(uid));
    return u && !u.disabled && String(u.sess_gen || 0) === gen ? u : null;
  }
  return db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND u.disabled = 0').get(token) || null;
}
const SEAT_FREE_PATHS = ['/api/me', '/api/billing', '/api/plans', '/api/auth/logout', '/api/team', '/api/me/tour', '/api/firm/start'];
function auth(req, res, next) {
  const row = userFromToken(parseCookies(req).lex_session);
  if (!row || (isDemoAccount(row) && !(DEMO || DEMO_LOGINS))) return res.status(401).json({ error: 'Not signed in' }); // demo accounts are off
  req.user = row;
  renewSession(req, res, row);
  // after the free trial (or when a paid plan runs out): look around, but upgrade to change anything;
  // a lawyer who isn't in a firm yet can only look
  const free = SEAT_FREE_PATHS.some((p) => req.path === p || req.originalUrl.startsWith(p));
  if (!free && req.method !== 'GET') {
    if (!seatActive(row)) return res.status(402).json({ error: TRIAL_OVER, upgrade: true });
    if (row.role === 'team' && !row.firm_id) return res.status(402).json({ error: NO_FIRM, seatPending: true });
  }
  // remember when they were last here (at most once a minute) for the owner's "using it now"
  if (!row.last_seen || now() - row.last_seen > 60000) db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now(), row.id);
  next();
}
// ---------- storage: every lawyer gets 1 GB free, and can buy more at ₹100 per GB ----------
// A matter's data (every saved version, the live sheets, remarks and upload requests, its documents
// included) counts towards the lawyer who opened the matter. Clients never pay: their edits count
// towards the matter's lawyer. The shared sample matter doesn't count. The site owner has no limit.
const GB = 1024 ** 3, FREE_GB = 1, STORAGE_PRICE_PER_GB = 100;
// what extra storage costs, by GB bought at once (1 to 10): the more you take, the less each GB costs
const STORAGE_PRICES = { 1: 100, 2: 190, 3: 270, 4: 340, 5: 400, 6: 460, 7: 510, 8: 560, 9: 610, 10: 650 };
const storageLimit = (u) => (FREE_GB + Math.max(0, Number(u?.storage_extra_gb) || 0)) * GB;
const storageCache = new Map(); // user id -> { bytes, at }: counting is a few SUMs, so keep it for a minute
function storageUsed(uid, fresh = false) {
  const hit = storageCache.get(uid);
  if (!fresh && hit && Date.now() - hit.at < 60000) return hit.bytes;
  const row = db.prepare(`WITH m AS (SELECT id FROM drafts WHERE created_by = ? AND sample = 0 AND parent_id IS NULL),
      d AS (SELECT id FROM drafts WHERE id IN (SELECT id FROM m) OR parent_id IN (SELECT id FROM m))
    SELECT COALESCE((SELECT SUM(length(CAST(content AS BLOB))) FROM versions WHERE draft_id IN (SELECT id FROM d)), 0)
         + COALESCE((SELECT SUM(length(CAST(tokens AS BLOB))) FROM lane_state WHERE draft_id IN (SELECT id FROM d)), 0)
         + COALESCE((SELECT SUM(length(CAST(body AS BLOB))) FROM comments WHERE draft_id IN (SELECT id FROM d)), 0)
         + COALESCE((SELECT SUM(length(CAST(content AS BLOB))) FROM requests WHERE draft_id IN (SELECT id FROM d)), 0) AS bytes`).get(uid);
  const bytes = Number(row?.bytes) || 0;
  storageCache.set(uid, { bytes, at: Date.now() });
  return bytes;
}
const STORAGE_FULL = 'Your storage is full. Buy more storage to keep saving — nothing you already have is lost.';
// saves that add data are refused once the matter's lawyer is at their limit (reading, deleting,
// renaming, accepting changes and everything else still works; clients are never stopped)
const STORAGE_WRITES = [
  ['POST', /^\/api\/drafts$/], ['PUT', /^\/api\/drafts\/\d+\/lanes\/[^/]+$/], ['POST', /^\/api\/drafts\/\d+\/comments$/],
  ['POST', /^\/api\/drafts\/\d+\/documents$/], ['POST', /^\/api\/drafts\/\d+\/lanes\/[^/]+\/new-document$/],
  ['POST', /^\/api\/drafts\/\d+\/history\/[^/]+\/\d+\/restore$/], ['POST', /^\/api\/drafts\/\d+\/promote$/], ['POST', /^\/api\/drafts\/\d+\/to-client$/],
];
app.use((req, res, next) => {
  if (!STORAGE_WRITES.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  const me = userFromToken(parseCookies(req).lex_session);
  if (!me || me.role !== 'team' || !me.firm_id) return next(); // clients, and anyone the auth check will turn away
  let owner = me;
  const id = Number((req.path.match(/^\/api\/drafts\/(\d+)/) || [])[1]);
  if (id) { // an existing matter (or a document in it): its lawyer's storage
    const d = db.prepare('SELECT id, parent_id, created_by, sample FROM drafts WHERE id = ?').get(id);
    const top = d?.parent_id ? db.prepare('SELECT id, created_by, sample FROM drafts WHERE id = ?').get(d.parent_id) : d;
    if (!top || top.sample) return next();
    owner = top.created_by === me.id ? me : getUser(top.created_by);
  }
  if (!owner || owner.role !== 'team' || isOwner(owner)) return next();
  if (storageUsed(owner.id) < storageLimit(owner)) return next();
  if (storageUsed(owner.id, true) < storageLimit(owner)) return next(); // recount before refusing
  const mine = owner.id === me.id;
  res.status(402).json({ error: mine ? STORAGE_FULL : `${owner.name}'s storage is full, so this matter can't take new saves until they buy more.`, storageFull: true, mine });
});
const teamOnly = (req, res, next) => (req.user.role === 'team' ? next() : res.status(403).json({ error: 'Legal team only' }));
const headOnly = (req, res, next) => (req.user.head ? next() : res.status(403).json({ error: 'Only the Team Head can do this' }));
// Associates never delete matters, documents or folders, and can't change a document or matter the
// Team Head made (they still work in a matter's three sheets, where the Head confirms their edits).
const headMade = (d) => !!(d?.created_by && getUser(d.created_by)?.head);
const lockedForAssociate = (user, d) => user.role === 'team' && !user.head && headMade(d);
const HEAD_ITEM = 'Only the Team Head can change what the Team Head made';
const confirmerOnly = (req, res, next) => (canConfirm(req.user) ? next() : res.status(403).json({ error: 'Only the Team Head (or an associate they allow) can confirm changes' }));
function loadDraft(req, res, next) {
  const draft = db.prepare('SELECT * FROM drafts WHERE id = ?').get(Number(req.params.id));
  if (!canSeeDraft(req.user, draft)) return res.status(404).json({ error: 'Draft not found' });
  req.draft = draft;
  next();
}
// sharing and access belong to the whole matter, whichever of its documents is open
function toMatter(req, res, next) { req.draft = rootOf(req.draft); next(); }
function laneParam(req, res, next) {
  const { lane } = req.params;
  if (!LANES.includes(lane) || !canSeeLane(req.user, lane)) return res.status(404).json({ error: 'Unknown lane' });
  next();
}
const SECURE = process.env.VERCEL || process.env.RENDER || process.env.NODE_ENV === 'production' ? '; Secure' : '';
// keep people signed in while they use Zoit: each visit pushes the sign-in out to a fresh SESSION_DAYS
// (at most once a day, so the cookie isn't rewritten on every request)
function renewSession(req, res, row) {
  const token = parseCookies(req).lex_session;
  if (!token || res.headersSent) return;
  if (SESSION_SECRET && token.startsWith('s.')) {
    const exp = Number(token.split('.')[2]);
    if (exp - Date.now() < (SESSION_DAYS - 1) * 86400000) startSession(res, row.id);
  } else {
    res.setHeader('Set-Cookie', `lex_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * SESSION_DAYS}${SECURE}`);
  }
}
function startSession(res, userId) {
  let token;
  if (SESSION_SECRET) {
    const exp = Date.now() + SESSION_DAYS * 86400000;
    const gen = getUser(userId)?.sess_gen || 0;
    token = `s.${userId}.${exp}.${gen}.${sign(`${userId}.${exp}.${gen}`)}`;
  } else {
    token = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)').run(token, userId, now());
  }
  res.setHeader('Set-Cookie', `lex_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * SESSION_DAYS}${SECURE}`);
}

// --- auth
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase().trim());
  // the old public demo accounts can't be used once the demo is switched off
  if (user && isDemoAccount(user) && !(DEMO || DEMO_LOGINS)) return res.status(401).json({ error: 'Invalid email or password' });
  if (user?.disabled) return res.status(401).json({ error: 'This account has been removed from the firm' });
  if (user?.pass_hash?.startsWith('!')) return res.status(401).json({ error: 'This account signs in with Google — use the Google button' });
  if (user && !user.pass_hash) return res.status(401).json({ error: 'Your lawyer has set up this account — choose your password under "Set up account" to activate it' });
  if (!user || !verifyPassword(String(password || ''), user.pass_hash)) return res.status(401).json({ error: 'Invalid email or password' });
  startSession(res, user.id);
  res.json({ user: meUser(user) });
});
// a lawyer tries to join their firm before the Team Head has added them
// an associate added by their Team Head, whose seat hasn't been paid for yet
const TRIAL_OVER = 'Your free trial has ended — upgrade your plan to keep editing.';
const NO_FIRM = "You're not in a firm yet — ask your Team Head to add your email in their Team panel.";
// an associate's own account, before any firm has added them
const createAssociate = (name, email, passHash) => { const id = db.prepare("INSERT INTO users (name, email, role, title, color, pass_hash, firm_id, seat_status, created_at) VALUES (?,?,'team','Associate',?,?,NULL,'pending',?)")
  .run(String(name).trim().slice(0, 80), email, nextColor(), passHash, now()).lastInsertRowid; startTrial(id); return id; };
app.post('/api/auth/register', (req, res) => {
  const { name, email, password, company } = req.body || {};
  if (!name || !email || !password || password.length < 6) return res.status(400).json({ error: 'Name, email and a 6+ character password are required' });
  const em = String(email).toLowerCase().trim();
  const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(em);
  if (existing && !existing.pass_hash && !existing.disabled) { // added by a firm (a client, or a lawyer its Team Head added)
    // only whoever reads this inbox may claim it: email a personal set-up link instead of taking the password here
    sendSetupMail(existing, originOf(req));
    return res.status(202).json({ emailed: true, message: `This email was added by a law firm. We've sent a link to ${em} — open it to choose your password.` });
  }
  if (existing) return res.status(409).json({ error: 'An account with that email already exists' });
  // Self-registration: a client, or a new law firm (its founder becomes the Team Head).
  // Associates are added by their Team Head.
  const id = req.body?.kind === 'firm'
    ? createHead(name, em, hashPassword(password), req.body?.firmName)
    : req.body?.kind === 'associate' ? createAssociate(name, em, hashPassword(password))
    : db.prepare('INSERT INTO users (name, email, role, title, color, pass_hash, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(String(name).trim(), em, 'client', company || null, nextColor(), hashPassword(password), now()).lastInsertRowid;
  startSession(res, id);
  res.json({ user: meUser(getUser(id)) });
});
app.post('/api/auth/logout', (req, res) => {
  const token = parseCookies(req).lex_session;
  if (token && !token.startsWith('s.')) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', `lex_session=; HttpOnly; Path=/; Max-Age=0${SECURE}`);
  res.json({ ok: true });
});
app.get('/api/me', auth, (req, res) => res.json({ user: meUser(req.user) }));
// each person picks the colour that marks their typing and edits
app.patch('/api/me/color', auth, (req, res) => {
  const c = String(req.body?.color || '').toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(c)) return res.status(400).json({ error: 'Pick a colour' });
  db.prepare('UPDATE users SET color = ? WHERE id = ?').run(c, req.user.id);
  res.json({ user: meUser(getUser(req.user.id)) });
});
// the first-time tutorial: shown once per person, then never again (unless they replay it)
app.post('/api/me/tour', auth, (req, res) => {
  db.prepare('UPDATE users SET tour_done = ? WHERE id = ?').run(req.body?.done === false ? 0 : 1, req.user.id);
  res.json({ ok: true });
});
// ---------- Clients: the firm's file explorer (clients › folders › folders… › drafts) ----------
// Each client has its own space; inside it, folders can hold folders and drafts, as deep as needed.
// A draft (a matter, with its three sheets) sits in one place: a client's space, or a folder in it.
// Drafts with no client live under "No client". Lawyers make, rename and move things; only the
// Team Head deletes, and associates can't rename or move what the Team Head made.
db.exec(`CREATE TABLE IF NOT EXISTS firm_clients (firm_id INTEGER NOT NULL, client_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (firm_id, client_id))`);
db.exec(`CREATE TABLE IF NOT EXISTS folders (id INTEGER PRIMARY KEY AUTOINCREMENT, firm_id INTEGER NOT NULL, client_id INTEGER, parent_id INTEGER,
  name TEXT NOT NULL, created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
try { db.exec('ALTER TABLE drafts ADD COLUMN folder_id INTEGER'); } catch { /* already there */ }

const getFolder = (id) => db.prepare('SELECT * FROM folders WHERE id = ?').get(Number(id));
// a client this firm actually works with (added in Clients, on one of its cases, or shared into one)
const firmClient = (firmId, cid) => (cid ? db.prepare(`SELECT * FROM users WHERE id = ? AND role = 'client' AND (
    id IN (SELECT client_id FROM firm_clients WHERE firm_id = ?) OR id IN (SELECT client_id FROM drafts WHERE firm_id = ?)
    OR email IN (SELECT a.email FROM matter_access a JOIN drafts d ON d.id = a.draft_id WHERE d.firm_id = ?))`).get(Number(cid), firmId, firmId, firmId) : null);
// another folder already called this, in the same place?
const folderNameTaken = (firmId, clientId, parentId, name, exceptId = 0) => db.prepare('SELECT name FROM folders WHERE firm_id = ? AND client_id IS ? AND parent_id IS ? AND id != ?')
  .all(firmId, clientId, parentId, exceptId).some((x) => x.name.toLowerCase() === String(name).toLowerCase());
// a case moving away from a client: that client no longer sees it (unless they're the new client)
function changeClient(draftId, oldCid, newCid, byId) {
  if (oldCid && oldCid !== newCid) {
    const old = getUser(oldCid);
    if (old) {
      db.prepare('DELETE FROM matter_access WHERE draft_id = ? AND email = ?').run(draftId, old.email);
      db.prepare('DELETE FROM share_links WHERE draft_id = ? AND email = ?').run(draftId, old.email); // their old email links stop working
    }
  }
  if (newCid && newCid !== oldCid) grantAccess(draftId, getUser(newCid).email, byId);
}
const folderOk = (f, user) => f && f.firm_id === user.firm_id;
// every folder inside this one, at any depth (and this one)
function folderTree(id) {
  const out = [id];
  for (let i = 0; i < out.length; i++) for (const c of db.prepare('SELECT id FROM folders WHERE parent_id = ?').all(out[i])) out.push(c.id);
  return out;
}

app.get('/api/explorer', auth, teamOnly, (req, res) => {
  const fid = req.user.firm_id;
  if (!fid) return res.json({ clients: [], folders: [], drafts: [] }); // not in a firm yet: nothing to show (and no query with an empty firm)
  const drafts = db.prepare(`SELECT d.id, d.title, d.matter_no, d.status, d.client_id, d.folder_id, d.created_by, d.updated_at, d.created_at, d.sample,
      u.name AS creator, (SELECT COUNT(*) FROM drafts x WHERE x.parent_id = d.id) AS docs
    FROM drafts d LEFT JOIN users u ON u.id = d.created_by WHERE d.firm_id = ? AND d.parent_id IS NULL ORDER BY d.updated_at DESC`).all(fid);
  const clients = db.prepare(`SELECT id, name, email, title, color, pass_hash != '' AND pass_hash != '!sample' AS active, created_at FROM users WHERE role = 'client' AND (
      id IN (SELECT client_id FROM firm_clients WHERE firm_id = ?) OR id IN (SELECT client_id FROM drafts WHERE firm_id = ? AND client_id IS NOT NULL)) ORDER BY name COLLATE NOCASE`).all(fid, fid)
    .map((c) => ({ ...c, email: /\.invalid$/i.test(c.email) ? '' : c.email }));
  const folders = db.prepare('SELECT f.*, u.name AS creator FROM folders f LEFT JOIN users u ON u.id = f.created_by WHERE f.firm_id = ? ORDER BY f.name COLLATE NOCASE').all(fid);
  const heads = new Set(db.prepare('SELECT id FROM users WHERE firm_id = ? AND head = 1').all(fid).map((x) => x.id));
  res.json({
    clients,
    folders: folders.map((f) => ({ id: f.id, clientId: f.client_id, parentId: f.parent_id, name: f.name, creator: f.creator, headMade: heads.has(f.created_by), updatedAt: f.updated_at })),
    drafts: drafts.map((d) => ({ id: d.id, title: d.title, matterNo: d.matter_no, status: d.status, clientId: d.client_id, folderId: d.folder_id, creator: d.creator,
      headMade: heads.has(d.created_by), docs: d.docs, updatedAt: d.updated_at, sample: !!d.sample })),
  });
});

// a new client, straight into the explorer (no draft needed yet); email optional
app.post('/api/clients', auth, teamOnly, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: "Enter the client's name" });
  if (isDemoFirm(req.user.firm_id)) return res.status(403).json({ error: 'This is the shared demo firm — sign up your own firm to add real clients.' });
  let email = String(req.body?.email || '').toLowerCase().trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'That email doesn’t look right' });
  let client = email ? userByEmail(email) : null;
  if (client && client.role !== 'client') return res.status(409).json({ error: 'That email belongs to a lawyer on Zoit' });
  if (!client) {
    if (!email) email = `client-${req.user.firm_id}-${crypto.randomBytes(5).toString('hex')}@zoit.invalid`; // no email yet: never mailed
    const id = db.prepare('INSERT INTO users (name, email, role, title, color, pass_hash, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(name, email, 'client', String(req.body?.company || '').trim().slice(0, 120) || null, nextColor(), '', now()).lastInsertRowid;
    client = getUser(id);
  }
  db.prepare('INSERT OR IGNORE INTO firm_clients (firm_id, client_id, created_at) VALUES (?,?,?)').run(req.user.firm_id, client.id, now());
  res.json({ client: { id: client.id, name: client.name, title: client.title } });
});

// folders: make, rename, move, delete
app.post('/api/folders', auth, teamOnly, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Give the folder a name' });
  const parent = req.body?.parentId ? getFolder(req.body.parentId) : null;
  if (req.body?.parentId && !folderOk(parent, req.user)) return res.status(404).json({ error: 'Folder not found' });
  const clientId = parent ? parent.client_id : (req.body?.clientId ? Number(req.body.clientId) : null);
  if (!parent && clientId && !firmClient(req.user.firm_id, clientId)) return res.status(400).json({ error: 'Unknown client' });
  if (folderNameTaken(req.user.firm_id, clientId, parent?.id ?? null, name)) return res.status(409).json({ error: 'There is already a folder with that name here' });
  const t = now();
  const id = db.prepare('INSERT INTO folders (firm_id, client_id, parent_id, name, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(req.user.firm_id, clientId, parent?.id ?? null, name, req.user.id, t, t).lastInsertRowid;
  if (clientId) db.prepare('INSERT OR IGNORE INTO firm_clients (firm_id, client_id, created_at) VALUES (?,?,?)').run(req.user.firm_id, clientId, t);
  res.json({ folder: { id, name } });
});
app.patch('/api/folders/:id', auth, teamOnly, (req, res) => {
  const f = getFolder(req.params.id);
  if (!folderOk(f, req.user)) return res.status(404).json({ error: 'Folder not found' });
  if (lockedForAssociate(req.user, f)) return res.status(403).json({ error: HEAD_ITEM });
  const b = req.body || {};
  if ('name' in b) {
    const name = String(b.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Give the folder a name' });
    if (folderNameTaken(req.user.firm_id, f.client_id, f.parent_id, name, f.id)) return res.status(409).json({ error: 'There is already a folder with that name here' });
    db.prepare('UPDATE folders SET name = ?, updated_at = ? WHERE id = ?').run(name, now(), f.id);
    f.name = name;
  }
  if ('parentId' in b || 'clientId' in b) { // move: into another folder, or to the top of a client's space
    const parent = b.parentId ? getFolder(b.parentId) : null;
    if (b.parentId && !folderOk(parent, req.user)) return res.status(404).json({ error: 'Folder not found' });
    if (parent && folderTree(f.id).includes(parent.id)) return res.status(400).json({ error: 'A folder can’t go inside itself' });
    const clientId = parent ? parent.client_id : (b.clientId ? Number(b.clientId) : null);
    if (!parent && clientId && !firmClient(req.user.firm_id, clientId)) return res.status(400).json({ error: 'Unknown client' });
    if (folderNameTaken(req.user.firm_id, clientId, parent?.id ?? null, f.name, f.id)) return res.status(409).json({ error: 'There is already a folder with that name there' });
    // everything inside moves with it to the same client (checked above, so these updates can't fail half-way)
    const ids = folderTree(f.id), ph = ids.map(() => '?').join(',');
    const inside = db.prepare(`SELECT id, client_id FROM drafts WHERE folder_id IN (${ph}) AND parent_id IS NULL`).all(...ids);
    try {
      db.prepare('UPDATE folders SET parent_id = ?, client_id = ?, updated_at = ? WHERE id = ?').run(parent?.id ?? null, clientId, now(), f.id);
      db.prepare(`UPDATE folders SET client_id = ? WHERE id IN (${ph})`).run(clientId, ...ids);
      db.prepare(`UPDATE drafts SET client_id = ? WHERE folder_id IN (${ph}) AND parent_id IS NULL`).run(clientId, ...ids);
    } catch (err) { console.warn('folder move:', err.message); return res.status(400).json({ error: 'That move isn’t possible' }); }
    for (const d of inside) changeClient(d.id, d.client_id, clientId, req.user.id);
  }
  res.json({ ok: true });
});
// delete a folder and everything in it — the Team Head only, for good
app.delete('/api/folders/:id', auth, headOnly, (req, res) => {
  const f = getFolder(req.params.id);
  if (!folderOk(f, req.user)) return res.status(404).json({ error: 'Folder not found' });
  const ids = folderTree(f.id), ph = ids.map(() => '?').join(',');
  const matters = db.prepare(`SELECT id FROM drafts WHERE folder_id IN (${ph}) AND parent_id IS NULL`).all(...ids);
  for (const m of matters) for (const x of matterDocs(m.id)) { broadcast(x.id, 'deleted', { by: req.user.name }); db.prepare('DELETE FROM drafts WHERE id = ?').run(x.id); }
  db.prepare(`DELETE FROM folders WHERE id IN (${ph})`).run(...ids);
  res.json({ ok: true, drafts: matters.length, folders: ids.length });
});

app.get('/api/clients', auth, teamOnly, (req, res) => {
  // only this firm's clients: people on its matters, or shared into them
  res.json({ clients: db.prepare(`SELECT id, name, email, title, color, pass_hash != '' AS active FROM users u WHERE role = 'client' AND pass_hash != '!sample' AND (
      id IN (SELECT client_id FROM drafts WHERE firm_id = ?)
      OR id IN (SELECT client_id FROM firm_clients WHERE firm_id = ?)
      OR email IN (SELECT a.email FROM matter_access a JOIN drafts d ON d.id = a.draft_id WHERE d.firm_id = ?)) ORDER BY name`).all(req.user.firm_id, req.user.firm_id, req.user.firm_id)
    .map((c) => ({ ...c, email: /\.invalid$/i.test(c.email) ? '' : c.email })) });
});

// --- drafts
app.get('/api/drafts', auth, (req, res) => {
  const base = 'SELECT d.*, c.name AS client_name FROM drafts d LEFT JOIN users c ON c.id = d.client_id';
  const own = 'd.created_by = ? OR d.client_id = ? OR EXISTS (SELECT 1 FROM matter_access a WHERE a.draft_id = d.id AND a.email = ?)';
  const me = [req.user.id, req.user.id, String(req.user.email).toLowerCase()];
  if (req.user.role === 'team' && !req.user.firm_id) return res.json({ drafts: [] }); // not in a firm yet
  const rows = req.user.role === 'team' // the whole team shares the firm's matters
    ? db.prepare(`${base} WHERE d.parent_id IS NULL AND d.firm_id = ? ORDER BY d.updated_at DESC`).all(req.user.firm_id)
    : db.prepare(`${base} WHERE d.parent_id IS NULL AND (${own}) ORDER BY d.updated_at DESC`).all(...me);
  res.json({ drafts: rows });
});

// Open a new matter. The client can be an existing one, or a brand-new client added right here:
// they get an invited account and choose their own password the first time they sign up with that email.
app.post('/api/drafts', auth, teamOnly, (req, res) => {
  const { title, clientId, newClient, counterparty, contentHtml, sourceName, page, matterDate, folderId } = req.body || {};
  const folder = folderId ? getFolder(folderId) : null;
  if (folderId && !folderOk(folder, req.user)) return res.status(404).json({ error: 'Folder not found' });
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Case title is required' });
  let cid = folder ? folder.client_id : clientId ? Number(clientId) : null; // in a folder: that folder's client
  if (cid && !folder && !firmClient(req.user.firm_id, cid)) return res.status(400).json({ error: 'Unknown client' });
  if (newClient?.name?.trim() && isDemoFirm(req.user.firm_id)) return res.status(403).json({ error: 'This is the shared demo firm — sign up your own firm (free) to invite real people.' });
  if (newClient?.name?.trim()) {
    const email = String(newClient.email || '').toLowerCase().trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'A valid email is needed for the new client' });
    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (existing && existing.role !== 'client') return res.status(409).json({ error: 'That email belongs to a member of the firm' });
    cid = existing ? existing.id : db.prepare('INSERT INTO users (name, email, role, title, color, pass_hash, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(String(newClient.name).trim(), email, 'client', String(newClient.company || '').trim() || null, nextColor(), '', now()).lastInsertRowid;
  }
  const t = now();
  const count = mattersUsed(req.user.firm_id);
  const matterNo = `LD-${new Date().getFullYear()}-${String(140 + count + 1).padStart(4, '0')}`;
  const setup = cleanPage(page);
  const md = /^\d{4}-\d{2}-\d{2}$/.test(String(matterDate || '')) ? matterDate : null;
  const id = db.prepare('INSERT INTO drafts (title, matter_no, client_id, counterparty, page_setup, matter_date, status, created_by, firm_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(String(title).trim(), matterNo, cid, String(counterparty || '').trim() || null, setup ? JSON.stringify(setup) : null, md, 'drafting', req.user.id, req.user.firm_id, t, t).lastInsertRowid;
  if (folder) db.prepare('UPDATE drafts SET folder_id = ? WHERE id = ?').run(folder.id, id);
  if (cid) db.prepare('INSERT OR IGNORE INTO firm_clients (firm_id, client_id, created_at) VALUES (?,?,?)').run(req.user.firm_id, cid, t);
  const imported = contentHtml && clean(contentHtml).replace(/<[^>]+>/g, '').trim() ? clean(contentHtml) : null;
  const cl = cid ? getUser(cid) : null;
  const tpl = TEMPLATES.some((x) => x.id === req.body?.template) ? req.body.template : 'blank';
  const body = imported || templateHtml(tpl, { title, client: cl?.name, company: cl?.title, counterparty, lawyer: req.user.name });
  if (cl) grantAccess(id, cl.email, req.user.id);
  const note = imported ? `Imported ${String(sourceName || 'document').slice(0, 100)}` : `New ${TEMPLATES.find((x) => x.id === tpl).name.toLowerCase()}`;
  for (const lane of LANES) initLane(id, lane, body, req.user, note);
  logActivity(id, 'final', 'opened the case', req.user.id);
  res.json({ draft: db.prepare('SELECT * FROM drafts WHERE id = ?').get(id) });
});

// Turn a dropped Word (.docx) or PDF file into editable, sanitised HTML.
function pdfTextToHtml(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim());
  const longest = Math.max(40, ...lines.map((l) => l.length));
  const out = [];
  let buf = [];
  const flush = () => { if (buf.length) out.push(`<p style="text-align: justify">${esc(buf.join(' ').replace(/\s+/g, ' '))}</p>`); buf = []; };
  for (const l of lines) {
    if (!l) { flush(); continue; }
    if (l.length < 90 && /[A-Z]{3}/.test(l) && l === l.toUpperCase()) { flush(); out.push(`<h3>${esc(l)}</h3>`); continue; }
    buf.push(l);
    if (/[.:;!?)"”]$/.test(l) && l.length < longest * 0.8) flush(); // a short line ending a sentence ends the paragraph
  }
  flush();
  return out.join('').replace(/^<h3>(.*?)<\/h3>/, '<h1 style="text-align: center">$1</h1>');
}
app.post('/api/convert', auth, express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  let name = 'document';
  try { name = decodeURIComponent(req.get('x-filename') || 'document'); } catch { name = String(req.get('x-filename') || 'document'); }
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'The file was empty' });
  const isPdf = buf.subarray(0, 4).toString() === '%PDF';
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  try {
    let html, page = null;
    if (isPdf) html = pdfTextToHtml((await pdfParse(buf)).text);
    else if (isZip) {
      try { ({ html, page } = await docxToHtml(buf)); } // faithful: fonts, sizes, spacing, lists, tables, page breaks, page size
      catch (err) { console.warn('docx import fell back to mammoth:', err.message); html = (await mammoth.convertToHtml({ buffer: buf })).value; }
    }
    else if (/\.txt$/i.test(name)) html = textToHtml(buf.toString('utf8'));
    else return res.status(415).json({ error: 'Only Word (.docx) and PDF files can be imported. Save older .doc files as .docx first.' });
    html = clean(html);
    if (!html.replace(/<[^>]+>/g, '').trim()) return res.status(422).json({ error: 'No readable text in that file (a scanned PDF needs OCR first)' });
    res.json({ html, name, page: cleanPage(page) });
  } catch (err) {
    console.error('import failed', err.message);
    res.status(422).json({ error: 'That file could not be read' });
  }
});

// the documents in a matter, in the order they were made (the matter's own document first)
const docName = (d) => d.doc_name || (d.parent_id ? d.title : 'Main draft');
function matterDocs(rootId) {
  return db.prepare('SELECT id, title, doc_name, parent_id, folder, created_by, updated_at FROM drafts WHERE id = ? OR parent_id = ? ORDER BY (parent_id IS NOT NULL), id').all(rootId, rootId)
    .map((x) => ({ id: x.id, name: docName(x), folder: x.folder || null, main: !x.parent_id, headMade: headMade(x), updated_at: x.updated_at }));
}
// a matter's folders: the ones made on purpose (even if still empty) plus any its documents are in
function matterFolders(m) {
  let saved = [];
  try { saved = JSON.parse(m.folders || '[]'); } catch { /* none */ }
  const used = matterDocs(m.id).map((x) => x.folder).filter(Boolean);
  return [...new Set([...saved, ...used])];
}
app.get('/api/drafts/:id', auth, loadDraft, (req, res) => {
  const d = req.draft, m = rootOf(d);
  const lanes = {};
  for (const lane of LANES) if (canSeeLane(req.user, lane)) lanes[lane] = laneInfo(req.user, d, lane);
  const visible = req.user.role === 'team' ? LANES : ['client', 'final'];
  const ph = visible.map(() => '?').join(',');
  const comments = db.prepare(`SELECT c.id, c.lane, c.body, c.quote, c.created_at, c.author_id, u.name AS author, u.role AS author_role, u.color AS author_color
                               FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.draft_id = ? AND c.lane IN (${ph}) ORDER BY c.id`).all(d.id, ...visible);
  const activity = db.prepare(`SELECT a.lane, a.action, a.created_at, u.name AS author FROM activity a LEFT JOIN users u ON u.id = a.author_id
                               WHERE a.draft_id = ? AND (a.lane IS NULL OR a.lane IN (${ph})) ORDER BY a.id DESC LIMIT 40`).all(d.id, ...visible);
  // people this viewer may know about: the firm's team plus this matter's client
  // a client sees who the lawyers are (names and colours), never their emails or permissions
  const people = db.prepare("SELECT * FROM users WHERE (role = 'team' AND firm_id = ?) OR id = ?").all(m.firm_id ?? -1, m.client_id ?? -1).map(publicUser)
    .map((p) => (req.user.role === 'team' || p.id === req.user.id ? p : { id: p.id, name: p.name, role: p.role, title: p.title, color: p.color, head: p.head }));
  const head = people.find((p) => p.head) || null;
  // open associate requests are internal to the firm
  const requests = req.user.role !== 'team' ? [] : db.prepare(`SELECT r.id, r.kind, r.content, r.created_at, r.requested_by, u.name AS requester, u.color AS requester_color
    FROM requests r JOIN users u ON u.id = r.requested_by WHERE r.draft_id = ? AND r.status = 'pending' ORDER BY r.id`).all(d.id);
  // the matter's details, with this document's own id, name, folder and page set-up
  const draft = { ...m, id: d.id, matterId: m.id, tracking: req.user.role === 'team' ? m.tracking : undefined, docName: docName(d), folder: d.folder || null, headMade: headMade(m), page: pageOf(d), client: m.client_id ? publicUser(getUser(m.client_id)) : null };
  res.json({ draft, documents: matterDocs(m.id), folders: matterFolders(m), lanes, comments, activity, people, head, requests, presence: presenceFor(d.id, req.user) });
});

app.patch('/api/drafts/:id', auth, loadDraft, (req, res) => {
  const { status, title } = req.body || {};
  const doc = req.draft, d = rootOf(doc); // matter details live on the matter itself
  const b = req.body || {};
  if (('docName' in b || 'folder' in b) && lockedForAssociate(req.user, doc)) return res.status(403).json({ error: HEAD_ITEM });
  if (['title', 'counterparty', 'clientId', 'matterDate', 'status'].some((k) => k in b) && lockedForAssociate(req.user, d)) return res.status(403).json({ error: HEAD_ITEM });
  // a document's own name and folder
  if (req.user.role === 'team' && ('docName' in (req.body || {}) || 'folder' in (req.body || {}))) {
    if ('docName' in req.body) {
      const n = String(req.body.docName || '').trim().slice(0, 120);
      if (!n) return res.status(400).json({ error: 'The document needs a name' });
      db.prepare('UPDATE drafts SET doc_name = ? WHERE id = ?').run(n, doc.id);
    }
    if ('folder' in req.body) db.prepare('UPDATE drafts SET folder = ? WHERE id = ?').run(String(req.body.folder || '').trim().slice(0, 80) || null, doc.id);
  }
  if (('folderId' in b || 'moveClientId' in b) && req.user.role === 'team' && !doc.parent_id) {
    if (lockedForAssociate(req.user, d)) return res.status(403).json({ error: HEAD_ITEM });
    const folder = b.folderId ? getFolder(b.folderId) : null;
    if (b.folderId && !folderOk(folder, req.user)) return res.status(404).json({ error: 'Folder not found' });
    const cid = folder ? folder.client_id : (b.moveClientId ? Number(b.moveClientId) : null);
    if (cid && !folder && !firmClient(req.user.firm_id, cid)) return res.status(400).json({ error: 'Unknown client' });
    db.prepare('UPDATE drafts SET folder_id = ?, client_id = ?, updated_at = ? WHERE id = ?').run(folder?.id ?? null, cid, now(), d.id);
    changeClient(d.id, d.client_id, cid, req.user.id);
    d.client_id = cid;
  }
  // page size, orientation and margins (Page Setup and the ruler): this document's own
  if ('page' in b && req.user.role === 'team') {
    if (lockedForAssociate(req.user, doc)) return res.status(403).json({ error: HEAD_ITEM });
    const page = cleanPage(b.page);
    if (!page) return res.status(400).json({ error: 'Those margins leave no room for text' });
    db.prepare('UPDATE drafts SET page_setup = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(page), now(), doc.id);
  }
  if ('matterDate' in (req.body || {}) && req.user.role === 'team') {
    const md = String(req.body.matterDate || '');
    if (md && !/^\d{4}-\d{2}-\d{2}$/.test(md)) return res.status(400).json({ error: 'Invalid date' });
    db.prepare('UPDATE drafts SET matter_date = ?, updated_at = ? WHERE id = ?').run(md || null, now(), d.id);
    logActivity(d.id, null, md ? `set the case date to ${md}` : 'cleared the case date', req.user.id);
  }
  if (status) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
    if (req.user.role !== 'team' && !(status === 'approved' && !['approved', 'executed'].includes(d.status)))
      return res.status(403).json({ error: 'Not permitted' });
    db.prepare('UPDATE drafts SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), d.id);
    logActivity(d.id, null, `set the status to ${status.replace('_', ' ')}`, req.user.id);
  }
  if (req.user.role === 'team') {
    if (title !== undefined) {
      const t = String(title).trim().slice(0, 200);
      if (!t) return res.status(400).json({ error: 'The case needs a name' });
      if (t !== d.title) { db.prepare('UPDATE drafts SET title = ? WHERE id = ?').run(t, d.id); logActivity(d.id, null, `renamed the case to "${t}"`, req.user.id); }
    }
    if ('counterparty' in (req.body || {})) {
      db.prepare('UPDATE drafts SET counterparty = ? WHERE id = ?').run(String(req.body.counterparty || '').trim().slice(0, 200) || null, d.id);
    }
    if ('clientId' in (req.body || {})) {
      const cid = req.body.clientId ? Number(req.body.clientId) : null;
      const cl = cid ? firmClient(req.user.firm_id, cid) : null;
      if (cid && !cl) return res.status(400).json({ error: 'Unknown client' });
      db.prepare('UPDATE drafts SET client_id = ? WHERE id = ?').run(cl ? cl.id : null, d.id);
      changeClient(d.id, d.client_id, cl ? cl.id : null, req.user.id); // the new client can see the case; the old one no longer
      logActivity(d.id, null, cl ? `set the client to ${cl.name}` : 'removed the client', req.user.id);
    }
    db.prepare('UPDATE drafts SET updated_at = ? WHERE id = ?').run(now(), d.id);
  }
  for (const x of matterDocs(d.id)) broadcast(x.id, 'draft', { by: req.user.name });
  res.json({ ok: true });
});

// Deleting a matter removes everything in it: only the Team Head can do it — never associates or clients.
app.delete('/api/drafts/:id', auth, headOnly, loadDraft, (req, res) => {
  // a document inside a matter goes on its own; the matter takes all its documents with it
  const ids = req.draft.parent_id ? [req.draft.id] : matterDocs(req.draft.id).map((x) => x.id);
  for (const id of ids) broadcast(id, 'deleted', { by: req.user.name, doc: !!req.draft.parent_id });
  for (const id of ids) db.prepare('DELETE FROM drafts WHERE id = ?').run(id);
  res.json({ ok: true });
});

// --- lanes
app.put('/api/drafts/:id/lanes/:lane', auth, loadDraft, laneParam, (req, res) => {
  const { lane } = req.params;
  if (!canEditLane(req.user, req.draft, lane)) return res.status(403).json({ error: 'You cannot edit this draft' });
  const prev = latest(req.draft.id, lane);
  let content = clean(req.body?.content ?? '');
  // someone else saved since this person loaded the sheet: fold their changes in rather than undo them
  const base = typeof req.body?.base === 'string' ? clean(req.body.base) : null;
  let merged = false;
  if (base !== null && prev && prev.content !== base && prev.content !== content) { content = clean(merge3(base, content, prev.content)); merged = true; }
  // a note marks a deliberate step (e.g. "Imported Lease.docx") as its own version
  const note = req.body?.note ? String(req.body.note).slice(0, 140) : null;
  // page size & margins (e.g. from an imported Word file) are the firm's to set, not the client's
  const setup = req.user.role === 'team' && !lockedForAssociate(req.user, req.draft) ? cleanPage(req.body?.page) : null;
  if (setup) { db.prepare('UPDATE drafts SET page_setup = ? WHERE id = ?').run(JSON.stringify(setup), req.draft.id); broadcast(req.draft.id, 'draft', { by: req.user.name, kind: 'page' }); }
  if (!(prev && prev.content === content)) {
    saveLane(req.draft.id, lane, content, req.user, note, !!note, trackingOn(req.draft.id, lane));
    if (note) logActivity(req.draft.id, lane, note.charAt(0).toLowerCase() + note.slice(1), req.user.id);
    else if (!prev || prev.author_id !== req.user.id || now() - prev.updated_at > 120000) logActivity(req.draft.id, lane, `edited the ${lane} draft`, req.user.id);
    laneChanged(req.draft.id, lane, req.user);
  }
  res.json({ lane: laneInfo(req.user, req.draft, lane), merged });
});

// Team Head confirms or rejects pending changes: one hunk, or all of them
app.post('/api/drafts/:id/lanes/:lane/changes', auth, confirmerOnly, loadDraft, laneParam, (req, res) => {
  const { lane } = req.params;
  const { action, hunk, rev } = req.body || {};
  if (!['accept', 'reject'].includes(action)) return res.status(400).json({ error: 'action must be accept or reject' });
  const { stream, rev: cur } = getState(req.draft.id, lane);
  if (rev !== undefined && rev !== cur) return res.status(409).json({ error: 'The draft changed — refreshed, please try again' });
  const target = hunk === 'all' ? 'all' : Number(hunk);
  const { ids } = hunkIds(stream);
  const authors = [...new Set(stream.filter((_, i) => (target === 'all' ? ids[i] >= 0 : ids[i] === target)).map((t) => t.a || t.d))];
  if (!authors.length) return res.status(404).json({ error: 'No such change' });
  // a confirmed client change also goes into the team and clean drafts
  const carried = action === 'accept' && lane === 'client' ? carryClientChanges(req.draft.id, stream, target, req.user) : null;
  const next = resolveHunks(stream, target, action === 'accept');
  putState(req.draft.id, lane, next);
  const names = authors.map((id) => getUser(id)?.name).filter(Boolean).join(', ');
  const what = target === 'all' ? 'all changes' : 'a change';
  if (action === 'reject') recordVersion(req.draft.id, lane, workingText(next), req.user.id, `Rejected ${what} by ${names}`, true);
  else db.prepare('UPDATE drafts SET updated_at = ? WHERE id = ?').run(now(), req.draft.id);
  logActivity(req.draft.id, lane, `${action === 'accept' ? 'confirmed' : 'rejected'} ${what} by ${names}`, req.user.id);
  laneChanged(req.draft.id, lane, req.user, action);
  res.json({ lane: laneInfo(req.user, req.draft, lane), carried });
});

// Upload the team draft to the clean draft. Only ever runs as the Team Head.
// everyone outside the firm who may see the matter
function matterClients(docId) {
  const d = rootOf(db.prepare('SELECT * FROM drafts WHERE id = ?').get(docId));
  const emails = new Set(db.prepare('SELECT email FROM matter_access WHERE draft_id = ?').all(d?.id ?? -1).map((r) => r.email));
  if (d?.client_id) emails.add(getUser(d.client_id)?.email);
  return [...emails].filter(Boolean).map((e) => db.prepare('SELECT * FROM users WHERE email = ?').get(e) || { email: e, role: 'client' })
    .filter((u) => u.role !== 'team');
}
function notifyCleanDraft(draftId, head, origin) {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
  if (isDemoFirm(d?.firm_id)) return; // the public demo firm never sends real email
  for (const c of matterClients(draftId)) {
    const link = makeShareLink(draftId, c.email, head.id, origin);
    sendMail({
      to: c.email,
      subject: `Clean draft updated — ${d.title}`,
      heading: 'Your clean draft has been updated',
      lines: [`Dear ${c.name || 'client'},`, `${head.name} has updated the clean draft of "${d.title}" (${d.matter_no}).`, 'Use the button below to read it. The link is personal to you.'],
      button: 'Open the clean draft', url: link,
      footer: 'Sent by Zoit. If you were not expecting this email, you can ignore it.',
    });
  }
}
function uploadToClean(draftId, content, head, note, origin) {
  saveLane(draftId, 'final', content, head, note, true);
  // any open "please upload" requests are now answered
  db.prepare("UPDATE requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE draft_id = ? AND status = 'pending'").run(head.id, now(), draftId);
  logActivity(draftId, 'final', 'uploaded the team draft to the clean draft', head.id);
  notifyCleanDraft(draftId, head, origin);
  laneChanged(draftId, 'final', head, 'promote');
}

// The clean draft is always uploaded from the team draft: directly by the Team Head,
// as a request (approved later by the Head) for anyone else on the team.
app.post('/api/drafts/:id/promote', auth, teamOnly, loadDraft, (req, res) => {
  const content = stripTeamNotes(latest(req.draft.id, 'team').content);
  if (!canUploadClean(req.user)) {
    upsertRequest(req.draft.id, 'promote-team', content, req.user.id);
    logActivity(req.draft.id, 'team', `asked to ${REQUEST_WORDS['promote-team']}`, req.user.id);
    broadcast(req.draft.id, 'draft', { by: req.user.name, kind: 'request' });
    return res.status(202).json({ requested: true });
  }
  uploadToClean(req.draft.id, content, req.user, 'Uploaded from the team draft', originOf(req));
  res.json({ ok: true });
});

// Send the team draft to the client draft (team-only remarks stripped), so the client sees the
// firm's edited version. Same right as uploading to the clean draft: the Head, or associates allowed to.
app.post('/api/drafts/:id/to-client', auth, teamOnly, loadDraft, (req, res) => {
  if (!canUploadClean(req.user)) return res.status(403).json({ error: 'Only the Team Head (or someone they allow) can send the team draft to the client' });
  const content = stripTeamNotes(latest(req.draft.id, 'team').content);
  saveLane(req.draft.id, 'client', content, req.user, 'Sent from the team draft', true);
  logActivity(req.draft.id, 'client', 'sent the team draft to the client draft', req.user.id);
  laneChanged(req.draft.id, 'client', req.user, 'promote');
  res.json({ ok: true });
});

// Team Head approves or declines an associate's request; the requester (or Head) may withdraw it
app.post('/api/drafts/:id/requests/:rid', auth, teamOnly, loadDraft, (req, res) => {
  const r = db.prepare("SELECT * FROM requests WHERE id = ? AND draft_id = ? AND status = 'pending'").get(Number(req.params.rid), req.draft.id);
  if (!r) return res.status(404).json({ error: 'That request is no longer open' });
  const decision = req.body?.decision;
  const requester = getUser(r.requested_by);
  if (decision === 'withdraw') {
    if (r.requested_by !== req.user.id && !req.user.head) return res.status(403).json({ error: 'Not your request' });
  } else {
    if (!canUploadClean(req.user)) return res.status(403).json({ error: 'Only the Team Head (or an associate they allow) can approve uploads' });
    if (!['approve', 'decline'].includes(decision)) return res.status(400).json({ error: 'decision must be approve, decline or withdraw' });
  }
  const status = { approve: 'approved', decline: 'declined', withdraw: 'withdrawn' }[decision];
  db.prepare('UPDATE requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, req.user.id, now(), r.id);
  if (decision === 'approve') uploadToClean(req.draft.id, r.content, req.user, `Uploaded at ${requester.name}'s request`, originOf(req));
  logActivity(req.draft.id, 'team', decision === 'withdraw' ? `withdrew a request to ${REQUEST_WORDS[r.kind]}`
    : `${status} ${requester.name}'s request to ${REQUEST_WORDS[r.kind]}`, req.user.id);
  broadcast(req.draft.id, 'draft', { by: req.user.name, kind: status });
  res.json({ ok: true, status });
});

app.get('/api/drafts/:id/history/:lane', auth, loadDraft, laneParam, (req, res) => {
  const rows = db.prepare(`SELECT v.id, v.content, v.note, v.created_at, v.updated_at, u.name AS author, u.color AS author_color FROM versions v
                           LEFT JOIN users u ON u.id = v.author_id WHERE v.draft_id = ? AND v.lane = ? ORDER BY v.id DESC LIMIT 50`).all(req.draft.id, req.params.lane);
  res.json({ versions: rows });
});

app.post('/api/drafts/:id/history/:lane/:versionId/restore', auth, loadDraft, laneParam, (req, res) => {
  const { lane } = req.params;
  if (!canEditLane(req.user, req.draft, lane) && !(lane === 'final' && canUploadClean(req.user))) return res.status(403).json({ error: 'Not permitted' });
  const old = db.prepare('SELECT * FROM versions WHERE id = ? AND draft_id = ? AND lane = ?').get(Number(req.params.versionId), req.draft.id, lane);
  if (!old) return res.status(404).json({ error: 'Version not found' });
  saveLane(req.draft.id, lane, old.content, req.user, `Restored version #${old.id}`, true);
  logActivity(req.draft.id, lane, `restored an earlier ${lane} version`, req.user.id);
  laneChanged(req.draft.id, lane, req.user, 'restore');
  res.json({ lane: laneInfo(req.user, req.draft, lane) });
});

// --- comments
app.post('/api/drafts/:id/comments', auth, loadDraft, (req, res) => {
  const { lane, body } = req.body || {};
  if (!LANES.includes(lane) || !canSeeLane(req.user, lane)) return res.status(400).json({ error: 'Unknown lane' });
  if (!body || !String(body).trim()) return res.status(400).json({ error: 'Comment is empty' });
  const quote = req.body?.quote ? String(req.body.quote).replace(/\s+/g, ' ').trim().slice(0, 300) || null : null;
  const t = now();
  const id = db.prepare('INSERT INTO comments (draft_id, lane, body, quote, author_id, created_at) VALUES (?,?,?,?,?,?)')
    .run(req.draft.id, lane, String(body).trim(), quote, req.user.id, t).lastInsertRowid;
  const comment = { id, lane, body: String(body).trim(), quote, created_at: t, author_id: req.user.id, author: req.user.name, author_role: req.user.role, author_color: req.user.color };
  broadcast(req.draft.id, 'comment', { comment }, { lane });
  res.json({ comment });
});

// Delete a remark: its author can, and so can the Team Head
app.delete('/api/drafts/:id/comments/:cid', auth, loadDraft, (req, res) => {
  const c = db.prepare('SELECT * FROM comments WHERE id = ? AND draft_id = ?').get(Number(req.params.cid), req.draft.id);
  if (!c || !canSeeLane(req.user, c.lane)) return res.status(404).json({ error: 'Remark not found' });
  if (c.author_id !== req.user.id && !req.user.head) return res.status(403).json({ error: 'Only the author or the Team Head can delete this remark' });
  db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
  broadcast(req.draft.id, 'comment-deleted', { id: c.id, by: req.user.name }, { lane: c.lane });
  res.json({ ok: true });
});

// --- live: who's in this matter, which sheet and paragraph they're on, whether they're typing,
// and the latest version of each sheet. Every open page checks in every couple of seconds. It's kept
// in the database (not in one server's memory) so it works however many servers are running.
db.exec('CREATE TABLE IF NOT EXISTS live (draft_id INTEGER NOT NULL, user_id INTEGER NOT NULL, lane TEXT, para INTEGER, typing_at INTEGER, seen_at INTEGER NOT NULL, PRIMARY KEY (draft_id, user_id))');
app.post('/api/drafts/:id/live', auth, loadDraft, (req, res) => {
  const d = req.draft, t = now(), b = req.body || {};
  const lane = LANES.includes(b.lane) && canSeeLane(req.user, b.lane) ? b.lane : null;
  const para = lane && Number.isInteger(b.para) && b.para >= 0 ? b.para : null;
  db.prepare(`INSERT INTO live (draft_id, user_id, lane, para, typing_at, seen_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(draft_id, user_id) DO UPDATE SET lane = excluded.lane, para = excluded.para, typing_at = excluded.typing_at, seen_at = excluded.seen_at`)
    .run(d.id, req.user.id, lane, para, b.typing ? t : null, t);
  // only what this viewer may know: a client never learns who is in the team draft
  const people = db.prepare('SELECT l.lane, l.para, l.typing_at, u.* FROM live l JOIN users u ON u.id = l.user_id WHERE l.draft_id = ? AND l.seen_at > ? AND u.disabled = 0 AND u.id != ?')
    .all(d.id, t - 12000, req.user.id)
    .filter((r) => req.user.role === 'team' || r.role !== 'team' || !r.lane || canSeeLane(req.user, r.lane))
    .map((r) => {
      const seen = r.lane && canSeeLane(req.user, r.lane);
      const who = req.user.role === 'team' ? publicUser(r) : { id: r.id, name: r.name, role: r.role, title: r.title, color: r.color, head: !!r.head };
      return { ...who, lane: seen ? r.lane : null, para: seen ? r.para : null, typing: !!(seen && r.typing_at > t - 4000) };
    });
  // each sheet's change counter and who changed it last; a fingerprint of the remarks and of the matter
  const revs = {}, lanes = LANES.filter((l) => canSeeLane(req.user, l));
  for (const l of lanes) revs[l] = { v: getState(d.id, l).rev, by: db.prepare('SELECT user_id FROM lane_last WHERE draft_id = ? AND lane = ?').get(d.id, l)?.user_id ?? null, t: trackingOn(d.id, l) };
  const ph = lanes.map(() => '?').join(',');
  const c = db.prepare(`SELECT COUNT(*) AS n, MAX(id) AS top FROM comments WHERE draft_id = ? AND lane IN (${ph})`).get(d.id, ...lanes);
  const m = rootOf(d);
  res.json({ people, revs, remarks: `${c.n}:${c.top || 0}`, matter: `${m.updated_at}:${d.updated_at}` });
});

// Track Changes on or off for one sheet: whoever may accept changes can switch it, for everyone
app.post('/api/drafts/:id/lanes/:lane/tracking', auth, teamOnly, loadDraft, laneParam, (req, res) => {
  if (!canConfirm(req.user)) return res.status(403).json({ error: 'Only the Team Head (or an associate allowed to confirm changes) can switch Track Changes' });
  let t = {};
  try { t = JSON.parse(req.draft.tracking || '{}'); } catch { /* none yet */ }
  t[req.params.lane] = !!req.body?.on;
  db.prepare('UPDATE drafts SET tracking = ? WHERE id = ?').run(JSON.stringify(t), req.draft.id);
  logActivity(req.draft.id, req.params.lane, `turned Track Changes ${t[req.params.lane] ? 'on' : 'off'}`, req.user.id);
  laneChanged(req.draft.id, req.params.lane, req.user, 'edit');
  res.json({ lane: laneInfo(req.user, req.draft, req.params.lane) });
});

// --- live typing indicator
app.post('/api/drafts/:id/typing', auth, loadDraft, (req, res) => {
  const lane = req.body?.lane;
  if (LANES.includes(lane) && canSeeLane(req.user, lane))
    broadcast(req.draft.id, 'typing', { user: req.user.name, color: req.user.color }, { lane, excludeUserId: req.user.id });
  res.json({ ok: true });
});

// --- Word export: the formatted working document as .docx
const LANE_TITLES = { client: 'Client Draft', final: 'Clean Draft', team: 'Team Draft — Privileged & Confidential' };
app.get('/api/drafts/:id/lanes/:lane/docx', auth, loadDraft, laneParam, async (req, res) => {
  const { lane } = req.params;
  const d = req.draft;
  const html = latest(d.id, lane)?.content || '<p></p>';
  const header = `<p style="text-align: right; font-size: 8pt; color: #555555">${d.matter_no}  ·  ${LANE_TITLES[lane].toUpperCase()}</p>`;
  const footer = `<p style="text-align: center; font-size: 8pt; color: #555555">Exported ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</p>`;
  try {
    const buf = await HTMLtoDOCX(`<!DOCTYPE html><html><body>${html}</body></html>`, header, {
      title: `${d.title} — ${LANE_TITLES[lane]}`, creator: 'Zoit', font: 'Garamond', fontSize: 24,
      header: true, footer: true, pageNumber: true,
      orientation: pageOf(d).w > pageOf(d).h ? 'landscape' : 'portrait',
      pageSize: { width: pageOf(d).w, height: pageOf(d).h },
      margins: { top: pageOf(d).top, right: pageOf(d).right, bottom: pageOf(d).bottom, left: pageOf(d).left, header: 720, footer: 720 },
      table: { row: { cantSplit: true } },
    }, footer);
    const name = `${d.matter_no} ${d.title} - ${LANE_TITLES[lane].split(' —')[0]}.docx`.replace(/[\\/:*?"<>|]/g, '-');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '-')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(Buffer.from(buf));
  } catch (err) {
    console.error('Word export failed', err);
    res.status(500).json({ error: 'Word export failed' });
  }
});

// --- PDF export: the formatted working document, typeset in EB Garamond (real, selectable text)
const GARAMOND = path.join(__dirname, 'node_modules', '@fontsource', 'eb-garamond', 'files', 'eb-garamond-latin-');
// Free fonts with the same character widths as Word's usual fonts, so PDF lines and pages break as in Word.
const fontFiles = (pkg) => {
  const f = path.join(__dirname, 'node_modules', '@fontsource', pkg, 'files', `${pkg}-latin-`);
  return { normal: `${f}400-normal.woff`, bold: `${f}700-normal.woff`, italics: `${f}400-italic.woff`, bolditalics: `${f}700-italic.woff` };
};
const pdfPrinter = new PdfPrinter({
  Garamond: { normal: `${GARAMOND}400-normal.woff`, bold: `${GARAMOND}700-normal.woff`, italics: `${GARAMOND}400-italic.woff`, bolditalics: `${GARAMOND}700-italic.woff` },
  Tinos: fontFiles('tinos'),     // = Times New Roman
  Arimo: fontFiles('arimo'),     // = Arial / Helvetica
  Carlito: fontFiles('carlito'), // = Calibri
  Cousine: fontFiles('cousine'), // = Courier New
});
function pdfFont(name) {
  const n = String(name).toLowerCase().replace(/['"\s]/g, '');
  if (/garamond/.test(n)) return 'Garamond';
  if (/calibri|carlito|aptos|candara|corbel/.test(n)) return 'Carlito';
  if (/courier|consolas|mono|cousine/.test(n)) return 'Cousine';
  if (/arial|helvetica|verdana|tahoma|segoe|inter|roboto|sans|arimo|gill|trebuchet/.test(n)) return 'Arimo';
  if (/times|georgia|cambria|antiqua|palatino|serif|tinos|bookman|century/.test(n)) return 'Tinos';
  return 'Garamond';
}
function mapFonts(node) {
  if (Array.isArray(node)) return node.forEach(mapFonts);
  if (!node || typeof node !== 'object') return;
  if (node.font) node.font = pdfFont(node.font);
  for (const k of ['stack', 'text', 'ul', 'ol', 'columns']) if (node[k]) mapFonts(node[k]);
  if (node.table?.body) node.table.body.forEach(mapFonts);
}
const pdfWindow = new JSDOM('').window;
function fitImages(node, width, height) { // keep pictures inside the page's text area (points)
  if (Array.isArray(node)) return node.forEach((n) => fitImages(n, width, height));
  if (!node || typeof node !== 'object') return;
  if (node.image && !node.fit) { delete node.width; delete node.height; node.fit = [width, height]; }
  for (const k of ['stack', 'text', 'ul', 'ol', 'columns']) if (node[k]) fitImages(node[k], width, height);
  if (node.table?.body) node.table.body.forEach((row) => fitImages(row, width, height));
}
app.get('/api/drafts/:id/lanes/:lane/pdf', auth, loadDraft, laneParam, (req, res) => {
  const { lane } = req.params;
  const d = req.draft;
  const pg = pageOf(d); // page size & margins, in twips
  try {
    const html = (latest(d.id, lane)?.content || '<p></p>')
      .replace(/<div class="page-break"[^>]*><\/div>/g, '<div class="pdf-pagebreak-before"></div>');
    const content = htmlToPdfmake(html, {
      window: pdfWindow, tableAutoSize: true,
      defaultStyles: {
        h1: { fontSize: 20, bold: true, marginBottom: 14 }, h2: { fontSize: 16, bold: true, marginTop: 10, marginBottom: 6 },
        h3: { fontSize: 13, bold: true, marginTop: 10, marginBottom: 4 }, h4: { fontSize: 12, bold: true, italics: true, marginTop: 8 },
        p: { margin: [0, 0, 0, 8] }, blockquote: { italics: true, margin: [18, 4, 0, 8], color: '#444444' },
      },
    });
    fitImages(content, (pg.w - pg.left - pg.right) / 20, (pg.h - pg.top - pg.bottom) / 20);
    mapFonts(content);
    const doc = pdfPrinter.createPdfKitDocument({
      info: { title: `${d.title} — ${LANE_TITLES[lane]}`, author: 'Zoit', creator: 'Zoit' },
      pageSize: { width: pg.w / 20, height: pg.h / 20 }, pageMargins: [pg.left / 20, pg.top / 20, pg.right / 20, pg.bottom / 20],
      defaultStyle: { font: 'Garamond', fontSize: 12, lineHeight: 1.25 },
      header: () => ({ text: `${d.matter_no}  ·  ${LANE_TITLES[lane].toUpperCase()}`, alignment: 'right', fontSize: 8, color: '#555555', margin: [pg.left / 20, Math.min(34, pg.top / 40), pg.right / 20, 0] }),
      footer: (page, pages) => ({ text: `Page ${page} of ${pages}`, alignment: 'center', fontSize: 9, color: '#555555', margin: [pg.left / 20, Math.min(26, pg.bottom / 40), pg.right / 20, 0] }),
      content,
    });
    const name = `${d.matter_no} ${d.title} - ${LANE_TITLES[lane].split(' —')[0]}.pdf`.replace(/[\\/:*?"<>|]/g, '-');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '-')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    doc.pipe(res);
    doc.end();
  } catch (err) {
    console.error('PDF export failed', err);
    res.status(500).json({ error: 'PDF export failed' });
  }
});

// ---------- templates: new documents made inside Zoit ----------
function templateHtml(id, ctx) {
  const html = clean(textToHtml(renderTemplate(id, ctx)));
  return id === 'blank' ? `${html}<p><br /></p>` : html;
}
function draftContext(d, user) {
  const cl = d.client_id ? getUser(d.client_id) : null;
  return { title: d.title, client: cl?.name, company: cl?.title, counterparty: d.counterparty, lawyer: user.name };
}
app.get('/api/templates', auth, teamOnly, (req, res) => res.json({ templates: TEMPLATES }));
// start the team draft afresh from a template (the old text stays in History)
app.post('/api/drafts/:id/lanes/:lane/new-document', auth, teamOnly, loadDraft, laneParam, (req, res) => {
  const { lane } = req.params;
  if (lane !== 'team') return res.status(400).json({ error: 'New documents are started in the team draft' });
  if (!canEditLane(req.user, req.draft, lane)) return res.status(403).json({ error: HEAD_ITEM });
  const tpl = TEMPLATES.find((x) => x.id === req.body?.template) || TEMPLATES[0];
  saveLane(req.draft.id, lane, templateHtml(tpl.id, draftContext(req.draft, req.user)), req.user, `New document: ${tpl.name}`, true);
  logActivity(req.draft.id, lane, `started a new document (${tpl.name.toLowerCase()})`, req.user.id);
  laneChanged(req.draft.id, lane, req.user);
  res.json({ lane: laneInfo(req.user, req.draft, lane) });
});

// make a folder in a matter (it stays even while empty), or remove an empty one
app.post('/api/drafts/:id/folders', auth, teamOnly, loadDraft, toMatter, (req, res) => {
  const m = req.draft, name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Give the folder a name' });
  const list = matterFolders(m);
  if (list.some((f) => f.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'There is already a folder with that name' });
  db.prepare('UPDATE drafts SET folders = ? WHERE id = ?').run(JSON.stringify([...list, name]), m.id);
  logActivity(m.id, null, `made the folder "${name}"`, req.user.id);
  for (const x of matterDocs(m.id)) broadcast(x.id, 'draft', { by: req.user.name });
  res.json({ folders: matterFolders(db.prepare('SELECT * FROM drafts WHERE id = ?').get(m.id)) });
});
// delete a folder and every document in it, for good (the matter's main draft just moves out of it)
app.delete('/api/drafts/:id/folders/:name', auth, headOnly, loadDraft, toMatter, (req, res) => {
  const m = req.draft, name = String(req.params.name);
  const inside = matterDocs(m.id).filter((x) => x.folder === name);
  for (const x of inside) {
    if (x.main) { db.prepare('UPDATE drafts SET folder = NULL WHERE id = ?').run(x.id); continue; }
    broadcast(x.id, 'deleted', { by: req.user.name, doc: true });
    db.prepare('DELETE FROM drafts WHERE id = ?').run(x.id);
  }
  db.prepare('UPDATE drafts SET folders = ? WHERE id = ?').run(JSON.stringify(matterFolders(rootOf(m)).filter((f) => f !== name)), m.id);
  const gone = inside.filter((x) => !x.main).length;
  logActivity(m.id, null, `deleted the folder "${name}"${gone ? ` and its ${gone} document${gone > 1 ? 's' : ''}` : ''}`, req.user.id);
  for (const x of matterDocs(m.id)) broadcast(x.id, 'draft', { by: req.user.name });
  res.json({ folders: matterFolders(db.prepare('SELECT * FROM drafts WHERE id = ?').get(m.id)), deleted: gone });
});

// a further document inside a matter, optionally in a folder: blank, from a template, or from a dropped file
app.post('/api/drafts/:id/documents', auth, teamOnly, loadDraft, toMatter, (req, res) => {
  const m = req.draft;
  const name = String(req.body?.name || '').trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: 'Give the document a name' });
  const folder = String(req.body?.folder || '').trim().slice(0, 80) || null;
  const t = now();
  const setup = cleanPage(req.body?.page);
  const id = db.prepare('INSERT INTO drafts (title, matter_no, client_id, counterparty, page_setup, matter_date, status, created_by, firm_id, parent_id, folder, doc_name, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(name, m.matter_no, m.client_id, m.counterparty, setup ? JSON.stringify(setup) : null, m.matter_date, m.status, req.user.id, m.firm_id, m.id, folder, name, t, t).lastInsertRowid;
  const imported = req.body?.contentHtml && clean(req.body.contentHtml).replace(/<[^>]+>/g, '').trim() ? clean(req.body.contentHtml) : null;
  const tpl = TEMPLATES.some((x) => x.id === req.body?.template) ? req.body.template : 'blank';
  const body = imported || templateHtml(tpl, draftContext(m, req.user));
  for (const lane of LANES) initLane(id, lane, body, req.user, imported ? `Imported ${String(req.body.sourceName || 'document').slice(0, 100)}` : 'New document');
  logActivity(m.id, null, `added the document "${name}"${folder ? ` in ${folder}` : ''}`, req.user.id);
  db.prepare('UPDATE drafts SET updated_at = ? WHERE id = ?').run(t, m.id);
  for (const x of matterDocs(m.id)) broadcast(x.id, 'draft', { by: req.user.name });
  res.json({ document: { id, name, folder }, documents: matterDocs(m.id) });
});

// ---------- sharing: private links into one matter ----------
const LINK_DAYS = 30;
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const originOf = (req) => process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
// `name` = the client's full name as the lawyer gave it; the link only opens for someone who types it
function makeShareLink(draftId, email, byId, origin, name, emailed = true) {
  const token = crypto.randomBytes(24).toString('base64url');
  const expected = name || userByEmail(email)?.name || null;
  db.prepare('INSERT INTO share_links (token_hash, draft_id, email, name, created_by, created_at, expires_at, emailed) VALUES (?,?,?,?,?,?,?,?)')
    .run(hashToken(token), draftId, String(email).toLowerCase(), expected, byId ?? null, now(), now() + LINK_DAYS * 86400000, emailed ? 1 : 0);
  return `${origin || process.env.PUBLIC_URL || `http://localhost:${PORT}`}/join/${token}`;
}
db.exec('CREATE TABLE IF NOT EXISTS account_links (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, firm_id INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)');
const SETUP_DAYS = 7;
function makeAccountLink(uid, firmId, origin) {
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO account_links (token_hash, user_id, firm_id, created_at, expires_at) VALUES (?,?,?,?,?)')
    .run(hashToken(token), uid, firmId ?? null, now(), now() + SETUP_DAYS * 86400000);
  return `${origin || process.env.PUBLIC_URL || `http://localhost:${PORT}`}/setup/${token}`;
}
const accountLinkRow = (token) => db.prepare('SELECT * FROM account_links WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), now());
function sendSetupMail(user, origin, firmId = null) {
  const firm = firmId ? getFirm(firmId) : null;
  return sendMail({
    to: user.email,
    subject: firm ? `Confirm joining ${firm.name} on Zoit` : 'Finish setting up your Zoit account',
    heading: firm ? `Join ${firm.name}` : 'Choose your password',
    lines: [`Dear ${user.name},`, firm ? `${firm.name} wants to add you to its team on Zoit. Open the link below to confirm and choose your password.` : 'Open the link below to choose your password for Zoit.'],
    button: firm ? 'Confirm and join' : 'Choose my password', url: makeAccountLink(user.id, firmId, origin),
    footer: `This link is personal to you and works for ${SETUP_DAYS} days. If you didn't ask for it, ignore this email.`,
  });
}
// sign someone out on every device (signed cookies carry the generation; stored sessions are deleted)
function revokeSessions(uid) {
  db.prepare('UPDATE users SET sess_gen = COALESCE(sess_gen, 0) + 1 WHERE id = ?').run(uid);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
}
// a client with matters at more than one firm
const seesOtherFirms = (user, firmId) => !!db.prepare(`SELECT 1 FROM drafts d WHERE (d.client_id = ? OR d.id IN (SELECT draft_id FROM matter_access WHERE email = ?))
  AND d.firm_id IS NOT ? LIMIT 1`).get(user.id, user.email, firmId ?? null);
const linkRow = (token) => db.prepare('SELECT * FROM share_links WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), now());
const userByEmail = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase().trim());
function ensureClient(email, name) {
  const em = String(email).toLowerCase().trim();
  const existing = userByEmail(em);
  if (existing) return existing;
  const id = db.prepare('INSERT INTO users (name, email, role, color, pass_hash, created_at) VALUES (?,?,?,?,?,?)')
    .run(String(name || em.split('@')[0]).trim().slice(0, 80), em, 'client', nextColor(), '', now()).lastInsertRowid;
  return getUser(id);
}

// who can see this matter
app.get('/api/drafts/:id/access', auth, teamOnly, loadDraft, toMatter, (req, res) => {
  const d = req.draft;
  const rows = db.prepare('SELECT email, created_at FROM matter_access WHERE draft_id = ? ORDER BY created_at').all(d.id);
  const people = rows.map((r) => {
    const u = userByEmail(r.email);
    return { email: r.email, name: u?.name || null, role: u?.role || 'client', active: !!u?.pass_hash, removable: true };
  });
  const team = db.prepare("SELECT * FROM users WHERE role = 'team' AND disabled = 0 AND firm_id = ? ORDER BY head DESC, name").all(d.firm_id ?? -1);
  res.json({ people, always: team.map(publicUser) }); // the whole firm's team
});

// share with someone by email: they get access and a personal link (emailed to them)
app.post('/api/drafts/:id/share', auth, teamOnly, loadDraft, toMatter, async (req, res) => {
  if (isDemoFirm(req.draft.firm_id)) return res.status(403).json({ error: 'This is the shared demo firm — sign up your own firm (free) to invite real people.' });
  const email = String(req.body?.email || '').toLowerCase().trim();
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  const d = req.draft;
  const known = userByEmail(email);
  // a client's link only opens for the person who types this name — so the lawyer must give it
  const expected = name || (known?.role === 'client' ? known.name : '');
  if (known?.role !== 'team' && !expected) return res.status(400).json({ error: "Enter the client's full name — they'll need to type it to get in" });
  const user = ensureClient(email, expected);
  grantAccess(d.id, email, req.user.id);
  if (!d.client_id && user.role === 'client') db.prepare('UPDATE drafts SET client_id = ? WHERE id = ?').run(user.id, d.id);
  logActivity(d.id, null, `shared the case with ${email}`, req.user.id);
  if (user.role === 'team') return res.json({ team: true, emailed: false }); // colleagues simply sign in
  const link = makeShareLink(d.id, email, req.user.id, originOf(req), expected, req.body?.notify !== false);
  if (req.body?.notify === false) { // "Copy link": share without sending an email
    broadcast(d.id, 'draft', { by: req.user.name, kind: 'share' });
    return res.json({ link, emailed: false, copied: true });
  }
  const mail = isDemoFirm(d.firm_id) ? { ok: false, demo: true } : await sendMail({ // no real email from the demo firm
    to: email,
    subject: `${req.user.name} shared "${d.title}" with you`,
    heading: 'A case has been shared with you',
    lines: [`${name ? `Dear ${name},` : 'Hello,'}`, `${req.user.name} has shared the case "${d.title}" (${d.matter_no}) with you on Zoit.`,
      'Open it with the button below — no password needed. You will be asked for your name.'],
    button: 'Open the case', url: link,
    footer: `This link is personal to you and works for ${LINK_DAYS} days. Please don't forward it.`,
  });
  broadcast(d.id, 'draft', { by: req.user.name, kind: 'share' });
  res.json({ link, emailed: mail.ok && mailConfigured, outbox: mail.ok && !mailConfigured });
});

// stop sharing with someone
app.delete('/api/drafts/:id/access/:email', auth, teamOnly, loadDraft, toMatter, (req, res) => {
  const email = String(req.params.email).toLowerCase();
  db.prepare('DELETE FROM matter_access WHERE draft_id = ? AND email = ?').run(req.draft.id, email);
  db.prepare('DELETE FROM share_links WHERE draft_id = ? AND email = ?').run(req.draft.id, email);
  const u = userByEmail(email);
  if (u && req.draft.client_id === u.id) db.prepare('UPDATE drafts SET client_id = NULL WHERE id = ?').run(req.draft.id);
  logActivity(req.draft.id, null, `stopped sharing the case with ${email}`, req.user.id);
  res.json({ ok: true });
});

// opening a share link: show what it is, then let the person in after they give their name
app.get('/api/join/:token', (req, res) => {
  const row = linkRow(req.params.token);
  if (!row) return res.status(404).json({ error: 'This link has expired or is no longer valid. Ask your lawyer for a new one.' });
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(row.draft_id);
  const by = row.created_by ? getUser(row.created_by) : null;
  // (the expected name is never sent to the browser — the person has to know it)
  res.json({ matter: { title: d.title, matter_no: d.matter_no }, email: row.email, invitedBy: by?.name || null });
});
// "Aarav  Mehta", "aarav mehta", "Aarav Mehta." all count as the same name
const sameName = (a, b) => {
  const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return norm(a) !== '' && norm(a) === norm(b);
};
const MAX_NAME_TRIES = 5;
app.post('/api/join/:token', (req, res) => {
  const row = linkRow(req.params.token);
  if (!row) return res.status(404).json({ error: 'This link has expired or is no longer valid. Ask your lawyer for a new one.' });
  if ((row.attempts || 0) >= MAX_NAME_TRIES) return res.status(429).json({ error: 'Too many attempts with this link. Ask your lawyer for a new one.' });
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Please enter your name' });
  // only the person the lawyer named may come in
  const expected = row.name || userByEmail(row.email)?.name;
  if (expected && !sameName(name, expected)) {
    db.prepare('UPDATE share_links SET attempts = COALESCE(attempts, 0) + 1 WHERE token_hash = ?').run(row.token_hash);
    const left = MAX_NAME_TRIES - (row.attempts || 0) - 1;
    return res.status(403).json({ error: left > 0
      ? `That name doesn't match this invitation. Type your full name as your lawyer has it (${left} ${left === 1 ? 'try' : 'tries'} left).`
      : 'That name doesn\'t match this invitation, and the link is now locked. Ask your lawyer for a new one.' });
  }
  // the lawyer may have removed this person since the link went out
  if (!db.prepare('SELECT 1 FROM matter_access WHERE draft_id = ? AND email = ?').get(row.draft_id, row.email)) {
    return res.status(404).json({ error: 'This link is no longer valid. Ask your lawyer for a new one.' });
  }
  const known = userByEmail(row.email);
  // an account with its own password (or a lawyer's) signs in the normal way; the link only opens the case
  if (known && (known.pass_hash || known.role === 'team')) return res.json({ signIn: true, email: row.email, draftId: row.draft_id });
  // a copied link can't open a client's account that already has matters at another firm: only the emailed one can
  const firmId = db.prepare('SELECT firm_id FROM drafts WHERE id = ?').get(row.draft_id)?.firm_id;
  if (known && !row.emailed && seesOtherFirms(known, firmId)) {
    return res.status(403).json({ error: 'Please open this case from the email your lawyer sent you, or ask them to email it.' });
  }
  const user = ensureClient(row.email, expected || name);
  startSession(res, user.id);
  res.json({ user: meUser(user), draftId: row.draft_id });
});

// opening a personal set-up link: choose a password (and, for a lawyer a firm added, join that firm)
app.get('/api/setup/:token', (req, res) => {
  const row = accountLinkRow(req.params.token);
  const u = row && getUser(row.user_id);
  if (!u || u.disabled) return res.status(404).json({ error: 'This link has expired or is no longer valid. Use "Set up account" again to get a new one.' });
  res.json({ email: u.email, name: u.name, firm: row.firm_id ? getFirm(row.firm_id)?.name || null : null });
});
app.post('/api/setup/:token', (req, res) => {
  const row = accountLinkRow(req.params.token);
  const u = row && getUser(row.user_id);
  if (!u || u.disabled) return res.status(404).json({ error: 'This link has expired or is no longer valid. Use "Set up account" again to get a new one.' });
  const password = String(req.body?.password || '');
  if (password.length < 6) return res.status(400).json({ error: 'Choose a password of 6 or more characters' });
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(password), u.id);
  revokeSessions(u.id); // anyone who signed up with this email before its owner did is signed out
  if (row.firm_id && u.role === 'team' && !u.firm_id) {
    db.prepare("UPDATE users SET firm_id = ?, head = 0, invite_sent = 0 WHERE id = ?").run(row.firm_id, u.id);
    startTrial(u.id);
  }
  db.prepare('DELETE FROM account_links WHERE user_id = ?').run(u.id);
  startSession(res, u.id);
  res.json({ user: meUser(getUser(u.id)) });
});

// ---------- the legal team: the Team Head invites lawyers ----------
app.get('/api/team', auth, teamOnly, (req, res) => {
  if (!req.user.firm_id) return res.json({ team: [] }); // not in a firm yet
  res.json({ team: db.prepare("SELECT id, name, email, title, color, head, perm_upload, perm_confirm, pass_hash != '' AS active, COALESCE(seat_status, 'active') AS seat FROM users WHERE role = 'team' AND disabled = 0 AND firm_id = ? ORDER BY head DESC, name").all(req.user.firm_id) });
});
// the Team Head sets what an associate may do
app.patch('/api/team/:uid', auth, headOnly, (req, res) => {
  const u = getUser(Number(req.params.uid));
  if (!u || u.role !== 'team' || u.disabled || u.firm_id !== req.user.firm_id) return res.status(404).json({ error: 'Team member not found' });
  if (u.head) return res.status(400).json({ error: 'The Team Head can already do everything' });
  const b = req.body || {};
  if ('perm_upload' in b) db.prepare('UPDATE users SET perm_upload = ? WHERE id = ?').run(b.perm_upload ? 1 : 0, u.id);
  if ('perm_confirm' in b) db.prepare('UPDATE users SET perm_confirm = ? WHERE id = ?').run(b.perm_confirm ? 1 : 0, u.id);
  res.json({ ok: true });
});
// the Team Head removes someone from the team: they can no longer sign in (their past work stays in the history)
app.delete('/api/team/:uid', auth, headOnly, (req, res) => {
  const u = getUser(Number(req.params.uid));
  if (!u || u.role !== 'team' || u.disabled || u.firm_id !== req.user.firm_id) return res.status(404).json({ error: 'Team member not found' });
  if (u.head || u.id === req.user.id) return res.status(400).json({ error: "The Team Head can't be removed" });
  db.prepare('UPDATE users SET disabled = 1, perm_upload = 0, perm_confirm = 0 WHERE id = ?').run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  db.prepare('DELETE FROM matter_access WHERE email = ?').run(u.email);
  res.json({ ok: true });
});
app.post('/api/team', auth, headOnly, (req, res) => {
  if (isDemoFirm(req.user.firm_id)) return res.status(403).json({ error: 'This is the shared demo firm — sign up your own firm (free) to invite real people.' });
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const email = String(req.body?.email || '').toLowerCase().trim();
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter their name and a valid email' });
  const existing = userByEmail(email);
  if (existing?.role === 'team' && !existing.disabled && !existing.firm_id) { // made their own account: they confirm from their inbox
    // (anyone can sign up with any email, so joining waits until the inbox owner opens the link and sets their password)
    sendSetupMail(existing, originOf(req), req.user.firm_id);
    return res.json({ ok: true, id: existing.id, pending: true });
  }
  if (existing?.role === 'team' && !existing.disabled) return res.status(409).json({ error: existing.firm_id === req.user.firm_id ? 'They are already on the team' : 'That person already belongs to another firm on Zoit' });
  if (existing && existing.role !== 'team') return res.status(409).json({ error: 'That email belongs to a client account' });
  // they get their own free trial and their invite email now; after the trial they upgrade their own plan
  let uid;
  if (existing) { // someone removed earlier: bring them back into this firm
    db.prepare("UPDATE users SET name = ?, disabled = 0, head = 0, firm_id = ?, invite_sent = 0 WHERE id = ?").run(name, req.user.firm_id, existing.id);
    uid = existing.id;
  } else {
    uid = db.prepare("INSERT INTO users (name, email, role, title, color, pass_hash, firm_id, seat_status, created_at) VALUES (?,?,?,?,?,?,?,'pending',?)")
      .run(name, email, 'team', String(req.body?.title || 'Associate').slice(0, 60), nextColor(), '', req.user.firm_id, now()).lastInsertRowid;
  }
  startTrial(uid);
  sendInvite(uid, originOf(req));
  res.json({ ok: true, id: uid });
});

// ---------- sign in with Google / Apple ----------
// Set GOOGLE_CLIENT_ID (Google Cloud → APIs & Services → Credentials → OAuth client ID, type "Web").
// Set APPLE_CLIENT_ID (a Services ID) and APPLE_REDIRECT_URI (Apple Developer → Sign in with Apple; needs an https domain).
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || null;
const APPLE_CLIENT_ID = process.env.APPLE_CLIENT_ID || null;
const APPLE_REDIRECT_URI = process.env.APPLE_REDIRECT_URI || null;
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const appleKeys = jose.createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));
app.get('/api/auth/config', (req, res) => res.json({
  demo: DEMO || DEMO_LOGINS,
  google: GOOGLE_CLIENT_ID, apple: APPLE_CLIENT_ID ? { clientId: APPLE_CLIENT_ID, redirectURI: APPLE_REDIRECT_URI } : null,
}));
// A verified email from Google/Apple signs that person in. Someone new is first asked whether they are
// a client or a law firm: they get a short-lived signed ticket that carries the verified email to that step.
const SOCIAL = '!social'; // pass_hash for accounts that sign in only with Google/Apple
const TICKET_KEY = SESSION_SECRET || storedKey('ticket_key');
const ticketSig = (data) => crypto.createHmac('sha256', TICKET_KEY).update(`ticket:${data}`).digest('base64url');
function makeTicket(email, name) {
  const data = Buffer.from(JSON.stringify({ email: String(email).toLowerCase().trim(), name, exp: Date.now() + 15 * 60000 })).toString('base64url');
  return `${data}.${ticketSig(data)}`;
}
function readTicket(ticket) {
  const [data, sig] = String(ticket || '').split('.');
  if (!data || !sig || sig.length !== ticketSig(data).length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(ticketSig(data)))) return null;
  try { const t = JSON.parse(Buffer.from(data, 'base64url').toString()); return t.exp > Date.now() ? t : null; } catch { return null; }
}
function signInVerified(res, email, name) {
  const user = userByEmail(email);
  if (user?.disabled) return res.status(401).json({ error: 'This account has been removed from the firm' });
  if (!user) return res.json({ choose: true, ticket: makeTicket(email, name), name, email: String(email).toLowerCase() });
  startSession(res, user.id);
  res.json({ user: meUser(user) });
}
app.post('/api/auth/social-finish', (req, res) => {
  const t = readTicket(req.body?.ticket);
  if (!t) return res.status(401).json({ error: 'That sign-in took too long — please sign in again' });
  let user = userByEmail(t.email);
  if (!user) {
    const name = String(req.body?.name || t.name || t.email.split('@')[0]).trim().slice(0, 80);
    if (req.body?.kind === 'associate') user = getUser(createAssociate(name, t.email, SOCIAL));
    else if (req.body?.kind === 'firm') {
      const firmName = String(req.body?.firmName || '').trim();
      if (!firmName) return res.status(400).json({ error: "Enter your firm's name" });
      user = getUser(createHead(name, t.email, SOCIAL, firmName));
    } else {
      user = ensureClient(t.email, name);
      if (!user.pass_hash) db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(SOCIAL, user.id);
    }
  }
  startSession(res, user.id);
  res.json({ user: meUser(user) });
});

// ---------- billing: the firm's plan and its lawyers' seats ----------
// Paid online with Razorpay Standard Checkout once RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are set:
//   1. POST /api/billing/order   — the server works out the price and creates a Razorpay order
//   2. the page opens Razorpay's checkout for that order
//   3. POST /api/billing/verify  — the server checks Razorpay's signature; only then is the seat paid
// The key secret stays on the server. Without the keys, the site owner activates seats from /admin
// (e.g. after a UPI transfer), and a local test copy activates straight away.
const RZP_ID = process.env.RAZORPAY_KEY_ID || '', RZP_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const PAYMENTS_READY = !!(RZP_ID && RZP_SECRET);
db.exec(`CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY AUTOINCREMENT, firm_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  order_id TEXT NOT NULL UNIQUE, payment_id TEXT, amount INTEGER NOT NULL, currency TEXT NOT NULL, plan TEXT NOT NULL, seats TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'created', created_at INTEGER NOT NULL, paid_at INTEGER)`);
async function razorpay(method, apiPath, body) {
  const r = await fetch(`https://api.razorpay.com/v1${apiPath}`, {
    method, headers: { Authorization: `Basic ${Buffer.from(`${RZP_ID}:${RZP_SECRET}`).toString('base64')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error?.description || 'Razorpay could not be reached'), { status: r.status });
  return data;
}
app.get('/api/plans', (req, res) => res.json({ plans: Object.values(PLANS), currency: CURRENCY }));
app.get('/api/billing', auth, teamOnly, (req, res) => {
  const u = req.user;
  // payment history for the plan page: only payments that went through, newest first
  const history = db.prepare("SELECT plan, amount, currency, payment_id, paid_at FROM payments WHERE user_id = ? AND status = 'paid' ORDER BY paid_at DESC LIMIT 24").all(u.id)
    .map((p) => ({ plan: p.plan, cycle: (PLANS[p.plan] || PLANS.monthly).cycle, storageGb: /^storage-\d+$/.test(p.plan) ? Number(p.plan.slice(8)) : null,
      amount: p.amount / 100, currency: p.currency, ref: p.payment_id ? String(p.payment_id).slice(-8) : null, paidAt: p.paid_at }));
  const storage = { used: storageUsed(u.id, true), limit: storageLimit(u), extraGb: Number(u.storage_extra_gb) || 0, freeGb: FREE_GB, pricePerGb: STORAGE_PRICE_PER_GB, prices: STORAGE_PRICES, unlimited: isOwner(u) };
  res.json({ plans: Object.values(PLANS), currency: CURRENCY, plan: userPlan(u).id, state: seatState(u), trialUntil: u.trial_until || null, paidUntil: u.seat_until || null,
    owner: isOwner(u), history, phone: u.phone || '', storage,
    payments: PAYMENTS_READY || DEMO, razorpayKey: PAYMENTS_READY ? RZP_ID : null }); // the key id is public; the secret never leaves the server
});
app.post('/api/billing/plan', auth, teamOnly, (req, res) => {
  if (!PLANS[req.body?.plan]) return res.status(400).json({ error: 'Unknown plan' });
  db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(req.body.plan, req.user.id);
  res.json({ user: meUser(getUser(req.user.id)) });
});
// pay for seats: the Team Head's own and/or associates' — an associate's invite goes out once paid
app.post('/api/billing/pay', auth, teamOnly, (req, res) => {
  const mine = [{ id: req.user.id }]; // each lawyer pays for their own plan
  if (PAYMENTS_READY) return res.status(400).json({ error: 'Pay with the checkout — refresh the page and try again.' });
  if (!DEMO) {
    return res.status(501).json({ error: 'Online payment is being set up. To activate now, pay Zoit directly and your seat will be switched on.', manual: true });
  }
  for (const x of mine) activateSeat(x.id, originOf(req));
  res.json({ user: meUser(getUser(req.user.id)) });
});
// 1. create a Razorpay order for these seats, at the firm's plan price (worked out here, never taken from the page)
app.post('/api/billing/order', auth, teamOnly, async (req, res) => {
  if (!PAYMENTS_READY) return res.status(501).json({ error: 'Online payment is not set up yet', manual: true });
  const seats = [{ id: req.user.id }]; // each lawyer pays for their own plan
  // the plan picked on the page goes with the order, so a yearly pick is charged as yearly even if the
  // separate "save my plan" request hasn't landed yet; only its id is taken — the price comes from PLANS here
  const plan = PLANS[req.body?.plan] || userPlan(req.user);
  if (plan.id !== req.user.plan) db.prepare('UPDATE users SET plan = ? WHERE id = ?').run(plan.id, req.user.id);
  // a 10-digit Indian mobile number, kept so Razorpay can skip asking for contact details next time
  const phone = String(req.body?.phone || req.user.phone || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  if (phone && !/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a 10-digit mobile number' });
  if (phone && phone !== req.user.phone) db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id);
  const amount = plan.price * seats.length * 100; // paise
  if (amount < 100) return res.status(400).json({ error: 'The amount is too small to charge' });
  try {
    const order = await razorpay('POST', '/orders', {
      amount, currency: 'INR', receipt: `zoit-${req.user.id}-${now()}`.slice(0, 40),
      notes: { user: String(req.user.id), plan: plan.id },
    });
    db.prepare('INSERT INTO payments (firm_id, user_id, order_id, amount, currency, plan, seats, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(req.user.firm_id || 0, req.user.id, order.id, order.amount, order.currency, plan.id, JSON.stringify(seats.map((x) => x.id)), now());
    res.json({ order_id: order.id, amount: order.amount, currency: order.currency, key: RZP_ID,
      description: `Zoit ${plan.name} · ${plan.cycle === 'year' ? 'yearly' : 'monthly'}`,
      prefill: { name: req.user.name, email: req.user.email, contact: phone ? `+91${phone}` : undefined }, plan: plan.id });
  } catch (err) {
    console.warn('razorpay order:', err.message);
    if (err.status === 401) return res.status(401).json({ error: 'Payments are misconfigured (Razorpay rejected the keys) — please tell Zoit' });
    res.status(500).json({ error: `Couldn’t start the payment: ${err.message}` });
  }
});
// buy extra storage, 1 to 10 GB at a time, added for good (priced from STORAGE_PRICES, never taken from the page)
app.post('/api/billing/storage-order', auth, teamOnly, async (req, res) => {
  if (!PAYMENTS_READY) return res.status(501).json({ error: 'Online payment is not set up yet', manual: true });
  const gb = Math.floor(Number(req.body?.gb));
  if (!STORAGE_PRICES[gb]) return res.status(400).json({ error: 'Choose between 1 and 10 GB' });
  const phone = String(req.body?.phone || req.user.phone || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  if (phone && !/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a 10-digit mobile number' });
  if (phone && phone !== req.user.phone) db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(phone, req.user.id);
  const amount = STORAGE_PRICES[gb] * 100; // paise, from the price table here (never from the page)
  try {
    const order = await razorpay('POST', '/orders', { amount, currency: 'INR', receipt: `zoit-st-${req.user.id}-${now()}`.slice(0, 40), notes: { user: String(req.user.id), storage_gb: String(gb) } });
    db.prepare('INSERT INTO payments (firm_id, user_id, order_id, amount, currency, plan, seats, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(req.user.firm_id || 0, req.user.id, order.id, order.amount, order.currency, `storage-${gb}`, JSON.stringify([req.user.id]), now());
    res.json({ order_id: order.id, amount: order.amount, currency: order.currency, key: RZP_ID, description: `Zoit extra storage · ${gb} GB`,
      prefill: { name: req.user.name, email: req.user.email, contact: phone ? `+91${phone}` : undefined } });
  } catch (err) {
    console.warn('razorpay storage order:', err.message);
    if (err.status === 401) return res.status(401).json({ error: 'Payments are misconfigured (Razorpay rejected the keys) — please tell Zoit' });
    res.status(500).json({ error: `Couldn’t start the payment: ${err.message}` });
  }
});
// 3. Razorpay says it's paid: check its signature (HMAC-SHA256 of "order_id|payment_id" with the key secret)
app.post('/api/billing/verify', auth, teamOnly, (req, res) => {
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body || {};
  if (!orderId || !paymentId || !signature) return res.status(400).json({ error: 'The payment details are incomplete' });
  if (!PAYMENTS_READY) return res.status(501).json({ error: 'Online payment is not set up yet' });
  const pay = db.prepare('SELECT * FROM payments WHERE order_id = ?').get(String(orderId));
  if (!pay || pay.user_id !== req.user.id) return res.status(400).json({ error: 'Unknown payment' });
  const expected = crypto.createHmac('sha256', RZP_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
  const given = String(signature);
  if (given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
    return res.status(400).json({ error: 'The payment could not be verified — no money has been applied. If you were charged, contact Zoit.' });
  }
  if (pay.status !== 'paid') { // each payment counts once
    db.prepare("UPDATE payments SET status = 'paid', payment_id = ?, paid_at = ? WHERE id = ?").run(String(paymentId), now(), pay.id);
    if (/^storage-\d+$/.test(pay.plan)) { // extra storage: added for good
      db.prepare('UPDATE users SET storage_extra_gb = COALESCE(storage_extra_gb, 0) + ? WHERE id = ?').run(Number(pay.plan.slice(8)), pay.user_id);
      storageCache.delete(pay.user_id);
    } else {
      const days = (PLANS[pay.plan] || userPlan(req.user)).days;
      for (const uid of JSON.parse(pay.seats)) activateSeat(uid, originOf(req), days);
    }
  }
  res.json({ ok: true, user: meUser(getUser(req.user.id)) });
});
// a lawyer who isn't in a firm yet starts their own: a new firm with them as its Team Head
app.post('/api/firm/start', auth, teamOnly, (req, res) => {
  if (req.user.firm_id) return res.status(409).json({ error: 'You are already in a firm' });
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: "Enter your firm's name" });
  const fid = createFirm(name);
  db.prepare("UPDATE users SET firm_id = ?, head = 1, title = 'Team Head' WHERE id = ?").run(fid, req.user.id);
  startTrial(req.user.id); // keeps a trial they already have; starts one if they never had it
  try { seedSampleMatter(fid, getUser(req.user.id)); } catch (err) { console.error('sample matter:', err.message); }
  res.json({ user: meUser(getUser(req.user.id)) });
});
app.patch('/api/firm', auth, headOnly, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: "Enter the firm's name" });
  db.prepare('UPDATE firms SET name = ? WHERE id = ?').run(name, req.user.firm_id);
  res.json({ user: meUser(req.user) });
});
// the site owner switches a lawyer's seat on (after they've paid) — sends an associate's invite
app.post('/api/admin/seats/:uid/activate', auth, (req, res) => {
  if (!isOwner(req.user)) return res.status(404).json({ error: 'Not found' });
  const u = activateSeat(Number(req.params.uid), originOf(req), Number(req.body?.days) || undefined);
  if (!u) return res.status(404).json({ error: 'No such lawyer' });
  res.json({ ok: true, until: u.seat_until });
});
app.post('/api/auth/google', async (req, res) => {
  if (!googleClient) return res.status(501).json({ error: 'Google sign-in has not been set up for this site yet' });
  try {
    const p = (await googleClient.verifyIdToken({ idToken: String(req.body?.credential || ''), audience: GOOGLE_CLIENT_ID })).getPayload();
    if (!p?.email || !p.email_verified) return res.status(401).json({ error: 'Google did not confirm this email address' });
    signInVerified(res, p.email, p.name);
  } catch { res.status(401).json({ error: 'Google sign-in failed — please try again' }); }
});
app.post('/api/auth/apple', async (req, res) => {
  if (!APPLE_CLIENT_ID) return res.status(501).json({ error: 'Apple sign-in has not been set up for this site yet' });
  try {
    const { payload } = await jose.jwtVerify(String(req.body?.id_token || ''), appleKeys, { issuer: 'https://appleid.apple.com', audience: APPLE_CLIENT_ID });
    if (!payload.email) return res.status(401).json({ error: 'Apple did not share an email address' });
    signInVerified(res, payload.email, String(req.body?.name || '').trim() || payload.email.split('@')[0]);
  } catch { res.status(401).json({ error: 'Apple sign-in failed — please try again' }); }
});

// --- SSE stream, scoped to one open draft for presence
app.get('/api/events', auth, (req, res) => {
  const draftId = Number(req.query.draft) || null;
  if (draftId && !canSeeDraft(req.user, db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId))) return res.status(404).end();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('retry: 3000\n\n');
  const stream = { res, user: req.user, draftId };
  streams.add(stream);
  if (draftId) broadcastPresence(draftId);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    streams.delete(stream);
    if (draftId) broadcastPresence(draftId);
  });
});

// ---------- owner dashboard: visits and what's happening ----------
// A visit is counted per page load with an anonymous visitor id: a one-way hash of the network address
// and browser, salted and reset daily — no addresses are stored.
db.exec('CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, visitor TEXT NOT NULL, path TEXT, user_id INTEGER, ts INTEGER NOT NULL)');
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
app.post('/api/hit', (req, res) => {
  const t = now(), day = dayOf(t);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const visitor = crypto.createHash('sha256').update(`${TICKET_KEY}|${day}|${ip}|${req.headers['user-agent'] || ''}`).digest('hex').slice(0, 24);
  const u = userFromToken(parseCookies(req).lex_session);
  db.prepare('INSERT INTO visits (day, visitor, path, user_id, ts) VALUES (?,?,?,?,?)').run(day, visitor, String(req.body?.path || '/').slice(0, 100), u?.id ?? null, t);
  res.json({ ok: true });
});
const ownerOnly = (req, res, next) => (isOwner(req.user) ? next() : res.status(404).json({ error: 'Not found' }));
app.get('/api/admin/stats', auth, ownerOnly, (req, res) => {
  const t = now(), day = 86400000;
  const real = "email NOT LIKE '%@lexdraft.test' AND email NOT LIKE '%.invalid'"; // leave out demo and sample people
  const count = (sql, ...a) => db.prepare(sql).get(...a).n;
  const since = (ms) => dayOf(t - ms);
  const visitors = (from) => count('SELECT COUNT(DISTINCT day || visitor) AS n FROM visits WHERE day >= ?', from);
  const views = (from) => count('SELECT COUNT(*) AS n FROM visits WHERE day >= ?', from);
  const days = [...Array(14).keys()].reverse().map((k) => dayOf(t - k * day));
  const firmName = (id) => (id ? getFirm(id)?.name : null);
  res.json({
    generatedAt: t,
    live: {
      users: db.prepare(`SELECT id, name, email, role, firm_id, last_seen FROM users WHERE last_seen > ? AND ${real} ORDER BY last_seen DESC`).all(t - 5 * 60000)
        .map((u) => ({ name: u.name, email: u.email, role: u.role, firm: firmName(u.firm_id), lastSeen: u.last_seen })),
      visitors: count('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE ts > ?', t - 5 * 60000),
    },
    traffic: {
      today: { visitors: visitors(since(0)), views: views(since(0)) },
      week: { visitors: visitors(since(6 * day)), views: views(since(6 * day)) },
      month: { visitors: visitors(since(29 * day)), views: views(since(29 * day)) },
      daily: days.map((d) => ({
        day: d,
        visitors: count('SELECT COUNT(DISTINCT visitor) AS n FROM visits WHERE day = ?', d),
        signups: count(`SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? AND ${real}`, Date.parse(d), Date.parse(d) + day),
      })),
    },
    totals: {
      firms: count('SELECT COUNT(*) AS n FROM firms WHERE demo = 0'),
      lawyers: count(`SELECT COUNT(*) AS n FROM users WHERE role = 'team' AND disabled = 0 AND ${real}`),
      clients: count(`SELECT COUNT(*) AS n FROM users WHERE role = 'client' AND ${real}`),
      matters: count('SELECT COUNT(*) AS n FROM drafts d JOIN firms f ON f.id = d.firm_id WHERE f.demo = 0 AND d.parent_id IS NULL AND d.sample = 0'),
      documents: count('SELECT COUNT(*) AS n FROM drafts d JOIN firms f ON f.id = d.firm_id WHERE f.demo = 0 AND d.sample = 0'),
      activeWeek: count(`SELECT COUNT(*) AS n FROM users WHERE last_seen > ? AND ${real}`, t - 7 * day),
      plans: Object.fromEntries(Object.keys(PLANS).map((p) => [p, count('SELECT COUNT(*) AS n FROM firms WHERE demo = 0 AND plan = ?', p)])),
      activeSeats: count(`SELECT COUNT(*) AS n FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.role = 'team' AND u.disabled = 0 AND u.seat_status = 'active' AND f.demo = 0 AND ${real}`),
      // money coming in, per month: monthly seats at their price, yearly seats spread over 12 months
      monthlyRevenue: Math.round(db.prepare(`SELECT f.plan AS plan, COUNT(*) AS n FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.role = 'team' AND u.disabled = 0 AND u.seat_status = 'active' AND f.demo = 0 AND ${real} GROUP BY f.plan`).all()
        .reduce((sum, r) => { const p = planOf({ plan: r.plan }); return sum + r.n * (p.cycle === 'year' ? p.price / 12 : p.price); }, 0)),
    },
    recentSignups: db.prepare(`SELECT name, email, role, firm_id, created_at, last_seen, pass_hash FROM users WHERE ${real} ORDER BY created_at DESC LIMIT 15`).all()
      .map((u) => ({ name: u.name, email: u.email, role: u.role, firm: firmName(u.firm_id), createdAt: u.created_at, lastSeen: u.last_seen, joined: !!u.pass_hash })),
    pendingSeats: db.prepare(`SELECT u.id, u.name, u.email, u.head, u.created_at, f.name AS firm, f.plan FROM users u JOIN firms f ON f.id = u.firm_id WHERE u.role = 'team' AND u.disabled = 0 AND (u.seat_status IS NULL OR u.seat_status != 'active') AND f.demo = 0 ORDER BY u.created_at DESC`).all()
      .map((u) => ({ id: u.id, name: u.name, email: u.email, head: !!u.head, firm: u.firm, plan: `${planOf({ plan: u.plan }).name} · ₹${planOf({ plan: u.plan }).price.toLocaleString('en-IN')}/${planOf({ plan: u.plan }).cycle}`, addedAt: u.created_at })),
    firms: db.prepare('SELECT * FROM firms WHERE demo = 0 ORDER BY created_at DESC LIMIT 50').all().map((f) => ({
      name: f.name, plan: f.plan, createdAt: f.created_at,
      lawyers: seatsUsed(f.id), matters: mattersUsed(f.id), planName: `${planOf(f).name} · ₹${planOf(f).price.toLocaleString('en-IN')}/${planOf(f).cycle}`,
      head: db.prepare("SELECT email FROM users WHERE firm_id = ? AND head = 1").get(f.id)?.email || null,
      lastActive: db.prepare('SELECT MAX(last_seen) AS t FROM users WHERE firm_id = ?').get(f.id).t,
    })),
  });
});
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legal', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legal', 'terms.html')));
app.get('/pricing', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legal', 'pricing.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Run as a normal server locally (`npm start`); on Vercel the app is imported by api/index.js instead.
// a request that fails unexpectedly gets an error reply instead of taking the server down
app.use((err, req, res, next) => {
  console.error('request failed:', req.method, req.path, err?.message);
  if (res.headersSent) return next(err);
  res.status(err?.status || 500).json({ error: 'Something went wrong — please try again.' });
});
process.on('unhandledRejection', (err) => console.error('unhandled:', err?.message || err));

if (require.main === module) app.listen(PORT, () => console.log(`Zoit running at http://localhost:${PORT}`));
module.exports = app;
