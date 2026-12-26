import {
    applyCorsHeaders,
    checkDbRateLimit,
    ensureSchema,
    getClientIp,
    getSql,
    isCsrfSafe,
    isOriginAllowed,
    verifyTurnstileToken
} from './_lib.js';

export default async function handler(req, res) {
    applyCorsHeaders(req, res, 'GET, POST, OPTIONS');

    if (req.headers.origin && !isOriginAllowed(req)) {
        return res.status(403).json({ success: false, error: 'Origin not allowed.' });
    }
    if (req.method === 'OPTIONS') return res.status(200).end();

    const siteKey = (process.env.TURNSTILE_SITE_KEY || '').trim();
    const secretKey = (process.env.TURNSTILE_SECRET_KEY || '').trim();
    const enabled = Boolean(siteKey && secretKey);

    if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'public, s-maxage=300');
        return res.status(200).json({
            enabled,
            siteKey: enabled ? siteKey : null
        });
    }

    if (req.method === 'POST') {
        if (!isCsrfSafe(req)) {
            return res.status(403).json({ success: false, error: 'Cross-site request blocked.' });
        }
        if (!enabled) {
            return res.status(200).json({ success: true, skipped: true });
        }

        try {
            const clientIp = getClientIp(req);
            const sql = getSql();
            if (sql) {
                await ensureSchema(sql);
                const rate = await checkDbRateLimit(sql, `turnstile:ip:${clientIp}`, 20, 15 * 60 * 1000);
                if (!rate.allowed) {
                    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
                    return res.status(429).json({ success: false, error: 'Too many CAPTCHA attempts. Please wait a few minutes.' });
                }
            }

            const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
            if (!token) {
                return res.status(400).json({ success: false, error: 'Missing CAPTCHA verification token.' });
            }

            const outcome = await verifyTurnstileToken(token, clientIp);
            if (!outcome.ok) {
                return res.status(403).json({
                    success: false,
                    error: outcome.error || 'CAPTCHA verification failed. Please retry.'
                });
            }

            return res.status(200).json({ success: true });
        } catch (err) {
            return res.status(500).json({ success: false, error: err.message });
        }
    }

    return res.status(405).json({ error: 'Method not allowed' });
}
