/* Sunaar — Live Stock (local website)
 *
 * Reads the live stock of every showroom from JewelDB (MSSQL) and serves a
 * filterable catalogue with piece photos on http://localhost:5180.
 *
 *   Stock  : EXEC SP_StockReportsAllBranchsInHo   (one row per tag, ~70 s)
 *            kept in memory, refreshed every REFRESH_MIN minutes.
 *   Photos : EXEC SP_GetStockImages @TagId = <tag>  (on demand)
 *            converted to WebP and cached on disk under ./cache.
 *
 * Read-only: nothing is written to JewelDB or to the ERP Postgres.
 *
 * Connection: SQL_* are read from the env file named by STOCK_ENV_FILE
 * (on the VPS: /opt/sunaar-erp/backend/.env, so credentials never leave the
 * server), else from ./.env (local run through an SSH tunnel).
 * Port: STOCK_PORT (default 5180) — PORT is ignored so the backend's own
 * PORT in its .env can never collide with this site.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import sql from 'mssql';
import sharp from 'sharp';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: process.env.STOCK_ENV_FILE || path.join(ROOT, '.env') });

const PORT = Number(process.env.STOCK_PORT || 5180);
const REFRESH_MS = Number(process.env.REFRESH_MIN || 30) * 60_000;
const CACHE_DIR = path.join(ROOT, 'cache');
fs.mkdirSync(path.join(CACHE_DIR, 'thumb'), { recursive: true });
fs.mkdirSync(path.join(CACHE_DIR, 'full'), { recursive: true });

/* ── MSSQL ────────────────────────────────────────────────────────────── */
const sqlConfig = {
    server: process.env.SQL_SERVER,
    database: process.env.SQL_DATABASE,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    port: Number(process.env.SQL_PORT || 1433),
    pool: { max: 6, min: 0, idleTimeoutMillis: 60_000, acquireTimeoutMillis: 30_000 },
    options: {
        encrypt: process.env.SQL_ENCRYPT === 'true',
        trustServerCertificate: process.env.SQL_TRUST_CERT !== 'false',
        enableArithAbort: true,
        requestTimeout: 600_000,
        connectTimeout: 30_000,
    },
};

let poolPromise = null;
const getPool = async () => {
    if (!poolPromise) {
        poolPromise = new sql.ConnectionPool(sqlConfig).connect().then((p) => {
            p.on('error', () => { poolPromise = null; });
            return p;
        }).catch((e) => { poolPromise = null; throw e; });
    }
    const p = await poolPromise;
    if (!p.connected) { poolPromise = null; return getPool(); }
    return p;
};

const exec = async (proc, inputs = {}, attempt = 1) => {
    try {
        const req = (await getPool()).request();
        for (const [k, [type, v]] of Object.entries(inputs)) req.input(k, type, v);
        return await req.execute(proc);
    } catch (err) {
        const transient = /socket|closed|reset|timeout|connect/i.test(`${err.code} ${err.message}`);
        if (transient && attempt < 2) { poolPromise = null; return exec(proc, inputs, attempt + 1); }
        throw err;
    }
};

/* ── column detection (same patterns as backend stockStorage.service) ── */
const PATTERNS = {
    tag:      /^tag[\s_-]?(id|no|number|num|code)?$/i,
    branch:   /^(location|loc|branch|br)([\s_-]?(code|id|name))?$/i,
    category: /^(item|stock|product|main|sub)?[\s_-]?(categ[a-z]*ry|type|grp|group)$/i,
    product:  /^(product|item[\s_-]?name|design|description|item|style)$/i,
    nw:       /^(nw|nwt|net[\s_-]?(wt|weight))$/i,
    gw:       /^(gw|gwt|gross[\s_-]?(wt|weight))\.?$/i,   // SP sends "GWt."
    karat:    /^(kt|karat|purity)$/i,
    diamond:  /^(carat|cts|dmdwt|dia[\s_-]?wt|diamond[\s_-]?(wt|weight))$/i,
    vendor:   /^vend[oe]r([\s_-]?name)?$/i,
    age:      /^age([\s_-]?ho)?$/i,
    mfg:      /^mfg[\s_-]?type$/i,
    qty:      /^qty$/i,
    value:    /^stock[\s_-]?value$/i,
};
/* Never sent to the browser: vendor, age in stock, cost / making / sale amounts. */
const HIDDEN_FIELD = /^(vend[oe]r|age|stock[\s_-]?value|mfg[\s_-]?(rate|amt)|mkg|gs(pur|sale)amt|.*(amt|amount|rate|cost|price|value)\.?$)/i;
const SUMMARY = new Set(['TOTAL', 'GRAND TOTAL', 'GRAND_TOTAL', 'GRANDTOTAL', 'SUB TOTAL', 'SUBTOTAL', 'SUB_TOTAL', 'SUMMARY', 'TOTALS']);

