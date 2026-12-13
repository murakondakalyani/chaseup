import express from 'express';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- database ---------- */
const db = new Database(path.join(DATA_DIR, 'chaseup.db'));
db.pragma('journal_mode = WAL');
db.exec(`
create table if not exists users(
  id integer primary key, email text unique not null, pass_hash text not null,
  name text default '', business_name text default '', upi_id text default '',
  mcp_token text unique not null, created_at text default (datetime('now')));
create table if not exists sessions(
  id text primary key, user_id integer not null, created_at text default (datetime('now')));
create table if not exists invoices(
  id integer primary key, user_id integer not null, seq integer not null, number text not null,
  public_id text unique not null, client_name text not null, client_email text default '',
  items text not null, currency text default 'INR', tax_percent real default 0,
  due_date text not null, notes text default '', reminder_message text default '',
  viewed_at text, paid_at text, reminders_sent integer default 0, last_reminded_at text,
  created_at text default (datetime('now')), unique(user_id, number));
create table if not exists outbox(
  id integer primary key, user_id integer not null, invoice_id integer, to_email text,
  subject text, body text, delivered integer default 0, created_at text default (datetime('now')));
`);

/* ---------- helpers ---------- */
const rid = (n = 16) => crypto.randomBytes(n).toString('hex');
const hashPw = (pw) => { const s = rid(8); return s + ':' + crypto.scryptSync(pw, s, 32).toString('hex'); };
const checkPw = (pw, stored) => {
  const [s, h] = stored.split(':');
  const c = crypto.scryptSync(pw, s, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(c));
};
const round = (n) => Math.round(n * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, cur) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: cur || 'INR' }).format(n);
const fail = (msg, code = 400) => { const e = new Error(msg); e.code = code; throw e; };

function normItems(items) {
  if (!Array.isArray(items) || !items.length) fail('At least one line item is required.');
  return items.map((i) => {
    const quantity = Number(i.quantity ?? 1), unit_price = Number(i.unit_price);
    if (!String(i.description || '').trim()) fail('Each line item needs a description.');
    if (!(quantity > 0) || !(unit_price >= 0)) fail('Line items need a positive quantity and a non-negative unit price.');
    return { description: String(i.description).trim(), quantity, unit_price };
  });
}

function shape(r) {
  const items = JSON.parse(r.items);
  const subtotal = round(items.reduce((s, i) => s + i.quantity * i.unit_price, 0));
  const tax = round((subtotal * r.tax_percent) / 100);
  const overdue = !r.paid_at && r.due_date < today();
  return {
    id: r.id, number: r.number, client_name: r.client_name, client_email: r.client_email,
    items, currency: r.currency, tax_percent: r.tax_percent, subtotal, tax, total: round(subtotal + tax),
    due_date: r.due_date, notes: r.notes, reminder_message: r.reminder_message,
    status: r.paid_at ? 'paid' : overdue ? 'overdue' : 'unpaid',
    days_overdue: overdue ? daysBetween(r.due_date, today()) : 0,
    viewed_at: r.viewed_at, paid_at: r.paid_at, reminders_sent: r.reminders_sent,
    last_reminded_at: r.last_reminded_at, created_at: r.created_at,
    public_url: `${BASE_URL}/i/${r.public_id}`,
  };
}

/* ---------- invoice service (shared by web API and MCP tools) ---------- */
function findInvoice(userId, ref) {
  const row = db.prepare('select * from invoices where user_id=? and (number=? or id=?)')
    .get(userId, String(ref).toUpperCase(), Number(ref) || -1);
  if (!row) fail(`Invoice "${ref}" not found.`, 404);
  return row;
}

function createInvoice(userId, d) {
  if (!String(d.client_name || '').trim()) fail('client_name is required.');
  const items = normItems(d.items);
  const due = d.due_date || addDays(today(), Number(d.due_in_days ?? 14));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) fail('due_date must be YYYY-MM-DD.');
  const seq = (db.prepare('select coalesce(max(seq),0) m from invoices where user_id=?').get(userId).m) + 1;
  const number = 'INV-' + String(seq).padStart(4, '0');
  const info = db.prepare(`insert into invoices(user_id,seq,number,public_id,client_name,client_email,items,currency,tax_percent,due_date,notes,reminder_message)
    values(?,?,?,?,?,?,?,?,?,?,?,?)`).run(userId, seq, number, rid(8), String(d.client_name).trim(), d.client_email || '',
    JSON.stringify(items), (d.currency || 'INR').toUpperCase(), Number(d.tax_percent || 0), due, d.notes || '', d.reminder_message || '');
  return shape(db.prepare('select * from invoices where id=?').get(info.lastInsertRowid));
}

