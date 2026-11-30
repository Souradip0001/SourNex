import crypto from 'node:crypto';
import { neon } from '@neondatabase/serverless';

export const SESSION_COOKIE_NAME = 'snx_session';
export const OAUTH_STATE_COOKIE = 'snx_oauth_state';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

let cachedSql = null;
let schemaReadyPromise = null;

export function getSql() {
    const dbUrl = (process.env.DATABASE_URL || '').trim();
    if (!dbUrl) {
        return null;
    }
    if (!cachedSql) {
        cachedSql = neon(dbUrl);
    }
    return cachedSql;
}

export async function ensureSchema(sql) {
    if (!sql) {
        throw new Error('DATABASE_URL is not configured.');
    }
    if (!schemaReadyPromise) {
        schemaReadyPromise = (async () => {
            await sql`
                CREATE TABLE IF NOT EXISTS snx_users (
                    id TEXT PRIMARY KEY,
                    email TEXT NOT NULL UNIQUE,
                    username TEXT NOT NULL,
                    username_lower TEXT NOT NULL UNIQUE,
                    dob TEXT,
                    password_hash TEXT,
                    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
                    google_id TEXT UNIQUE,
                    github_id TEXT UNIQUE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `;
            await sql`
                CREATE TABLE IF NOT EXISTS snx_otps (
                    id TEXT PRIMARY KEY,
                    email TEXT NOT NULL,
                    purpose TEXT NOT NULL,
                    code_hash TEXT NOT NULL,
                    expires_at TIMESTAMPTZ NOT NULL,
                    attempts INT NOT NULL DEFAULT 0,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `;
            await sql`
                CREATE TABLE IF NOT EXISTS snx_conversations (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES snx_users(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    active_model TEXT,
                    compressed_memory TEXT,
                    is_compressed BOOLEAN NOT NULL DEFAULT FALSE,
                    last_responded_model TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `;
            await sql`
                CREATE INDEX IF NOT EXISTS idx_snx_conversations_user_updated
                ON snx_conversations (user_id, updated_at DESC)
            `;
            await sql`
                CREATE TABLE IF NOT EXISTS snx_messages (
                    id TEXT PRIMARY KEY,
                    conversation_id TEXT NOT NULL REFERENCES snx_conversations(id) ON DELETE CASCADE,
                    user_id TEXT NOT NULL REFERENCES snx_users(id) ON DELETE CASCADE,
                    role TEXT NOT NULL,
                    model_id TEXT,
                    model_name TEXT,
                    model_short TEXT,
                    content TEXT NOT NULL,
                    layer_num INT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            `;
            await sql`
                CREATE INDEX IF NOT EXISTS idx_snx_messages_conv_created
                ON snx_messages (conversation_id, created_at ASC)
            `;
            await sql`
                CREATE TABLE IF NOT EXISTS snx_rate_limits (
                    bucket TEXT PRIMARY KEY,
                    count INT NOT NULL DEFAULT 1,
                    reset_at TIMESTAMPTZ NOT NULL
                )
            `;
        })().catch((err) => {
            schemaReadyPromise = null;
            throw err;
        });
    }
    await schemaReadyPromise;
}

export function getClientIp(req) {
    const vercelIp = req.headers['x-vercel-forwarded-for'];
    if (typeof vercelIp === 'string' && vercelIp.trim()) {
        return vercelIp.split(',')[0].trim();
    }
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

export async function checkDbRateLimit(sql, bucketKey, maxRequests, windowMs) {
    const now = Date.now();
    const nextResetIso = new Date(now + windowMs).toISOString();
    const rows = await sql`
        INSERT INTO snx_rate_limits (bucket, count, reset_at)
        VALUES (${bucketKey}, 1, ${nextResetIso}::timestamptz)
        ON CONFLICT (bucket) DO UPDATE SET
            count = CASE
                WHEN snx_rate_limits.reset_at <= NOW() THEN 1
                ELSE snx_rate_limits.count + 1
            END,
            reset_at = CASE
                WHEN snx_rate_limits.reset_at <= NOW() THEN ${nextResetIso}::timestamptz
                ELSE snx_rate_limits.reset_at
            END
        RETURNING count, reset_at
    `;
    const row = rows[0];
    const allowed = Number(row.count) <= maxRequests;
    const retryAfterSeconds = Math.max(1, Math.ceil((new Date(row.reset_at).getTime() - now) / 1000));
    return { allowed, count: Number(row.count), retryAfterSeconds };
}

export async function pruneExpiredSecurityRows(sql) {
    try {
        await sql`DELETE FROM snx_otps WHERE expires_at < NOW()`;
        await sql`DELETE FROM snx_rate_limits WHERE reset_at < NOW()`;
    } catch {
        // Non-critical background cleanup
    }
}

export async function verifyTurnstileToken(token, remoteIp) {
    const siteKey = (process.env.TURNSTILE_SITE_KEY || '').trim();
    const secretKey = (process.env.TURNSTILE_SECRET_KEY || '').trim();
    if (!siteKey || !secretKey) {
        return { ok: true, skipped: true };
    }
    if (typeof token !== 'string' || !token.trim()) {
        return { ok: false, error: 'Please complete the security CAPTCHA check.' };
    }

    const formData = new URLSearchParams();
    formData.append('secret', secretKey);
    formData.append('response', token.trim());
    if (remoteIp && remoteIp !== 'unknown') {
        formData.append('remoteip', remoteIp);
    }

    const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formData.toString(),
        signal: AbortSignal.timeout(8000)
    });
    if (!verifyRes.ok) {
        return { ok: false, error: 'CAPTCHA verification service unavailable. Please retry.' };
    }
    const outcome = await verifyRes.json();
    if (!outcome.success) {
        return { ok: false, error: 'CAPTCHA verification failed. Please retry.' };
    }
    return { ok: true };
}

