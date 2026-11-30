import crypto from 'node:crypto';
import {
    OAUTH_STATE_COOKIE,
    appendSetCookie,
    applyCorsHeaders,
    buildCookieString,
    checkDbRateLimit,
    clearSessionCookie,
    ensureSchema,
    generateUniqueUsername,
    getAuthenticatedUser,
    getBaseUrl,
    getClientIp,
    getSql,
    hashOtpCode,
    hashPassword,
    isCsrfSafe,
    isOriginAllowed,
    isValidUsername,
    parseCookies,
    pruneExpiredSecurityRows,
    sanitizeUser,
    setSessionCookie,
    signToken,
    verifyPassword,
    verifyToken,
    verifyTurnstileToken
} from './_lib.js';

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function sendBrevoEmail({ toEmail, toName, subject, htmlContent }) {
    const apiKey = (process.env.BREVO_API_KEY || '').trim();
    const senderEmail = (process.env.BREVO_SENDER_EMAIL || '').trim();
    const senderName = (process.env.BREVO_SENDER_NAME || 'SourNex Engine').trim();

    if (!apiKey || !senderEmail) {
        throw new Error('Brevo email delivery is not configured on the server (BREVO_API_KEY / BREVO_SENDER_EMAIL).');
    }

    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'api-key': apiKey
        },
        body: JSON.stringify({
            sender: { name: senderName, email: senderEmail },
            to: [{ email: toEmail, name: toName || toEmail.split('@')[0] }],
            subject,
            htmlContent
        }),
        signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`Email service returned HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 140)}` : ''}`);
    }
}

function buildOtpEmailHtml(title, code, note) {
    return `
    <div style="font-family:Arial,sans-serif;background:#0a0a0a;color:#f4f4f6;padding:28px;border-radius:12px;max-width:480px;margin:0 auto;border:1px solid #26262b;">
        <div style="font-size:12px;letter-spacing:2px;color:#d4af37;font-weight:bold;text-transform:uppercase;">SourNex Engine</div>
        <h2 style="margin:12px 0 8px;color:#ffffff;font-size:20px;">${escapeHtml(title)}</h2>
        <p style="color:#a1a1aa;font-size:14px;line-height:1.5;">${escapeHtml(note)}</p>
        <div style="margin:20px 0;padding:16px;background:#121216;border:1px solid #d4af37;border-radius:10px;text-align:center;font-family:monospace;font-size:28px;letter-spacing:8px;color:#f3d46b;font-weight:bold;">
            ${escapeHtml(code)}
        </div>
        <p style="color:#71717a;font-size:12px;">This code expires in 15 minutes. If you did not request this, you can safely ignore this message.</p>
    </div>`;
}

async function issueAndSendOtp(sql, email, username, purpose) {
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashOtpCode(email, purpose, code);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    await sql`DELETE FROM snx_otps WHERE LOWER(email) = ${email.toLowerCase()} AND purpose = ${purpose}`;
    await sql`
        INSERT INTO snx_otps (id, email, purpose, code_hash, expires_at, attempts)
        VALUES (${crypto.randomUUID()}, ${email.toLowerCase()}, ${purpose}, ${codeHash}, ${expiresAt}, 0)
    `;

    const isRecovery = purpose === 'recovery';
    await sendBrevoEmail({
        toEmail: email,
        toName: username,
        subject: isRecovery ? 'SourNex Engine Password Reset Code' : 'SourNex Engine Verification Code',
        htmlContent: buildOtpEmailHtml(
            isRecovery ? 'Reset Your SourNex Password' : 'Verify Your SourNex Account',
            code,
            isRecovery
                ? 'Enter this 6-digit security code inside SourNex Engine to set a new password.'
                : 'Enter this 6-digit security code inside SourNex Engine to complete your registration.'
        )
    });
}

async function verifyOtpRecord(sql, email, purpose, code) {
    const rows = await sql`
        SELECT id, code_hash, expires_at, attempts
        FROM snx_otps
        WHERE LOWER(email) = ${email.toLowerCase()} AND purpose = ${purpose}
        ORDER BY created_at DESC
        LIMIT 1
    `;
    if (rows.length === 0) {
        return { ok: false, error: 'No active verification code found. Please request a new code.' };
    }
    const row = rows[0];
    if (new Date(row.expires_at).getTime() < Date.now()) {
        await sql`DELETE FROM snx_otps WHERE id = ${row.id}`;
        return { ok: false, error: 'Verification code has expired. Please request a new one.' };
    }
    if (row.attempts >= 5) {
        await sql`DELETE FROM snx_otps WHERE id = ${row.id}`;
        return { ok: false, error: 'Too many invalid attempts. Please request a new code.' };
    }

    const expected = hashOtpCode(email, purpose, code);
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(row.code_hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        await sql`UPDATE snx_otps SET attempts = attempts + 1 WHERE id = ${row.id}`;
        return { ok: false, error: 'Invalid 6-digit verification code.' };
    }

    await sql`DELETE FROM snx_otps WHERE LOWER(email) = ${email.toLowerCase()} AND purpose = ${purpose}`;
    return { ok: true };
}

function redirectWithStatus(res, baseUrl, key, value) {
    res.statusCode = 302;
    res.setHeader('Location', `${baseUrl}/?${key}=${encodeURIComponent(value)}`);
    res.end();
}

export default async function handler(req, res) {
    applyCorsHeaders(req, res, 'GET, POST, OPTIONS');

    if (req.headers.origin && !isOriginAllowed(req)) {
        return res.status(403).json({ error: 'Origin not allowed.' });
    }
    if (req.method === 'OPTIONS') return res.status(200).end();

    const baseUrl = getBaseUrl(req);
    const urlObj = new URL(req.url, baseUrl);
    const action = req.method === 'GET'
        ? (urlObj.searchParams.get('action') || 'session')
        : (req.body?.action || '');

    const sql = getSql();

    // Allow session endpoint to answer cleanly if DATABASE_URL isn't configured yet
    if (!sql) {
        if (req.method === 'GET' && action === 'session') {
            return res.status(200).json({ user: null, dbConfigured: false });
        }
        if (action === 'google' || action === 'github') {
            return redirectWithStatus(res, baseUrl, 'auth_error', 'Account database (DATABASE_URL) is not configured in Vercel yet.');
        }
        return res.status(503).json({
            error: 'Account database is not configured yet. Add DATABASE_URL in Vercel Environment Variables.'
        });
    }

    if (req.method === 'POST' && !isCsrfSafe(req)) {
        return res.status(403).json({ error: 'Cross-site request blocked.' });
    }

    const clientIp = getClientIp(req);

    try {
        await ensureSchema(sql);

        // --- GET ENDPOINTS ---
        if (req.method === 'GET') {
            if (action === 'session') {
                const user = await getAuthenticatedUser(req, sql);
                return res.status(200).json({ user: sanitizeUser(user), dbConfigured: true });
            }

            if (action === 'check_username') {
                const rate = await checkDbRateLimit(sql, `check_user:ip:${clientIp}`, 30, 60 * 1000);
                if (!rate.allowed) {
                    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
                    return res.status(429).json({ available: false, reason: 'Too many username lookups. Wait a moment.' });
                }

                const rawUsername = (urlObj.searchParams.get('username') || '').trim();
                if (!isValidUsername(rawUsername)) {
                    return res.status(200).json({
                        available: false,
                        reason: 'Use 3-24 characters (letters, numbers, _, ., -).'
                    });
                }

                const currentUser = await getAuthenticatedUser(req, sql);
                const rows = await sql`
                    SELECT id FROM snx_users WHERE username_lower = ${rawUsername.toLowerCase()} LIMIT 1
                `;

                if (rows.length === 0) {
                    return res.status(200).json({ available: true, reason: 'Username is available.' });
                }
                if (currentUser && rows[0].id === currentUser.id) {
                    return res.status(200).json({ available: true, isCurrent: true, reason: 'This is your current username.' });
                }
                return res.status(200).json({ available: false, reason: 'Username is already taken.' });
            }

            if (action === 'google') {
                const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
                const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
                if (!clientId || !clientSecret) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'Google OAuth credentials are not configured in Vercel.');
                }

                const stateToken = signToken({ provider: 'google', nonce: crypto.randomBytes(12).toString('hex') }, 600);
                appendSetCookie(res, buildCookieString(OAUTH_STATE_COOKIE, stateToken, 600, req));

                const redirectUri = `${baseUrl}/api/auth?action=google_callback`;
                const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
                authUrl.searchParams.set('client_id', clientId);
                authUrl.searchParams.set('redirect_uri', redirectUri);
                authUrl.searchParams.set('response_type', 'code');
                authUrl.searchParams.set('scope', 'openid email profile');
                authUrl.searchParams.set('state', stateToken);
                authUrl.searchParams.set('prompt', 'select_account');

                res.statusCode = 302;
                res.setHeader('Location', authUrl.toString());
                return res.end();
            }

            if (action === 'google_callback') {
                const errParam = urlObj.searchParams.get('error');
                if (errParam) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', `Google sign-in canceled (${errParam}).`);
                }

                const code = urlObj.searchParams.get('code') || '';
                const state = urlObj.searchParams.get('state') || '';
                const cookies = parseCookies(req);
                const stateCookie = cookies[OAUTH_STATE_COOKIE];
                appendSetCookie(res, buildCookieString(OAUTH_STATE_COOKIE, '', 0, req));

                const verifiedState = verifyToken(state);
                if (!code || !state || !stateCookie || state !== stateCookie || !verifiedState || verifiedState.provider !== 'google') {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'Invalid or expired Google login session. Please try again.');
                }

                const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
                const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
                const redirectUri = `${baseUrl}/api/auth?action=google_callback`;

                const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        code,
                        client_id: clientId,
                        client_secret: clientSecret,
                        redirect_uri: redirectUri,
                        grant_type: 'authorization_code'
                    }),
                    signal: AbortSignal.timeout(10000)
                });
                const tokenData = await tokenRes.json();
                if (!tokenRes.ok || !tokenData.access_token) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'Failed to verify Google login token.');
                }

                const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                    headers: { Authorization: `Bearer ${tokenData.access_token}` },
                    signal: AbortSignal.timeout(10000)
                });
                const profile = await profileRes.json();
                if (!profileRes.ok || !profile.sub || !profile.email || !profile.email_verified) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'Google account must have a verified email address.');
                }

                const emailLower = String(profile.email).toLowerCase();
                let userRows = await sql`SELECT * FROM snx_users WHERE google_id = ${profile.sub} LIMIT 1`;
                if (userRows.length === 0) {
                    userRows = await sql`SELECT * FROM snx_users WHERE LOWER(email) = ${emailLower} LIMIT 1`;
                }

                let userId;
                if (userRows.length > 0) {
                    const existingUser = userRows[0];
                    userId = existingUser.id;
                    // Clear any unverified pre-registered password to block pre-account takeover
                    if (!existingUser.email_verified) {
                        await sql`
                            UPDATE snx_users
                            SET google_id = ${profile.sub},
                                email_verified = TRUE,
                                password_hash = NULL,
                                dob = NULL,
                                updated_at = NOW()
                            WHERE id = ${userId}
                        `;
                    } else {
                        await sql`
                            UPDATE snx_users
                            SET google_id = ${profile.sub}, email_verified = TRUE, updated_at = NOW()
                            WHERE id = ${userId}
                        `;
                    }
                } else {
                    userId = crypto.randomUUID();
                    const uname = await generateUniqueUsername(sql, profile.name || emailLower.split('@')[0]);
                    await sql`
                        INSERT INTO snx_users (id, email, username, username_lower, email_verified, google_id)
                        VALUES (${userId}, ${emailLower}, ${uname}, ${uname.toLowerCase()}, TRUE, ${profile.sub})
                    `;
                }

                setSessionCookie(res, req, userId);
                return redirectWithStatus(res, baseUrl, 'auth', 'success');
            }

            if (action === 'github') {
                const clientId = (process.env.GITHUB_CLIENT_ID || '').trim();
                const clientSecret = (process.env.GITHUB_CLIENT_SECRET || '').trim();
                if (!clientId || !clientSecret) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'GitHub OAuth credentials are not configured in Vercel.');
                }

                const stateToken = signToken({ provider: 'github', nonce: crypto.randomBytes(12).toString('hex') }, 600);
                appendSetCookie(res, buildCookieString(OAUTH_STATE_COOKIE, stateToken, 600, req));

                const redirectUri = `${baseUrl}/api/auth?action=github_callback`;
                const authUrl = new URL('https://github.com/login/oauth/authorize');
                authUrl.searchParams.set('client_id', clientId);
                authUrl.searchParams.set('redirect_uri', redirectUri);
                authUrl.searchParams.set('scope', 'read:user user:email');
                authUrl.searchParams.set('state', stateToken);

                res.statusCode = 302;
                res.setHeader('Location', authUrl.toString());
                return res.end();
            }

            if (action === 'github_callback') {
                const errParam = urlObj.searchParams.get('error');
                if (errParam) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', `GitHub sign-in canceled (${errParam}).`);
                }

                const code = urlObj.searchParams.get('code') || '';
                const state = urlObj.searchParams.get('state') || '';
                const cookies = parseCookies(req);
                const stateCookie = cookies[OAUTH_STATE_COOKIE];
                appendSetCookie(res, buildCookieString(OAUTH_STATE_COOKIE, '', 0, req));

                const verifiedState = verifyToken(state);
                if (!code || !state || !stateCookie || state !== stateCookie || !verifiedState || verifiedState.provider !== 'github') {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'Invalid or expired GitHub login session. Please try again.');
                }

                const clientId = (process.env.GITHUB_CLIENT_ID || '').trim();
                const clientSecret = (process.env.GITHUB_CLIENT_SECRET || '').trim();

                const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
                    method: 'POST',
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        client_id: clientId,
                        client_secret: clientSecret,
                        code,
                        redirect_uri: `${baseUrl}/api/auth?action=github_callback`
                    }),
                    signal: AbortSignal.timeout(10000)
                });
                const tokenData = await tokenRes.json();
                if (!tokenRes.ok || !tokenData.access_token) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'Failed to verify GitHub login token.');
                }

                const ghHeaders = {
                    Authorization: `Bearer ${tokenData.access_token}`,
                    Accept: 'application/vnd.github+json',
                    'User-Agent': 'SourNex-Engine'
                };
                const userRes = await fetch('https://api.github.com/user', { headers: ghHeaders, signal: AbortSignal.timeout(10000) });
                const ghUser = await userRes.json();
                const emailsRes = await fetch('https://api.github.com/user/emails', { headers: ghHeaders, signal: AbortSignal.timeout(10000) });
                const ghEmails = emailsRes.ok ? await emailsRes.json() : [];

                const verifiedPrimary = Array.isArray(ghEmails)
                    ? (ghEmails.find((e) => e.primary && e.verified) || ghEmails.find((e) => e.verified))
                    : null;
                const email = verifiedPrimary?.email || (ghUser.email ? String(ghUser.email) : '');

                if (!ghUser.id || !email) {
                    return redirectWithStatus(res, baseUrl, 'auth_error', 'GitHub account must have a verified email address.');
                }

                const ghIdStr = String(ghUser.id);
                const emailLower = email.toLowerCase();
                let userRows = await sql`SELECT * FROM snx_users WHERE github_id = ${ghIdStr} LIMIT 1`;
                if (userRows.length === 0) {
                    userRows = await sql`SELECT * FROM snx_users WHERE LOWER(email) = ${emailLower} LIMIT 1`;
                }

                let userId;
                if (userRows.length > 0) {
                    const existingUser = userRows[0];
                    userId = existingUser.id;
                    // Clear any unverified pre-registered password to block pre-account takeover
                    if (!existingUser.email_verified) {
                        await sql`
                            UPDATE snx_users
                            SET github_id = ${ghIdStr},
                                email_verified = TRUE,
                                password_hash = NULL,
                                dob = NULL,
                                updated_at = NOW()
                            WHERE id = ${userId}
                        `;
                    } else {
                        await sql`
                            UPDATE snx_users
                            SET github_id = ${ghIdStr}, email_verified = TRUE, updated_at = NOW()
                            WHERE id = ${userId}
                        `;
                    }
                } else {
                    userId = crypto.randomUUID();
                    const uname = await generateUniqueUsername(sql, ghUser.login || emailLower.split('@')[0]);
                    await sql`
                        INSERT INTO snx_users (id, email, username, username_lower, email_verified, github_id)
                        VALUES (${userId}, ${emailLower}, ${uname}, ${uname.toLowerCase()}, TRUE, ${ghIdStr})
                    `;
                }

                setSessionCookie(res, req, userId);
                return redirectWithStatus(res, baseUrl, 'auth', 'success');
            }

            return res.status(400).json({ error: 'Unknown GET auth action.' });
        }

        // --- POST ENDPOINTS ---
        if (req.method === 'POST') {
            if (!req.body || typeof req.body !== 'object') {
                return res.status(400).json({ error: 'Invalid JSON request body.' });
            }

            if (action === 'logout') {
                clearSessionCookie(res, req);
                return res.status(200).json({ ok: true });
            }

            if (action === 'signup') {
                if (typeof req.body.email !== 'string' || typeof req.body.password !== 'string' || typeof req.body.username !== 'string') {
                    return res.status(400).json({ error: 'Invalid signup payload types.' });
                }
                const email = req.body.email.trim().toLowerCase();
                const password = req.body.password;
                const rawUsername = req.body.username.trim();
                const dob = typeof req.body.dob === 'string' && req.body.dob.trim() ? req.body.dob.trim().slice(0, 20) : null;
                const turnstileToken = typeof req.body.turnstileToken === 'string' ? req.body.turnstileToken : '';

                if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                    return res.status(400).json({ error: 'Enter a valid email address.' });
                }
                if (password.length < 6 || password.length > 200) {
                    return res.status(400).json({ error: 'Password must be between 6 and 200 characters.' });
                }
                if (!isValidUsername(rawUsername)) {
                    return res.status(400).json({ error: 'Username must be 3-24 characters (letters, numbers, _, ., -).' });
                }

                const ipRate = await checkDbRateLimit(sql, `signup:ip:${clientIp}`, 6, 15 * 60 * 1000);
                if (!ipRate.allowed) {
                    res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
                    return res.status(429).json({ error: 'Too many signup attempts. Please wait a few minutes and try again.' });
                }

                const captchaCheck = await verifyTurnstileToken(turnstileToken, clientIp);
                if (!captchaCheck.ok) {
                    return res.status(403).json({ error: captchaCheck.error });
                }

                const emailRate = await checkDbRateLimit(sql, `otp_send:email:${email}`, 4, 15 * 60 * 1000);
                if (!emailRate.allowed) {
                    res.setHeader('Retry-After', String(emailRate.retryAfterSeconds));
                    return res.status(429).json({ error: 'Too many verification emails requested for this address. Wait before retrying.' });
                }

                const existingByEmail = await sql`SELECT * FROM snx_users WHERE LOWER(email) = ${email} LIMIT 1`;
                if (existingByEmail.length > 0 && existingByEmail[0].email_verified) {
                    return res.status(409).json({ error: 'An account with this email already exists. Please Sign In.' });
                }

                const existingByName = await sql`
                    SELECT id, email FROM snx_users WHERE username_lower = ${rawUsername.toLowerCase()} LIMIT 1
                `;
                if (existingByName.length > 0 && existingByName[0].email.toLowerCase() !== email) {
                    return res.status(409).json({ error: 'That username is already taken. Please choose another.' });
                }

                const pwHash = hashPassword(password);
                if (existingByEmail.length > 0) {
                    await sql`
                        UPDATE snx_users
                        SET username = ${rawUsername},
                            username_lower = ${rawUsername.toLowerCase()},
                            dob = ${dob},
                            password_hash = ${pwHash},
                            updated_at = NOW()
                        WHERE id = ${existingByEmail[0].id}
                    `;
                } else {
                    await sql`
                        INSERT INTO snx_users (id, email, username, username_lower, dob, password_hash, email_verified)
                        VALUES (${crypto.randomUUID()}, ${email}, ${rawUsername}, ${rawUsername.toLowerCase()}, ${dob}, ${pwHash}, FALSE)
                    `;
                }

                await pruneExpiredSecurityRows(sql);
                await issueAndSendOtp(sql, email, rawUsername, 'signup');
                return res.status(200).json({ ok: true, requiresOtp: true });
            }

            if (action === 'verify_signup_otp') {
                if (typeof req.body.email !== 'string' || typeof req.body.code !== 'string') {
                    return res.status(400).json({ error: 'Invalid verification payload.' });
                }
                const email = req.body.email.trim().toLowerCase();
                const code = req.body.code.trim();
                if (!email || email.length > 254 || !/^\d{6}$/.test(code)) {
                    return res.status(400).json({ error: 'Enter a valid 6-digit security code.' });
                }

                const rate = await checkDbRateLimit(sql, `otp_verify:ip:${clientIp}`, 12, 15 * 60 * 1000);
                if (!rate.allowed) {
                    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
                    return res.status(429).json({ error: 'Too many code verification attempts. Wait a few minutes.' });
                }

                const check = await verifyOtpRecord(sql, email, 'signup', code);
                if (!check.ok) {
                    return res.status(400).json({ error: check.error });
                }

                const updated = await sql`
                    UPDATE snx_users
                    SET email_verified = TRUE, updated_at = NOW()
                    WHERE LOWER(email) = ${email}
                    RETURNING id, email, username, dob, email_verified, password_hash, google_id, github_id
                `;
                if (updated.length === 0) {
                    return res.status(404).json({ error: 'Account not found.' });
                }

                setSessionCookie(res, req, updated[0].id);
                return res.status(200).json({ user: sanitizeUser(updated[0]) });
            }

            if (action === 'login') {
                if (typeof req.body.email !== 'string' || typeof req.body.password !== 'string') {
                    return res.status(400).json({ error: 'Email and password must be strings.' });
                }
                const email = req.body.email.trim().toLowerCase();
                const password = req.body.password;
                if (!email || email.length > 254 || !password || password.length > 200) {
                    return res.status(400).json({ error: 'Email and password are required.' });
                }

                const ipRate = await checkDbRateLimit(sql, `login:ip:${clientIp}`, 15, 15 * 60 * 1000);
                const acctRate = await checkDbRateLimit(sql, `login:email:${email}`, 10, 15 * 60 * 1000);
                if (!ipRate.allowed || !acctRate.allowed) {
                    const retrySec = Math.max(ipRate.retryAfterSeconds, acctRate.retryAfterSeconds);
                    res.setHeader('Retry-After', String(retrySec));
                    return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes or reset your password.' });
                }

                const rows = await sql`SELECT * FROM snx_users WHERE LOWER(email) = ${email} LIMIT 1`;
                if (rows.length === 0) {
                    return res.status(401).json({ error: 'Invalid email or password.' });
                }
                const user = rows[0];
                if (!user.password_hash) {
                    return res.status(400).json({ error: 'This account uses Google or GitHub sign-in. Sign in with your provider and set a password in Account Settings if desired.' });
                }
                if (!verifyPassword(password, user.password_hash)) {
                    return res.status(401).json({ error: 'Invalid email or password.' });
                }

                if (!user.email_verified) {
                    const otpRate = await checkDbRateLimit(sql, `otp_send:email:${email}`, 4, 15 * 60 * 1000);
                    if (!otpRate.allowed) {
                        res.setHeader('Retry-After', String(otpRate.retryAfterSeconds));
                        return res.status(429).json({ error: 'Verification email already sent recently. Check your inbox or wait a few minutes.' });
                    }
                    await issueAndSendOtp(sql, email, user.username, 'signup');
                    return res.status(200).json({
                        requiresOtp: true,
                        message: 'Email not verified yet. A fresh 6-digit OTP has been sent to your inbox.'
                    });
                }

                setSessionCookie(res, req, user.id);
                return res.status(200).json({ user: sanitizeUser(user) });
            }

            if (action === 'request_recovery') {
                if (typeof req.body.email !== 'string') {
                    return res.status(400).json({ error: 'Enter a valid email address.' });
                }
                const email = req.body.email.trim().toLowerCase();
                if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                    return res.status(400).json({ error: 'Enter a valid email address.' });
                }

                const ipRate = await checkDbRateLimit(sql, `recovery:ip:${clientIp}`, 6, 15 * 60 * 1000);
                if (!ipRate.allowed) {
                    res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
                    return res.status(429).json({ error: 'Too many recovery requests. Please wait a few minutes.' });
                }

                const rows = await sql`SELECT id, username FROM snx_users WHERE LOWER(email) = ${email} LIMIT 1`;
                if (rows.length > 0) {
                    const emailRate = await checkDbRateLimit(sql, `otp_send:email:${email}`, 4, 15 * 60 * 1000);
                    if (emailRate.allowed) {
                        await pruneExpiredSecurityRows(sql);
                        await issueAndSendOtp(sql, email, rows[0].username, 'recovery');
                    }
                }
                // Return uniform success response to prevent account email enumeration
                return res.status(200).json({ ok: true });
            }

            if (action === 'reset_password') {
                if (typeof req.body.email !== 'string' || typeof req.body.code !== 'string' || typeof req.body.newPassword !== 'string') {
                    return res.status(400).json({ error: 'Invalid password reset payload.' });
                }
                const email = req.body.email.trim().toLowerCase();
                const code = req.body.code.trim();
                const newPassword = req.body.newPassword;

                if (!email || email.length > 254 || !/^\d{6}$/.test(code)) {
                    return res.status(400).json({ error: 'Enter a valid 6-digit OTP code.' });
                }
                if (newPassword.length < 6 || newPassword.length > 200) {
                    return res.status(400).json({ error: 'New password must be between 6 and 200 characters.' });
                }

                const rate = await checkDbRateLimit(sql, `otp_verify:ip:${clientIp}`, 12, 15 * 60 * 1000);
                if (!rate.allowed) {
                    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
                    return res.status(429).json({ error: 'Too many reset attempts. Please wait a few minutes.' });
                }

                const check = await verifyOtpRecord(sql, email, 'recovery', code);
                if (!check.ok) {
                    return res.status(400).json({ error: check.error });
                }

                const pwHash = hashPassword(newPassword);
                const updated = await sql`
                    UPDATE snx_users
                    SET password_hash = ${pwHash}, email_verified = TRUE, updated_at = NOW()
                    WHERE LOWER(email) = ${email}
                    RETURNING id
                `;
                if (updated.length === 0) {
                    return res.status(404).json({ error: 'Account not found.' });
                }
                return res.status(200).json({ ok: true });
            }

            // Authenticated profile actions
            if (action === 'update_username') {
                const currentUser = await getAuthenticatedUser(req, sql);
                if (!currentUser) {
                    return res.status(401).json({ error: 'Sign in required to update your username.' });
                }
                if (typeof req.body.username !== 'string') {
                    return res.status(400).json({ error: 'Invalid username format.' });
                }

                const nextUsername = req.body.username.trim();
                if (!isValidUsername(nextUsername)) {
                    return res.status(400).json({ error: 'Username must be 3-24 characters (letters, numbers, _, ., -).' });
                }

                const conflict = await sql`
                    SELECT id FROM snx_users
                    WHERE username_lower = ${nextUsername.toLowerCase()} AND id <> ${currentUser.id}
                    LIMIT 1
                `;
                if (conflict.length > 0) {
                    return res.status(409).json({ error: 'Username is already taken. Choose another.' });
                }

                const updated = await sql`
                    UPDATE snx_users
                    SET username = ${nextUsername}, username_lower = ${nextUsername.toLowerCase()}, updated_at = NOW()
                    WHERE id = ${currentUser.id}
                    RETURNING id, email, username, dob, email_verified, password_hash, google_id, github_id
                `;
                return res.status(200).json({ user: sanitizeUser(updated[0]) });
            }

            if (action === 'change_password') {
                const currentUser = await getAuthenticatedUser(req, sql);
                if (!currentUser) {
                    return res.status(401).json({ error: 'Sign in required to change your password.' });
                }
                if (typeof req.body.newPassword !== 'string') {
                    return res.status(400).json({ error: 'Invalid password format.' });
                }

                const currentPassword = typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
                const newPassword = req.body.newPassword;
                if (newPassword.length < 6 || newPassword.length > 200) {
                    return res.status(400).json({ error: 'New password must be between 6 and 200 characters.' });
                }

                if (currentUser.password_hash) {
                    if (!currentPassword || !verifyPassword(currentPassword, currentUser.password_hash)) {
                        return res.status(401).json({ error: 'Current password is incorrect.' });
                    }
                }

                const pwHash = hashPassword(newPassword);
                const updated = await sql`
                    UPDATE snx_users
                    SET password_hash = ${pwHash}, updated_at = NOW()
                    WHERE id = ${currentUser.id}
                    RETURNING id, email, username, dob, email_verified, password_hash, google_id, github_id
                `;
                return res.status(200).json({
                    user: sanitizeUser(updated[0]),
                    message: currentUser.password_hash ? 'Password updated.' : 'Password added to your account.'
                });
            }

            return res.status(400).json({ error: 'Unknown POST auth action.' });
        }

        return res.status(405).json({ error: 'Method not allowed' });
    } catch (err) {
        console.error('[SourNex Auth API Error]:', err);
        if (req.method === 'GET' && (action === 'google_callback' || action === 'github_callback' || action === 'google' || action === 'github')) {
            return redirectWithStatus(res, baseUrl, 'auth_error', 'Authentication failed. Please try again.');
        }
        return res.status(500).json({ error: 'Authentication server error. Please try again.' });
    }
}