function updateInvoice(userId, ref, p) {
  const row = findInvoice(userId, ref);
  const sets = [], vals = [];
  const set = (col, v) => { sets.push(`${col}=?`); vals.push(v); };
  if (p.client_name !== undefined) set('client_name', String(p.client_name).trim());
  if (p.client_email !== undefined) set('client_email', p.client_email);
  if (p.items !== undefined) set('items', JSON.stringify(normItems(p.items)));
  if (p.currency !== undefined) set('currency', String(p.currency).toUpperCase());
  if (p.tax_percent !== undefined) set('tax_percent', Number(p.tax_percent));
  if (p.due_date !== undefined) set('due_date', p.due_date);
  if (p.notes !== undefined) set('notes', p.notes);
  if (p.reminder_message !== undefined) set('reminder_message', p.reminder_message);
  if (sets.length) db.prepare(`update invoices set ${sets.join(',')} where id=?`).run(...vals, row.id);
  return shape(db.prepare('select * from invoices where id=?').get(row.id));
}

function markPaid(userId, ref, paid = true) {
  const row = findInvoice(userId, ref);
  db.prepare('update invoices set paid_at=? where id=?').run(paid ? new Date().toISOString() : null, row.id);
  return shape(db.prepare('select * from invoices where id=?').get(row.id));
}

function listInvoices(userId, status = 'all') {
  const all = db.prepare('select * from invoices where user_id=? order by id desc').all(userId).map(shape);
  return status === 'all' ? all : all.filter((i) => i.status === status);
}

/* ---------- email (Resend if configured, always logged to Outbox) ---------- */
async function sendEmail(userId, invoiceId, to, subject, body) {
  const info = db.prepare('insert into outbox(user_id,invoice_id,to_email,subject,body) values(?,?,?,?,?)')
    .run(userId, invoiceId, to, subject, body);
  if (process.env.RESEND_API_KEY) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.MAIL_FROM || 'ChaseUp <onboarding@resend.dev>', to: [to], subject, text: body }),
      });
      if (r.ok) db.prepare('update outbox set delivered=1 where id=?').run(info.lastInsertRowid);
    } catch (e) { console.error('email failed', e.message); }
  }
}

function defaultMessage(inv, user) {
  const sender = user.business_name || user.name || 'us';
  const amt = money(inv.total, inv.currency);
  const d = daysBetween(inv.due_date, today());
  if (d < 0) return `Hi ${inv.client_name},\n\nA friendly heads-up: invoice ${inv.number} for ${amt} is due on ${inv.due_date}.\n\nThanks,\n${sender}`;
  if (d < 7) return `Hi ${inv.client_name},\n\nInvoice ${inv.number} for ${amt} was due on ${inv.due_date}. Could you let us know when we can expect payment?\n\nThanks,\n${sender}`;
  return `Hi ${inv.client_name},\n\nInvoice ${inv.number} for ${amt} is now ${d} days overdue. Please arrange payment at your earliest convenience, or reply if there is an issue.\n\nRegards,\n${sender}`;
}

async function remind(user, ref, message) {
  const row = findInvoice(user.id, ref);
  const inv = shape(row);
  if (!inv.client_email) fail('This invoice has no client_email, so a reminder cannot be sent.');
  if (inv.status === 'paid') fail('This invoice is already paid.');
  const body = (message || row.reminder_message || defaultMessage(inv, user)) + `\n\nView and pay: ${inv.public_url}`;
  await sendEmail(user.id, row.id, inv.client_email, `Reminder: ${inv.number} from ${user.business_name || user.name || 'ChaseUp'}`, body);
  db.prepare('update invoices set last_reminded_at=? where id=?').run(new Date().toISOString(), row.id);
  return inv;
}