function getAllowedHostSet(req) {
    const allowed = new Set(['sournexz.vercel.app']);
    if (typeof req.headers.host === 'string' && /^[a-zA-Z0-9.:-]+$/.test(req.headers.host.trim())) {
        allowed.add(req.headers.host.trim().toLowerCase());
    }
    const configured = (process.env.ALLOWED_ORIGIN || 'https://sournexz.vercel.app')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    for (const entry of configured) {
        try {
            const parsed = new URL(entry);
            allowed.add(parsed.host.toLowerCase());
        } catch {
            // Ignore malformed configured origin entries
        }
    }
    return allowed;
}

export function isOriginAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;

    const host = req.headers.host;
    if (host && (origin === `https://${host}` || origin === `http://${host}`)) {
        return true;
    }

    const configured = (process.env.ALLOWED_ORIGIN || 'https://sournexz.vercel.app')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    if (configured.includes(origin)) return true;

    try {
        const parsed = new URL(origin);
        if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
            return true;
        }
    } catch {
        return false;
    }

    return false;
}

export function isCsrfSafe(req) {
    const origin = req.headers.origin;
    if (origin) {
        return isOriginAllowed(req);
    }
    if (req.headers['x-requested-with'] === 'SourNex') {
        return true;
    }
    const referer = req.headers.referer;
    if (typeof referer === 'string' && referer) {
        try {
            const refOrigin = new URL(referer).origin;
            return isOriginAllowed({ headers: { ...req.headers, origin: refOrigin } });
        } catch {
            return false;
        }
    }
    return false;
}

export function applyCorsHeaders(req, res, methods = 'GET, POST, DELETE, OPTIONS') {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(req)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
    } else if (!origin) {
        res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || 'https://sournexz.vercel.app');
    }
    res.setHeader('Access-Control-Allow-Methods', methods);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
}

export function getBaseUrl(req) {
    const allowedHosts = getAllowedHostSet(req);
    const forwardedHostRaw = req.headers['x-forwarded-host'];
    const forwardedHost = typeof forwardedHostRaw === 'string'
        ? forwardedHostRaw.split(',')[0].trim().toLowerCase()
        : '';
    const directHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';

    let safeHost = 'sournexz.vercel.app';
    if (forwardedHost && (allowedHosts.has(forwardedHost) || forwardedHost.startsWith('localhost:') || forwardedHost === 'localhost' || forwardedHost.startsWith('127.0.0.1'))) {
        safeHost = forwardedHost;
    } else if (directHost && (allowedHosts.has(directHost) || directHost.startsWith('localhost:') || directHost === 'localhost' || directHost.startsWith('127.0.0.1'))) {
        safeHost = directHost;
    }

    const isLocal = safeHost.startsWith('localhost') || safeHost.startsWith('127.0.0.1');
    const protoHeader = req.headers['x-forwarded-proto'];
    const reqProto = typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim().toLowerCase() : 'https';
    const safeProto = isLocal && reqProto === 'http' ? 'http' : 'https';
    return `${safeProto}://${safeHost}`;
}