const detectColumns = (cols) => {
    const map = {};
    for (const [key, re] of Object.entries(PATTERNS)) {
        const hit = cols.find((c) => re.test(String(c).trim()) && !Object.values(map).includes(c));
        if (hit) map[key] = hit;
    }
    return map;
};

const num = (v) => {
    if (v == null || v === '') return null;
    const n = Number(String(v).replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
};
const str = (v) => (v == null ? '' : String(v).trim());
const normKarat = (v) => {
    const s = str(v).toUpperCase().replace(/\s+/g, '');
    if (!s) return '';
    const m = s.match(/^(\d{1,2})(K|KT|CT)?$/);
    return m ? `${m[1]}K` : s;
};

/* ── stock state ──────────────────────────────────────────────────────── */
const state = {
    items: [],
    columns: [],
    colMap: {},
    fetchedAt: null,
    tookMs: null,
    refreshing: false,
    error: null,
};

const loadStock = async () => {
    if (state.refreshing) return;
    state.refreshing = true;
    const t0 = Date.now();
    console.log('  · stock: running SP_StockReportsAllBranchsInHo …');
    try {
        const r = await exec('SP_StockReportsAllBranchsInHo');
        const rows = r.recordset || [];
        const columns = rows.length ? Object.keys(rows[0]) : [];
        const cm = detectColumns(columns);
        if (!cm.tag || !cm.branch) throw new Error(`Tag/Location column not found in SP output (columns: ${columns.join(', ')})`);

        const seen = new Set();
        const items = [];
        for (const row of rows) {
            const tag = str(row[cm.tag]);
            if (!tag || SUMMARY.has(tag.toUpperCase())) continue;
            if (cm.category && SUMMARY.has(str(row[cm.category]).toUpperCase())) continue;
            const branch = str(row[cm.branch]).toUpperCase();
            const id = `${branch}|${tag}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const raw = {};
            for (const c of columns) {
                if (HIDDEN_FIELD.test(String(c).trim())) continue;
                const v = row[c];
                raw[c] = v instanceof Date ? v.toISOString().slice(0, 10) : Buffer.isBuffer(v) ? '[binary]' : v;
            }
            items.push({
                id, tag, branch,
                category: str(cm.category && row[cm.category]) || 'Uncategorised',
                product: str(cm.product && row[cm.product]),
                karat: normKarat(cm.karat && row[cm.karat]),
                nw: num(cm.nw && row[cm.nw]),
                gw: num(cm.gw && row[cm.gw]),
                diamond: num(cm.diamond && row[cm.diamond]),
                vendor: str(cm.vendor && row[cm.vendor]),
                mfg: str(cm.mfg && row[cm.mfg]),
                age: num(cm.age && row[cm.age]),
                raw,
            });
        }
        Object.assign(state, { items, columns, colMap: cm, fetchedAt: new Date(), tookMs: Date.now() - t0, error: null });
        console.log(`  · stock: ${items.length} pieces from ${rows.length} rows in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
        console.log(`  · columns: ${columns.join(', ')}`);
        console.log(`  · mapped : ${JSON.stringify(cm)}`);
    } catch (err) {
        state.error = err.message;
        console.error('  ✗ stock load failed:', err.message);
    } finally {
        state.refreshing = false;
    }
};

/* ── filtering + facets ───────────────────────────────────────────────── */
const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

/* Ready-made weight ranges shown as one-click chips (grams, max exclusive). */
const WEIGHT_RANGES = [
    { key: '0-2', min: 0, max: 2 },
    { key: '2-5', min: 2, max: 5 },
    { key: '5-10', min: 5, max: 10 },
    { key: '10-20', min: 10, max: 20 },
    { key: '20-50', min: 20, max: 50 },
    { key: '50+', min: 50, max: null },
];
const weightOf = (it, basis) => (basis === 'gw' ? it.gw : it.nw);

const buildFilter = (q) => {
    const basis = q.wt === 'gw' ? 'gw' : 'nw';
    const f = {
        branch: new Set(list(q.branch)),
        category: new Set(list(q.category)),
        product: new Set(list(q.product)),
        karat: new Set(list(q.karat)),
        mfg: new Set(list(q.mfg)),
        minW: num(q.minW),
        maxW: num(q.maxW),
        text: str(q.q).toLowerCase(),
        noPhoto: q.photo === 'hide-missing',
    };
    const tests = {
        branch: (it) => !f.branch.size || f.branch.has(it.branch),
        category: (it) => !f.category.size || f.category.has(it.category),
        product: (it) => !f.product.size || f.product.has(it.product || 'NA'),
        karat: (it) => !f.karat.size || f.karat.has(it.karat || 'NA'),
        mfg: (it) => !f.mfg.size || f.mfg.has(it.mfg || 'NA'),
        // min inclusive, max exclusive, so the ready ranges (2–5, 5–10 …) never count a piece twice
        weight: (it) => {
            if (f.minW == null && f.maxW == null) return true;
            const w = weightOf(it, basis);
            return w != null && (f.minW == null || w >= f.minW) && (f.maxW == null || w < f.maxW);
        },
        text: (it) => !f.text || it.tag.toLowerCase().includes(f.text) || it.product.toLowerCase().includes(f.text)
            || it.category.toLowerCase().includes(f.text),
        photo: (it) => !f.noPhoto || !noImage.has(it.tag),
    };
    Object.defineProperty(tests, 'basis', { value: basis, enumerable: false });
    return tests;
};

/* Piece count per ready weight range, with every other filter applied. */
const weightFacet = (items, tests) => {
    const counts = WEIGHT_RANGES.map(() => 0);
    for (const it of items) {
        if (!passes(it, tests, 'weight')) continue;
        const w = weightOf(it, tests.basis);
        if (w == null) continue;
        const i = WEIGHT_RANGES.findIndex((r) => w >= r.min && (r.max == null || w < r.max));
        if (i >= 0) counts[i] += 1;
    }
    return WEIGHT_RANGES.map((r, i) => ({ ...r, count: counts[i] }));
};

const passes = (it, tests, skip) => {
    for (const [k, t] of Object.entries(tests)) if (k !== skip && !t(it)) return false;
    return true;
};

const facet = (items, tests, key, getter) => {
    const counts = new Map();
    for (const it of items) {
        if (!passes(it, tests, key)) continue;
        const v = getter(it);
        counts.set(v, (counts.get(v) || 0) + 1);
    }
    return [...counts.entries()].map(([value, count]) => ({ value, count }));
};

/* What the browser gets for one piece. Vendor and age stay on the server. */
const publicItem = (it, withRaw) => {
    const { raw, vendor, age, ...rest } = it;
    return { ...rest, noPhoto: noImage.has(it.tag), ...(withRaw ? { raw } : {}) };
};

const SORTS = {
    'tag': (a, b) => a.tag.localeCompare(b.tag, undefined, { numeric: true }),
    'weight-desc': (a, b) => (b.nw ?? -1) - (a.nw ?? -1),
    'weight-asc': (a, b) => (a.nw ?? Infinity) - (b.nw ?? Infinity),
};

/* ── photos ───────────────────────────────────────────────────────────── */
const noImage = new Set(
    fs.readdirSync(path.join(CACHE_DIR, 'thumb')).filter((f) => f.endsWith('.none')).map((f) => f.slice(0, -5)),
);
const inflight = new Map();
let active = 0;
const waiters = [];
const MAX_IMAGE_CALLS = 4;
const withSlot = async (fn) => {
    if (active >= MAX_IMAGE_CALLS) await new Promise((r) => waiters.push(r));
    active += 1;
    try { return await fn(); } finally { active -= 1; waiters.shift()?.(); }
};

const safeTag = (t) => String(t).replace(/[^A-Za-z0-9_-]/g, '_');

const toBuffer = (v) => {
    if (v == null) return null;
    if (Buffer.isBuffer(v)) return v.length ? v : null;
    const s = String(v).trim().replace(/^data:[^;]+;base64,/, '');
    return /^[A-Za-z0-9+/=\r\n]+$/.test(s) && s.length > 32 ? Buffer.from(s, 'base64') : null;
};

/* sharp (libvips) cannot read BMP, and some JewelDB photos are 900 KB BMPs.
 * Decode uncompressed / bitfield BMPs (8, 24, 32 bpp) to raw RGB ourselves. */
const decodeBmp = (b) => {
    const dataOffset = b.readUInt32LE(10);
    const headerSize = b.readUInt32LE(14);
    const width = b.readInt32LE(18);
    const rawHeight = b.readInt32LE(22);
    const bpp = b.readUInt16LE(28);
    const compression = headerSize >= 40 ? b.readUInt32LE(30) : 0;
    if (![0, 3].includes(compression) || ![8, 24, 32].includes(bpp) || width <= 0 || !rawHeight) {
        throw new Error(`unsupported BMP (bpp=${bpp}, compression=${compression})`);
    }
    const height = Math.abs(rawHeight);
    const topDown = rawHeight < 0;
    const stride = Math.ceil((width * bpp) / 32) * 4;
    let palette = null;
    if (bpp === 8) {
        const colors = (headerSize >= 40 && b.readUInt32LE(46)) || 256;
        palette = b.subarray(14 + headerSize, 14 + headerSize + colors * 4);
    }
    const out = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
        const row = dataOffset + (topDown ? y : height - 1 - y) * stride;
        for (let x = 0; x < width; x += 1) {
            const o = (y * width + x) * 3;
            let p;
            if (bpp === 8) p = b[row + x] * 4, out[o] = palette[p + 2], out[o + 1] = palette[p + 1], out[o + 2] = palette[p];
            else p = row + x * (bpp / 8), out[o] = b[p + 2], out[o + 1] = b[p + 1], out[o + 2] = b[p];
        }
    }
    return { data: out, width, height };
};

const openImage = (buf) => {
    if (buf[0] === 0x42 && buf[1] === 0x4d) {
        const { data, width, height } = decodeBmp(buf);
        return sharp(data, { raw: { width, height, channels: 3 } });
    }
    return sharp(buf, { failOn: 'none' }).rotate();
};

const fetchImage = (tag) => {
    if (inflight.has(tag)) return inflight.get(tag);
    const p = withSlot(async () => {
        const base = safeTag(tag);
        const r = await exec('SP_GetStockImages', { TagId: [sql.NVarChar(50), tag] });
        const row = (r.recordset || []).find((x) => toBuffer(x.IMAGE));
        const buf = row && toBuffer(row.IMAGE);
        if (!buf) {
            fs.writeFileSync(path.join(CACHE_DIR, 'thumb', `${base}.none`), '');
            noImage.add(tag);
            return false;
        }
        let img;
        try {
            img = openImage(buf);
            await img.clone().metadata();
        } catch (err) {
            // Undecodable bytes: remember it so the SP is not called again for this tag.
            console.error(`  ✗ image ${tag}: ${err.message} — marked as no photo`);
            fs.writeFileSync(path.join(CACHE_DIR, 'thumb', `${base}.none`), '');
            noImage.add(tag);
            return false;
        }
        await img.clone().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 78 }).toFile(path.join(CACHE_DIR, 'thumb', `${base}.webp`));
        await img.clone().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 86 }).toFile(path.join(CACHE_DIR, 'full', `${base}.webp`));
        return true;
    }).finally(() => inflight.delete(tag));
    inflight.set(tag, p);
    return p;
};