/* ---------- scheduled reminders: the "keeps working after the chat ends" part ---------- */
const STAGES = [-2, 3, 7, 14]; // days relative to due date
async function runReminders() {
  const rows = db.prepare("select * from invoices where paid_at is null and client_email!=''").all();
  let sent = 0;
  for (const r of rows) {
    const d = daysBetween(r.due_date, today());
    const reached = STAGES.filter((s) => s <= d).length;
    if (reached > r.reminders_sent) {
      db.prepare('update invoices set reminders_sent=? where id=?').run(reached, r.id);
      const user = db.prepare('select * from users where id=?').get(r.user_id);
      try { await remind(user, r.id); sent++; } catch (e) { console.error(e.message); }
    }
  }
  return sent;
}
setInterval(runReminders, 60 * 60 * 1000);
setTimeout(runReminders, 5000);

/* ---------- MCP server: this is the plug between Claude and the app ---------- */
const text = (o) => ({ content: [{ type: 'text', text: typeof o === 'string' ? o : JSON.stringify(o, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return text(await fn(args)); }
  catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; }
};
const itemSchema = z.object({
  description: z.string(), quantity: z.number().positive().default(1), unit_price: z.number().min(0),
});

function buildServer(user) {
  const s = new McpServer({ name: 'chaseup', version: '1.0.0' });

  s.registerTool('create_invoice', {
    title: 'Create invoice',
    description: 'Create an invoice for a client. Returns the invoice with a public payment link the client can open. Extract client, line items, tax and due date from the user\'s message. Optionally write a polite custom reminder_message that ChaseUp will email automatically before and after the due date.',
    inputSchema: {
      client_name: z.string(),
      client_email: z.string().optional().describe('Needed for automatic reminders'),
      items: z.array(itemSchema).min(1),
      currency: z.string().default('INR').describe('ISO code, e.g. INR, USD'),
      tax_percent: z.number().min(0).default(0).describe('e.g. 18 for 18% GST'),
      due_in_days: z.number().int().min(0).optional().describe('Days from today. Default 14'),
      due_date: z.string().optional().describe('YYYY-MM-DD, overrides due_in_days'),
      notes: z.string().optional(),
      reminder_message: z.string().optional().describe('Tone-matched reminder email body, written by you'),
    },
  }, wrap((a) => createInvoice(user.id, a)));

  s.registerTool('list_invoices', {
    title: 'List invoices',
    description: 'List the user\'s invoices with status (unpaid, overdue, paid), totals and public links.',
    inputSchema: { status: z.enum(['all', 'unpaid', 'overdue', 'paid']).default('all') },
  }, wrap(({ status }) => {
    const list = listInvoices(user.id, status);
    const out = list.filter((i) => i.status !== 'paid');
    return { count: list.length, outstanding_by_currency: out.reduce((m, i) => (m[i.currency] = round((m[i.currency] || 0) + i.total), m), {}), invoices: list };
  }));

  s.registerTool('update_invoice', {
    title: 'Update invoice',
    description: 'Change fields on an existing invoice. Only pass the fields to change. If you pass items, it replaces all line items.',
    inputSchema: {
      invoice: z.string().describe('Invoice number like INV-0003'),
      client_name: z.string().optional(), client_email: z.string().optional(),
      items: z.array(itemSchema).optional(), currency: z.string().optional(),
      tax_percent: z.number().min(0).optional(), due_date: z.string().optional(),
      notes: z.string().optional(), reminder_message: z.string().optional(),
    },
  }, wrap(({ invoice, ...patch }) => updateInvoice(user.id, invoice, patch)));

  s.registerTool('mark_paid', {
    title: 'Mark invoice paid',
    description: 'Mark an invoice as paid. This stops all reminders.',
    inputSchema: { invoice: z.string() },
  }, wrap(({ invoice }) => markPaid(user.id, invoice)));

  s.registerTool('send_reminder', {
    title: 'Send reminder now',
    description: 'Email the client a payment reminder right now. Write the message yourself to match the situation and relationship; the payment link is appended automatically.',
    inputSchema: { invoice: z.string(), message: z.string().describe('Email body, without the payment link') },
  }, wrap(({ invoice, message }) => remind(user, invoice, message)));

  return s;
}

/* ---------- web app ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

app.post('/mcp/:token', async (req, res) => {
  const user = db.prepare('select * from users where mcp_token=?').get(req.params.token);
  if (!user) return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Invalid connector URL' }, id: null });
  const server = buildServer(user);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
const no = (req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
app.get('/mcp/:token', no);
app.delete('/mcp/:token', no);

const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]));
function sessionUser(req) {
  const sid = cookies(req).sid;
  if (!sid) return null;
  return db.prepare('select u.* from sessions s join users u on u.id=s.user_id where s.id=?').get(sid) || null;
}
const login = (res, userId) => {
  const sid = rid(24);
  db.prepare('insert into sessions(id,user_id) values(?,?)').run(sid, userId);
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${BASE_URL.startsWith('https') ? '; Secure' : ''}`);
};
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, business_name: u.business_name, upi_id: u.upi_id, mcp_url: `${BASE_URL}/mcp/${u.mcp_token}` });
const guard = (req, res, next) => { const u = sessionUser(req); if (!u) return res.status(401).json({ error: 'Please log in.' }); req.user = u; next(); };
const h = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)); }
  catch (e) { res.status(e.code && e.code < 600 ? e.code : 500).json({ error: e.message }); }
};

app.post('/api/signup', h((req, res) => {
  const { email, password, name } = req.body;
  if (!/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 6) fail('Enter a valid email and a password of at least 6 characters.');
  if (db.prepare('select 1 from users where email=?').get(email.toLowerCase())) fail('That email is already registered.', 409);
  const id = db.prepare('insert into users(email,pass_hash,name,mcp_token) values(?,?,?,?)').run(email.toLowerCase(), hashPw(password), name || '', rid(20)).lastInsertRowid;
  login(res, id);
  return { ok: true };
}));
app.post('/api/login', h((req, res) => {
  const u = db.prepare('select * from users where email=?').get(String(req.body.email || '').toLowerCase());
  if (!u || !checkPw(String(req.body.password || ''), u.pass_hash)) fail('Wrong email or password.', 401);
  login(res, u.id);
  return { ok: true };
}));
app.post('/api/logout', (req, res) => {
  const sid = cookies(req).sid;
  if (sid) db.prepare('delete from sessions where id=?').run(sid);
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
  res.json({ ok: true });
});

app.get('/api/me', guard, h((req) => publicUser(req.user)));
app.put('/api/me', guard, h((req) => {
  const { name, business_name, upi_id } = req.body;
  db.prepare('update users set name=coalesce(?,name), business_name=coalesce(?,business_name), upi_id=coalesce(?,upi_id) where id=?')
    .run(name ?? null, business_name ?? null, upi_id ?? null, req.user.id);
  return publicUser(db.prepare('select * from users where id=?').get(req.user.id));
}));
app.get('/api/invoices', guard, h((req) => listInvoices(req.user.id)));
app.post('/api/invoices', guard, h((req) => createInvoice(req.user.id, req.body)));
app.put('/api/invoices/:id', guard, h((req) => updateInvoice(req.user.id, req.params.id, req.body)));
app.post('/api/invoices/:id/paid', guard, h((req) => markPaid(req.user.id, req.params.id, req.body.paid !== false)));
app.post('/api/invoices/:id/remind', guard, h((req) => remind(req.user, req.params.id, req.body.message)));
app.delete('/api/invoices/:id', guard, h((req) => {
  const row = findInvoice(req.user.id, req.params.id);
  db.prepare('delete from invoices where id=?').run(row.id);
  return { ok: true };
}));
app.post('/api/reminders/run', guard, h(async () => ({ sent: await runReminders() })));
app.get('/api/outbox', guard, h((req) => db.prepare('select * from outbox where user_id=? order by id desc limit 30').all(req.user.id)));

/* public invoice page the client sees */
app.get('/i/:pid', (req, res) => {
  const row = db.prepare('select * from invoices where public_id=?').get(req.params.pid);
  if (!row) return res.status(404).send('Invoice not found.');
  if (!row.viewed_at && !sessionUser(req)) db.prepare('update invoices set viewed_at=? where id=?').run(new Date().toISOString(), row.id);
  const inv = shape(row);
  const u = db.prepare('select * from users where id=?').get(row.user_id);
  const from = u.business_name || u.name || 'Your vendor';
  const upi = inv.currency === 'INR' && u.upi_id && inv.status !== 'paid'
    ? `upi://pay?pa=${encodeURIComponent(u.upi_id)}&pn=${encodeURIComponent(from)}&am=${inv.total}&cu=INR&tn=${encodeURIComponent(inv.number)}` : '';
  const lines = inv.items.map((i) => `<tr><td>${esc(i.description)}</td><td class="n">${i.quantity}</td><td class="n">${money(i.unit_price, inv.currency)}</td><td class="n">${money(i.quantity * i.unit_price, inv.currency)}</td></tr>`).join('');
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(inv.number)} from ${esc(from)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{--paper:#f5f6f2;--ink:#16213a;--mute:#5d667a;--rule:#d8dccf;--paid:#1d7a4b;--late:#c0352b}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 'Instrument Sans',system-ui,sans-serif;padding:32px 16px}
.sheet{max-width:680px;margin:0 auto;background:#fff;border:1px solid var(--rule);padding:40px;position:relative}
h1{font-size:28px;margin:0 0 4px;letter-spacing:-.02em}.mute{color:var(--mute)}
.row{display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap;margin:24px 0}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{text-align:left;padding:10px 0;border-bottom:1px solid var(--rule)}th{font-weight:500;color:var(--mute);font-size:14px}
.n{text-align:right;font-variant-numeric:tabular-nums}.tot td{border:0;padding:4px 0}.grand td{font-size:22px;font-weight:700;padding-top:12px}
.stamp{position:absolute;top:36px;right:36px;border:3px solid;padding:2px 14px;font-weight:700;font-size:22px;transform:rotate(6deg);border-radius:4px}
.paid{color:var(--paid)}.overdue{color:var(--late)}
.pay{display:inline-block;margin-top:28px;background:var(--ink);color:#fff;padding:14px 26px;text-decoration:none;font-weight:600;border-radius:6px}
.pay:focus-visible{outline:3px solid #6b8cff;outline-offset:3px}
</style></head><body><main class="sheet">
${inv.status !== 'unpaid' ? `<div class="stamp ${inv.status}">${inv.status === 'paid' ? 'Paid' : 'Overdue'}</div>` : ''}
<h1>${esc(inv.number)}</h1><div class="mute">from ${esc(from)}</div>
<div class="row"><div><div class="mute">Billed to</div><strong>${esc(inv.client_name)}</strong></div>
<div><div class="mute">Due</div><strong>${esc(inv.due_date)}</strong></div></div>
<table><thead><tr><th>Item</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Amount</th></tr></thead><tbody>${lines}</tbody></table>
<table class="tot"><tr><td class="mute">Subtotal</td><td class="n">${money(inv.subtotal, inv.currency)}</td></tr>
${inv.tax_percent ? `<tr><td class="mute">Tax (${inv.tax_percent}%)</td><td class="n">${money(inv.tax, inv.currency)}</td></tr>` : ''}
<tr class="grand"><td>Total</td><td class="n">${money(inv.total, inv.currency)}</td></tr></table>
${inv.notes ? `<p class="mute">${esc(inv.notes)}</p>` : ''}
${upi ? `<a class="pay" href="${upi}">Pay ${money(inv.total, inv.currency)} with UPI</a><p class="mute">Opens your UPI app. UPI ID: ${esc(u.upi_id)}</p>` : ''}
${inv.status === 'paid' ? `<p class="paid"><strong>Paid on ${esc(inv.paid_at.slice(0, 10))}. Thank you.</strong></p>` : ''}
</main></body></html>`);
});

app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', sessionUser(req) ? 'app.html' : 'login.html'));
});
app.get('/health', (req, res) => res.send('ok'));

/* seeded test login for reviewers */
(function seed() {
  const email = (process.env.DEMO_EMAIL || 'demo@chaseup.app').toLowerCase();
  if (db.prepare('select 1 from users where email=?').get(email)) return;
  const id = db.prepare('insert into users(email,pass_hash,name,business_name,upi_id,mcp_token) values(?,?,?,?,?,?)')
    .run(email, hashPw(process.env.DEMO_PASSWORD || 'demo1234'), 'Demo Freelancer', 'Demo Design Studio', 'demo@upi', rid(20)).lastInsertRowid;
  createInvoice(id, { client_name: 'Acme Pvt Ltd', client_email: 'accounts@acme.test', items: [{ description: 'Brand identity', quantity: 1, unit_price: 45000 }], tax_percent: 18, due_in_days: -9 });
  createInvoice(id, { client_name: 'Rahul Verma', items: [{ description: 'Logo design', quantity: 3, unit_price: 8000 }], due_in_days: 10 });
})();

app.use(express.static(path.join(__dirname, 'public'), { index: false }));
app.listen(PORT, () => console.log(`ChaseUp running on ${BASE_URL}`));