export function parseCookies(req) {
    const raw = req.headers.cookie || '';
    const out = {};
    for (const part of raw.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const key = part.slice(0, eqIdx).trim();
        const val = part.slice(eqIdx + 1).trim();
        if (key) {
            try {
                out[key] = decodeURIComponent(val);
            } catch {
                out[key] = val;
            }
        }
    }
    return out;
}

function getSigningSecret() {
    const explicit = (process.env.SESSION_SECRET || '').trim();
    if (explicit) return explicit;
    const dbFallback = (process.env.DATABASE_URL || '').trim();
    if (dbFallback) {
        return crypto.createHash('sha256').update(`snx-session-fallback:${dbFallback}`).digest('hex');
    }
    return null;
}

function toBase64Url(input) {
    return Buffer.from(input).toString('base64url');
}

export function signToken(payload, ttlSeconds = SESSION_TTL_SECONDS) {
    const secret = getSigningSecret();
    if (!secret) throw new Error('SESSION_SECRET is not configured.');
    const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = toBase64Url(JSON.stringify({
        ...payload,
        exp: Math.floor(Date.now() / 1000) + ttlSeconds
    }));
    const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${sig}`;
}

export function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const secret = getSigningSecret();
    if (!secret) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return null;
    }
    try {
        const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (!parsed || typeof parsed.exp !== 'number' || Date.now() / 1000 > parsed.exp) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

export function buildCookieString(name, value, maxAgeSeconds, req) {
    const isHttps = getBaseUrl(req).startsWith('https://');
    const parts = [
        `${name}=${encodeURIComponent(value)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${maxAgeSeconds}`
    ];
    if (isHttps) parts.push('Secure');
    return parts.join('; ');
}

export function appendSetCookie(res, cookieStr) {
    const prev = res.getHeader('Set-Cookie');
    if (!prev) {
        res.setHeader('Set-Cookie', [cookieStr]);
    } else if (Array.isArray(prev)) {
        res.setHeader('Set-Cookie', [...prev, cookieStr]);
    } else {
        res.setHeader('Set-Cookie', [String(prev), cookieStr]);
    }
}

export function setSessionCookie(res, req, userId) {
    const token = signToken({ uid: userId }, SESSION_TTL_SECONDS);
    appendSetCookie(res, buildCookieString(SESSION_COOKIE_NAME, token, SESSION_TTL_SECONDS, req));
}

export function clearSessionCookie(res, req) {
    appendSetCookie(res, buildCookieString(SESSION_COOKIE_NAME, '', 0, req));
}

export async function getAuthenticatedUser(req, sql) {
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE_NAME];
    const payload = verifyToken(token);
    if (!payload || !payload.uid) return null;

    const rows = await sql`
        SELECT id, email, username, dob, email_verified, password_hash, google_id, github_id
        FROM snx_users
        WHERE id = ${payload.uid}
        LIMIT 1
    `;
    if (!rows || rows.length === 0) return null;
    const row = rows[0];
    if (!row.email_verified) return null;
    return row;
}

export function sanitizeUser(row) {
    if (!row) return null;
    return {
        id: row.id,
        email: row.email,
        username: row.username,
        dob: row.dob || null,
        emailVerified: Boolean(row.email_verified),
        hasPassword: Boolean(row.password_hash),
        providers: {
            google: Boolean(row.google_id),
            github: Boolean(row.github_id)
        }
    };
}

export function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, expectedHex] = storedHash.split(':');
    const actual = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
}

export function hashOtpCode(email, purpose, code) {
    const secret = getSigningSecret() || 'snx-otp';
    return crypto
        .createHmac('sha256', secret)
        .update(`${email.toLowerCase()}:${purpose}:${code}`)
        .digest('hex');
}

export function isValidUsername(username) {
    return typeof username === 'string' && /^[a-zA-Z0-9_.-]{3,24}$/.test(username.trim());
}

export function sanitizeUsernameBase(raw) {
    const cleaned = String(raw || 'operator')
        .toLowerCase()
        .replace(/[^a-z0-9_.-]/g, '')
        .slice(0, 18);
    return cleaned.length >= 3 ? cleaned : 'operator';
}

export async function generateUniqueUsername(sql, preferredRaw) {
    const base = sanitizeUsernameBase(preferredRaw);
    for (let i = 0; i < 12; i++) {
        const candidate = i === 0 ? base : `${base.slice(0, 18)}_${crypto.randomInt(10, 9999)}`;
        const existing = await sql`
            SELECT id FROM snx_users WHERE username_lower = ${candidate.toLowerCase()} LIMIT 1
        `;
        if (existing.length === 0) return candidate;
    }
    return `user_${crypto.randomBytes(4).toString('hex')}`;
}