/* ── staff login ──────────────────────────────────────────────────────────
 * Users live in an htpasswd file (STOCK_USERS_FILE; on the VPS the same
 * /etc/nginx/.htpasswd-stock that set-login.sh writes), hashed with
 * `openssl passwd -apr1`. A signed, HttpOnly cookie keeps a person signed in.
 */
const USERS_FILE = process.env.STOCK_USERS_FILE || path.join(ROOT, 'users.htpasswd');
const SESSION_COOKIE = 'sst_session';
const SESSION_HOURS = 12;
const REMEMBER_DAYS = 30;

const sessionSecret = (() => {
    const file = path.join(CACHE_DIR, '.session-secret');
    try { return fs.readFileSync(file); } catch { /* first run */ }
    const s = crypto.randomBytes(32);
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
})();

const readUsers = () => {
    try {
        return new Map(fs.readFileSync(USERS_FILE, 'utf8').split(/\r?\n/)
            .map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes(':'))
            .map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1)]));
    } catch { return new Map(); }
};

/* Apache "$apr1$" MD5-crypt, as made by `openssl passwd -apr1` / htpasswd -m. */
const APR_ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const apr1 = (password, salt) => {
    const md5 = (...parts) => { const h = crypto.createHash('md5'); for (const x of parts) h.update(x); return h.digest(); };
    const pw = Buffer.from(password, 'utf8');
    const sl = Buffer.from(salt, 'utf8');
    let fin = md5(pw, sl, pw);
    const ctx = [pw, Buffer.from('$apr1$'), sl];
    for (let n = pw.length; n > 0; n -= 16) ctx.push(fin.subarray(0, Math.min(16, n)));
    for (let i = pw.length; i; i >>= 1) ctx.push(i & 1 ? Buffer.from([0]) : pw.subarray(0, 1));
    fin = md5(...ctx);
    for (let i = 0; i < 1000; i += 1) {
        const parts = [];
        parts.push(i & 1 ? pw : fin);
        if (i % 3) parts.push(sl);
        if (i % 7) parts.push(pw);
        parts.push(i & 1 ? fin : pw);
        fin = md5(...parts);
    }
    const to64 = (v, n) => { let r = ''; while (n-- > 0) { r += APR_ITOA64[v & 0x3f]; v >>= 6; } return r; };
    const f = fin;
    return `$apr1$${salt}$${to64((f[0] << 16) | (f[6] << 8) | f[12], 4)}${to64((f[1] << 16) | (f[7] << 8) | f[13], 4)}`
        + `${to64((f[2] << 16) | (f[8] << 8) | f[14], 4)}${to64((f[3] << 16) | (f[9] << 8) | f[15], 4)}`
        + `${to64((f[4] << 16) | (f[10] << 8) | f[5], 4)}${to64(f[11], 2)}`;
};

const checkPassword = (user, password) => {
    const hash = readUsers().get(String(user || '').trim().toLowerCase());
    const m = hash && hash.match(/^\$apr1\$([^$]{1,8})\$/);
    // Compare against a dummy hash when the user is unknown, so timing does not reveal which IDs exist.
    const expected = Buffer.from(m ? hash : '$apr1$xxxxxxxx$xxxxxxxxxxxxxxxxxxxxxx');
    const actual = Buffer.from(apr1(String(password || ''), m ? m[1] : 'xxxxxxxx'));
    return Boolean(m) && expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

const sign = (data) => crypto.createHmac('sha256', sessionSecret).update(data).digest('base64url');
const makeSession = (user, ms) => {
    const body = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + ms })).toString('base64url');
    return `${body}.${sign(body)}`;
};
const readSession = (req) => {
    const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    if (!raw) return null;
    const [body, mac] = raw.slice(SESSION_COOKIE.length + 1).split('.');
    if (!body || !mac) return null;
    const good = Buffer.from(sign(body));
    const got = Buffer.from(mac);
    if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) return null;
    try {
        const s = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        // A user removed from the file is signed out on their next request.
        return s.exp > Date.now() && readUsers().has(s.u) ? s : null;
    } catch { return null; }
};
const setCookie = (req, res, value, maxAgeSec) => {
    const secure = req.secure ? '; Secure' : '';
    res.append('Set-Cookie', `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
};

/* Simple brute-force guard: 8 wrong passwords from one address → wait 15 minutes. */
const failures = new Map();
const LOCK_MS = 15 * 60_000;
const tooManyTries = (ip) => {
    const f = failures.get(ip);
    if (!f) return false;
    if (Date.now() - f.first > LOCK_MS) { failures.delete(ip); return false; }
    return f.count >= 8;
};
const noteFailure = (ip) => {
    const f = failures.get(ip);
    if (!f || Date.now() - f.first > LOCK_MS) failures.set(ip, { first: Date.now(), count: 1 });
    else f.count += 1;
};

/* ── HTTP ─────────────────────────────────────────────────────────────── */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // nginx on the same box sets X-Forwarded-Proto / -For

const PUBLIC_DIR = path.join(ROOT, 'public');
const OPEN_PATHS = /^\/(login(\.html)?|login\.css|login\.js|fonts\.css|brand\/[\w.-]+|favicon\.(svg|ico))$/;

app.post('/api/login', express.urlencoded({ extended: false, limit: '4kb' }), express.json({ limit: '4kb' }), (req, res) => {
    const ip = req.ip;
    if (tooManyTries(ip)) return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.' });
    const { user, password, remember } = req.body || {};
    if (!checkPassword(user, password)) {
        noteFailure(ip);
        return res.status(401).json({ error: 'That user ID and password do not match.' });
    }
    failures.delete(ip);
    const id = String(user).trim().toLowerCase();
    const ms = remember ? REMEMBER_DAYS * 86_400_000 : SESSION_HOURS * 3_600_000;
    setCookie(req, res, makeSession(id, ms), Math.floor(ms / 1000));
    console.log(`  · login: ${id} from ${ip}`);
    res.json({ ok: true, user: id });
});

app.post('/api/logout', (req, res) => {
    setCookie(req, res, '', 0);
    res.json({ ok: true });
});

app.use((req, res, next) => {
    if (OPEN_PATHS.test(req.path)) return next();
    const s = readSession(req);
    if (s) { req.user = s.u; return next(); }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sign in again.' });
    const nextUrl = req.originalUrl && req.originalUrl !== '/' ? `?next=${encodeURIComponent(req.originalUrl)}` : '';
    return res.redirect(302, `/login${nextUrl}`);
});

app.get('/login', (req, res) => {
    if (readSession(req)) return res.redirect(302, '/');
    res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});
app.get('/api/me', (req, res) => res.json({ user: req.user }));

app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

app.get('/api/status', (_req, res) => {
    res.json({
        pieces: state.items.length,
        fetchedAt: state.fetchedAt,
        tookMs: state.tookMs,
        refreshing: state.refreshing,
        error: state.error,
        refreshMinutes: REFRESH_MS / 60_000,
        columns: state.columns,
        mapped: state.colMap,
    });
});

app.post('/api/refresh', (_req, res) => {
    loadStock();
    res.json({ started: true });
});

app.get('/api/stock', (req, res) => {
    const tests = buildFilter(req.query);
    const all = state.items;
    const hits = all.filter((it) => passes(it, tests));
    const b = tests.basis;
    const sorter = req.query.sort === 'weight-desc' ? (x, y) => (weightOf(y, b) ?? -1) - (weightOf(x, b) ?? -1)
        : req.query.sort === 'weight-asc' ? (x, y) => (weightOf(x, b) ?? Infinity) - (weightOf(y, b) ?? Infinity)
        : SORTS[req.query.sort] || SORTS.tag;
    hits.sort(sorter);

    const page = Math.max(Number(req.query.page) || 1, 1);
    const size = Math.min(Math.max(Number(req.query.size) || 60, 1), 200);
    const slice = hits.slice((page - 1) * size, page * size).map((it) => publicItem(it, false));

    const totalNw = hits.reduce((s, it) => s + (it.nw || 0), 0);
    const totalGw = hits.reduce((s, it) => s + (it.gw || 0), 0);
    res.json({
        total: hits.length,
        totalNw: Math.round(totalNw * 1000) / 1000,
        totalGw: Math.round(totalGw * 1000) / 1000,
        page, size,
        items: slice,
        facets: {
            branch: facet(all, tests, 'branch', (it) => it.branch),
            category: facet(all, tests, 'category', (it) => it.category),
            product: facet(all, tests, 'product', (it) => it.product || 'NA'),
            weight: weightFacet(all, tests),
            karat: facet(all, tests, 'karat', (it) => it.karat || 'NA'),
            mfg: facet(all, tests, 'mfg', (it) => it.mfg || 'NA'),
        },
    });
});

app.get('/api/item/:branch/:tag', (req, res) => {
    const it = state.items.find((x) => x.branch === req.params.branch && x.tag === req.params.tag);
    if (!it) return res.status(404).json({ error: 'Not in current stock' });
    res.json(publicItem(it, true));
});

app.get('/api/image/:size/:tag', async (req, res) => {
    const size = req.params.size === 'full' ? 'full' : 'thumb';
    const tag = req.params.tag;
    const file = path.join(CACHE_DIR, size, `${safeTag(tag)}.webp`);
    try {
        if (!fs.existsSync(file)) {
            if (noImage.has(tag)) return res.status(404).end();
            const ok = await fetchImage(tag);
            if (!ok) return res.status(404).end();
        }
        res.set('Cache-Control', 'private, max-age=86400'); // behind login: browser cache only
        res.type('image/webp').sendFile(file);
    } catch (err) {
        console.error(`  ✗ image ${tag}:`, err.message);
        res.status(502).end();
    }
});

app.listen(PORT, '127.0.0.1', () => {
    console.log(`\n  Sunaar Live Stock  →  http://localhost:${PORT}`);
    console.log(`  SQL: ${sqlConfig.server}:${sqlConfig.port} / ${sqlConfig.database || '(no database set)'}\n`);
    if (!sqlConfig.user || !sqlConfig.password) {
        state.error = 'SQL credentials missing — set STOCK_ENV_FILE to the backend .env, or fill SQL_USER / SQL_PASSWORD in ./.env.';
        console.error(`  ✗ ${state.error}`);
        return;
    }
    loadStock();
    setInterval(loadStock, REFRESH_MS);
});
