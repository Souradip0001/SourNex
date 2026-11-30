window.currentUser = null;
window.isUserLoggedIn = false;

window.getAuthAccessToken = async function () {
    return null;
};

document.addEventListener('DOMContentLoaded', () => {
    const authOverlay = document.getElementById('auth-overlay');
    const authCloseBtn = document.getElementById('auth-close-btn');
    const authForm = document.getElementById('credentials-form');
    const authTitle = document.getElementById('auth-title');
    const authSubtitle = document.getElementById('auth-subtitle');
    const authToggleBtn = document.getElementById('auth-toggle');
    const authToggleRow = document.getElementById('auth-toggle-row');
    const toggleMsg = document.getElementById('toggle-msg');
    const submitBtn = document.getElementById('btn-submit');
    const guestBypassBtn = document.getElementById('auth-guest-bypass');
    const authLimitNotice = document.getElementById('auth-limit-notice');
    const authLimitNoticeText = document.getElementById('auth-limit-notice-text');

    // Form fields & containers
    const usernameContainer = document.getElementById('username-container');
    const usernameInput = document.getElementById('username');
    const usernameStatusEl = document.getElementById('username-availability-status');
    const dobContainer = document.getElementById('dob-container');
    const dobInput = document.getElementById('dob');
    const emailContainer = document.getElementById('email-container');
    const emailInput = document.getElementById('email');
    const passwordContainer = document.getElementById('password-container');
    const passwordInput = document.getElementById('password');
    const forgotPasswordLink = document.getElementById('forgot-password-link');
    const confirmPasswordContainer = document.getElementById('confirm-password-container');
    const confirmPasswordInput = document.getElementById('confirm-password');
    const termsContainer = document.getElementById('terms-container');
    const termsCheckbox = document.getElementById('terms-checkbox');
    const captchaContainer = document.getElementById('captcha-container');
    const turnstileSlot = document.getElementById('turnstile-slot');
    const otpStepContainer = document.getElementById('otp-step-container');
    const otpCodeInput = document.getElementById('otp-code');

    // Shared & social sections
    const apiKeyContainer = document.getElementById('api-key-container');
    const authSocialSection = document.getElementById('auth-social-section');
    const googleBtn = document.getElementById('btn-google');
    const githubBtn = document.getElementById('btn-github');

    // Authenticated Profile Settings view
    const profileView = document.getElementById('auth-profile-view');
    const profileHandleDisplay = document.getElementById('profile-handle-display');
    const profileEmailDisplay = document.getElementById('profile-email-display');
    const profileProvidersBadge = document.getElementById('profile-providers-badge');
    const profileUsernameInput = document.getElementById('profile-username-input');
    const profileCheckUsernameBtn = document.getElementById('profile-check-username-btn');
    const profileSaveUsernameBtn = document.getElementById('profile-save-username-btn');
    const profileUsernameStatus = document.getElementById('profile-username-status');
    const profilePasswordForm = document.getElementById('profile-password-form');
    const profilePasswordHeading = document.getElementById('profile-password-heading');
    const profileCurrentPasswordWrap = document.getElementById('profile-current-password-wrap');
    const profileCurrentPassword = document.getElementById('profile-current-password');
    const profileNewPassword = document.getElementById('profile-new-password');
    const profileConfirmPassword = document.getElementById('profile-confirm-password');
    const profileSavePasswordBtn = document.getElementById('profile-save-password-btn');
    const profileLogoutBtn = document.getElementById('profile-logout-btn');

    // Header identity UI
    const accountStatusLabel = document.getElementById('account-status-label');
    const accountStatusDot = document.getElementById('account-status-dot');
    const headerUsername = document.getElementById('header-username');
    const globalAccountBtn = document.getElementById('global-account-btn');

    // Auth modal modes: 'login' | 'signup' | 'signup_otp' | 'recovery_email' | 'recovery_reset' | 'profile'
    let currentMode = 'login';
    let pendingAuthEmail = '';
    let turnstileConfig = { enabled: false, siteKey: null };
    let turnstileWidgetId = null;
    let signupUsernameTimer = null;
    let profileUsernameTimer = null;

    if (authForm) {
        authForm.noValidate = true;
    }

    function notify(message, type = 'info') {
        if (window.showToast) {
            window.showToast(message, type);
        }
    }

    function postAuth(payload) {
        return fetch('/api/auth', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'SourNex'
            },
            body: JSON.stringify(payload)
        });
    }

    function isValidEmail(email) {
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
    }

    function isValidUsernamePattern(name) {
        return /^[a-zA-Z0-9_.-]{3,24}$/.test(String(name || '').trim());
    }

    // Load dynamic Turnstile configuration
    fetch('/api/verify-turnstile')
        .then(r => (r.ok ? r.json() : null))
        .then(cfg => {
            if (cfg && cfg.enabled && cfg.siteKey) {
                turnstileConfig = cfg;
            }
        })
        .catch(() => {});

    function ensureTurnstileRendered() {
        if (!turnstileConfig.enabled || !turnstileConfig.siteKey || !turnstileSlot) {
            captchaContainer?.classList.add('hidden');
            return;
        }
        captchaContainer?.classList.remove('hidden');
        if (window.turnstile && turnstileWidgetId === null) {
            turnstileWidgetId = window.turnstile.render(turnstileSlot, {
                sitekey: turnstileConfig.siteKey,
                theme: 'dark'
            });
        }
    }

    function setStatusBadge(el, text, tone = 'neutral') {
        if (!el) return;
        el.textContent = text;
        el.className = 'text-[11px] font-mono';
        if (tone === 'ok') {
            el.classList.add('text-emerald-400');
        } else if (tone === 'warn') {
            el.classList.add('text-amber-400');
        } else if (tone === 'error') {
            el.classList.add('text-red-400');
        } else {
            el.classList.add('text-zinc-500');
        }
    }

    async function checkUsernameInDb(rawUsername, statusEl) {
        const cleaned = String(rawUsername || '').trim();
        if (!cleaned) {
            setStatusBadge(statusEl, 'Enter 3-24 chars', 'neutral');
            return { available: false, reason: 'Enter a username first.' };
        }
        if (!isValidUsernamePattern(cleaned)) {
            const msg = 'Use 3-24 chars (letters, numbers, _, ., -)';
            setStatusBadge(statusEl, msg, 'error');
            return { available: false, reason: msg };
        }

        setStatusBadge(statusEl, 'Searching DB...', 'neutral');
        try {
            const res = await fetch(`/api/auth?action=check_username&username=${encodeURIComponent(cleaned)}`, {
                method: 'GET',
                credentials: 'same-origin'
            });
            const data = await res.json();
            if (!res.ok) {
                setStatusBadge(statusEl, data.error || 'Lookup failed', 'error');
                return { available: false, reason: data.error || 'Could not verify username.' };
            }
            if (data.isCurrent) {
                setStatusBadge(statusEl, 'Current handle', 'warn');
                return data;
            }
            if (data.available) {
                setStatusBadge(statusEl, 'Available', 'ok');
                return data;
            }
            setStatusBadge(statusEl, 'Already taken', 'error');
            return data;
        } catch (err) {
            setStatusBadge(statusEl, 'Lookup failed', 'error');
            return { available: false, reason: err.message || 'Network error checking username.' };
        }
    }

    function renderProfileDetails() {
        const user = window.currentUser;
        if (!user) return;

        if (profileHandleDisplay) profileHandleDisplay.textContent = `@${user.username || 'operator'}`;
        if (profileEmailDisplay) profileEmailDisplay.textContent = user.email || '';

        if (profileProvidersBadge) {
            const badges = [];
            if (user.providers?.google) badges.push('Google');
            if (user.providers?.github) badges.push('GitHub');
            if (user.hasPassword) badges.push('Password');
            profileProvidersBadge.textContent = badges.length > 0 ? badges.join(' • ') : 'Verified';
        }

        if (profileUsernameInput) {
            profileUsernameInput.value = user.username || '';
        }
        setStatusBadge(profileUsernameStatus, 'Checked against DB', 'neutral');

        if (user.hasPassword) {
            if (profilePasswordHeading) profilePasswordHeading.textContent = 'Change Password';
            profileCurrentPasswordWrap?.classList.remove('hidden');
            if (profileSavePasswordBtn) profileSavePasswordBtn.textContent = 'Update Password';
        } else {
            if (profilePasswordHeading) profilePasswordHeading.textContent = 'Set Account Password';
            profileCurrentPasswordWrap?.classList.add('hidden');
            if (profileSavePasswordBtn) profileSavePasswordBtn.textContent = 'Set Password';
        }

        if (profileCurrentPassword) profileCurrentPassword.value = '';
        if (profileNewPassword) profileNewPassword.value = '';
        if (profileConfirmPassword) profileConfirmPassword.value = '';
    }

    function renderModalMode(mode) {
        currentMode = mode;

        if (window.isUserLoggedIn && window.currentUser) {
            currentMode = 'profile';
            authForm?.classList.add('hidden');
            authSocialSection?.classList.add('hidden');
            authToggleRow?.classList.add('hidden');
            profileView?.classList.remove('hidden');
            apiKeyContainer?.classList.remove('hidden');

            if (authTitle) authTitle.textContent = 'SourNexZ Account';
            if (authSubtitle) authSubtitle.textContent = 'Profile Settings • Username & Security';
            renderProfileDetails();
            return;
        }

        profileView?.classList.add('hidden');
        authForm?.classList.remove('hidden');
        authToggleRow?.classList.remove('hidden');

        // Reset optional groups first
        usernameContainer?.classList.add('hidden');
        dobContainer?.classList.add('hidden');
        emailContainer?.classList.add('hidden');
        passwordContainer?.classList.add('hidden');
        forgotPasswordLink?.classList.add('hidden');
        confirmPasswordContainer?.classList.add('hidden');
        termsContainer?.classList.add('hidden');
        captchaContainer?.classList.add('hidden');
        otpStepContainer?.classList.add('hidden');
        authSocialSection?.classList.add('hidden');
        apiKeyContainer?.classList.add('hidden');

        if (currentMode === 'signup') {
            if (authTitle) authTitle.textContent = 'Create SourNexZ Account';
            if (authSubtitle) authSubtitle.textContent = 'SourNexZ Registration • Email OTP Verification';
            usernameContainer?.classList.remove('hidden');
            dobContainer?.classList.remove('hidden');
            emailContainer?.classList.remove('hidden');
            passwordContainer?.classList.remove('hidden');
            confirmPasswordContainer?.classList.remove('hidden');
            termsContainer?.classList.remove('hidden');
            authSocialSection?.classList.remove('hidden');
            apiKeyContainer?.classList.remove('hidden');
            if (passwordInput) passwordInput.autocomplete = 'new-password';
            if (submitBtn) submitBtn.textContent = 'Create SourNexZ Account';
            if (toggleMsg) toggleMsg.textContent = 'Already have an account?';
            if (authToggleBtn) authToggleBtn.textContent = 'Sign In';
            ensureTurnstileRendered();
        } else if (currentMode === 'signup_otp') {
            if (authTitle) authTitle.textContent = 'Verify SourNexZ Email';
            if (authSubtitle) authSubtitle.textContent = `Enter the 6-digit code sent to ${pendingAuthEmail || 'your inbox'}`;
            otpStepContainer?.classList.remove('hidden');
            if (otpCodeInput) otpCodeInput.value = '';
            if (submitBtn) submitBtn.textContent = 'Verify & Activate Account';
            if (toggleMsg) toggleMsg.textContent = 'Use a different account?';
            if (authToggleBtn) authToggleBtn.textContent = 'Back to Sign In';
        } else if (currentMode === 'recovery_email') {
            if (authTitle) authTitle.textContent = 'Reset SourNexZ Password';
            if (authSubtitle) authSubtitle.textContent = 'We will send a 6-digit recovery code to your email';
            emailContainer?.classList.remove('hidden');
            if (submitBtn) submitBtn.textContent = 'Send 6-Digit Recovery Code';
            if (toggleMsg) toggleMsg.textContent = 'Remembered your password?';
            if (authToggleBtn) authToggleBtn.textContent = 'Back to Sign In';
        } else if (currentMode === 'recovery_reset') {
            if (authTitle) authTitle.textContent = 'Set New Password';
            if (authSubtitle) authSubtitle.textContent = `Enter code sent to ${pendingAuthEmail || 'your email'} & new password`;
            otpStepContainer?.classList.remove('hidden');
            passwordContainer?.classList.remove('hidden');
            confirmPasswordContainer?.classList.remove('hidden');
            if (passwordInput) {
                passwordInput.value = '';
                passwordInput.autocomplete = 'new-password';
            }
            if (confirmPasswordInput) confirmPasswordInput.value = '';
            if (otpCodeInput) otpCodeInput.value = '';
            if (submitBtn) submitBtn.textContent = 'Verify Code & Reset Password';
            if (toggleMsg) toggleMsg.textContent = 'Cancel password reset?';
            if (authToggleBtn) authToggleBtn.textContent = 'Back to Sign In';
        } else {
            currentMode = 'login';
            if (authTitle) authTitle.textContent = 'SourNexZ Access';
            if (authSubtitle) authSubtitle.textContent = 'SourNexZ Identity Matrix • Optional API Key';
            emailContainer?.classList.remove('hidden');
            passwordContainer?.classList.remove('hidden');
            forgotPasswordLink?.classList.remove('hidden');
            authSocialSection?.classList.remove('hidden');
            apiKeyContainer?.classList.remove('hidden');
            if (passwordInput) passwordInput.autocomplete = 'current-password';
            if (submitBtn) submitBtn.textContent = 'Sign In to SourNexZ';
            if (toggleMsg) toggleMsg.textContent = 'New to SourNex?';
            if (authToggleBtn) authToggleBtn.textContent = 'Create Account';
        }
    }

    // Modal open/close controls
    window.openAuthModal = function (reasonMessage = '', preferredMode = null) {
        if (!authOverlay) return;
        const keyInput = document.getElementById('user-provider-key');
        if (keyInput) {
            keyInput.value = localStorage.getItem('snx_user_provider_key') || '';
        }
        if (authLimitNotice && authLimitNoticeText) {
            if (reasonMessage) {
                authLimitNoticeText.textContent = reasonMessage;
                authLimitNotice.classList.remove('hidden');
            } else {
                authLimitNotice.classList.add('hidden');
            }
        }
        renderModalMode(preferredMode || (window.isUserLoggedIn ? 'profile' : 'login'));
        authOverlay.classList.remove('hidden');
        authOverlay.setAttribute('aria-hidden', 'false');
    };

    window.closeAuthModal = function () {
        if (!authOverlay) return;
        authOverlay.classList.add('hidden');
        authOverlay.setAttribute('aria-hidden', 'true');
        authLimitNotice?.classList.add('hidden');
        if (typeof window.syncWorkspaceAccess === 'function') {
            window.syncWorkspaceAccess();
        }
    };

    // Toggle password visibility buttons
    document.querySelectorAll('.toggle-password').forEach((btn) => {
        btn.addEventListener('click', () => {
            const input = btn.closest('.relative')?.querySelector('input');
            if (!input) return;
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            btn.setAttribute('aria-pressed', String(show));
        });
    });

    // Optional OpenRouter API key controls
    const saveProviderKeyBtn = document.getElementById('save-provider-key-btn');
    const clearProviderKeyBtn = document.getElementById('clear-provider-key-btn');

    saveProviderKeyBtn?.addEventListener('click', () => {
        const keyInput = document.getElementById('user-provider-key');
        const val = keyInput?.value.trim() || '';
        if (!val.startsWith('sk-') || val.length < 20) {
            notify('Enter a valid provider key starting with "sk-" or click Clear to use default server access.', 'warning');
            return;
        }
        localStorage.setItem('snx_user_provider_key', val);
        notify('Personal API key saved locally. Requests will now use your own key.', 'success');
        if (typeof window.syncWorkspaceAccess === 'function') {
            window.syncWorkspaceAccess();
        }
    });

    clearProviderKeyBtn?.addEventListener('click', () => {
        const keyInput = document.getElementById('user-provider-key');
        if (keyInput) keyInput.value = '';
        localStorage.removeItem('snx_user_provider_key');
        notify('Personal API key cleared. Using SourNex server access.', 'info');
        if (typeof window.syncWorkspaceAccess === 'function') {
            window.syncWorkspaceAccess();
        }
    });

    // Live DB username check during Sign Up
    usernameInput?.addEventListener('input', () => {
        clearTimeout(signupUsernameTimer);
        const val = usernameInput.value.trim();
        if (!val) {
            setStatusBadge(usernameStatusEl, 'Unique handle', 'neutral');
            return;
        }
        signupUsernameTimer = setTimeout(() => {
            checkUsernameInDb(val, usernameStatusEl);
        }, 380);
    });

    // Live & manual DB username check in Profile Settings
    profileUsernameInput?.addEventListener('input', () => {
        clearTimeout(profileUsernameTimer);
        const val = profileUsernameInput.value.trim();
        if (!val) {
            setStatusBadge(profileUsernameStatus, 'Enter 3-24 chars', 'neutral');
            return;
        }
        profileUsernameTimer = setTimeout(() => {
            checkUsernameInDb(val, profileUsernameStatus);
        }, 380);
    });

    profileCheckUsernameBtn?.addEventListener('click', () => {
        checkUsernameInDb(profileUsernameInput?.value || '', profileUsernameStatus);
    });

    profileSaveUsernameBtn?.addEventListener('click', async () => {
        const candidate = profileUsernameInput?.value.trim() || '';
        if (!isValidUsernamePattern(candidate)) {
            notify('Username must be 3-24 characters (letters, numbers, _, ., -).', 'warning');
            return;
        }

        profileSaveUsernameBtn.disabled = true;
        try {
            const check = await checkUsernameInDb(candidate, profileUsernameStatus);
            if (!check.available) {
                notify(check.reason || 'That username is not available.', 'warning');
                return;
            }
            if (check.isCurrent) {
                notify('That is already your active username.', 'info');
                return;
            }

            const res = await postAuth({ action: 'update_username', username: candidate });
            const data = await res.json();
            if (!res.ok || !data.user) {
                notify(data.error || 'Could not update username.', 'error');
                return;
            }

            applyUserSession(data.user, false);
            renderProfileDetails();
            setStatusBadge(profileUsernameStatus, 'Updated', 'ok');
            notify(`Username updated to @${data.user.username}.`, 'success');
        } catch (err) {
            notify(`Username update error: ${err.message}`, 'error');
        } finally {
            profileSaveUsernameBtn.disabled = false;
        }
    });

    // Profile Change / Set Password form
    profilePasswordForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const user = window.currentUser;
        if (!user) return;

        const currentPassword = profileCurrentPassword?.value || '';
        const newPassword = profileNewPassword?.value || '';
        const confirmPw = profileConfirmPassword?.value || '';

        if (user.hasPassword && !currentPassword) {
            notify('Enter your current password.', 'warning');
            return;
        }
        if (newPassword.length < 6) {
            notify('New password must be at least 6 characters.', 'warning');
            return;
        }
        if (newPassword !== confirmPw) {
            notify('New passwords do not match.', 'warning');
            return;
        }

        if (profileSavePasswordBtn) profileSavePasswordBtn.disabled = true;
        try {
            const res = await postAuth({
                action: 'change_password',
                currentPassword,
                newPassword
            });
            const data = await res.json();
            if (!res.ok || !data.user) {
                notify(data.error || 'Could not update password.', 'error');
                return;
            }

            applyUserSession(data.user, false);
            renderProfileDetails();
            notify(data.message || 'Password updated successfully.', 'success');
        } catch (err) {
            notify(`Password update failed: ${err.message}`, 'error');
        } finally {
            if (profileSavePasswordBtn) profileSavePasswordBtn.disabled = false;
        }
    });

    // Profile Sign Out
    profileLogoutBtn?.addEventListener('click', async () => {
        const confirmed = window.showConfirmToast
            ? await window.showConfirmToast('Sign out of your SourNexZ account?', 'Sign Out', 'Stay')
            : true;
        if (!confirmed) return;

        profileLogoutBtn.disabled = true;
        try {
            await postAuth({ action: 'logout' });
            applyUserSession(null, false);
            window.closeAuthModal();
            notify('Signed out cleanly.', 'info');
        } catch (err) {
            notify(`Sign out failed: ${err.message}`, 'error');
        } finally {
            profileLogoutBtn.disabled = false;
        }
    });

    // Switch between Sign In, Create Account, and Recovery modes
    authToggleBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        if (currentMode === 'login') {
            renderModalMode('signup');
        } else {
            renderModalMode('login');
        }
    });

    forgotPasswordLink?.addEventListener('click', () => {
        renderModalMode('recovery_email');
    });

    function getTurnstileTokenIfEnabled() {
        if (!turnstileConfig.enabled) return '';
        const token = window.turnstile && turnstileWidgetId !== null
            ? window.turnstile.getResponse(turnstileWidgetId)
            : '';
        if (!token) {
            notify('Please complete the security CAPTCHA check.', 'warning');
            return null;
        }
        return token;
    }

    // Native SourNexZ Email / Password / OTP / Recovery Form Submit
    authForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (submitBtn) submitBtn.disabled = true;

        try {
            if (currentMode === 'signup') {
                const username = usernameInput?.value.trim() || '';
                const dob = dobInput?.value || '';
                const email = emailInput?.value.trim().toLowerCase() || '';
                const password = passwordInput?.value || '';
                const confirmPw = confirmPasswordInput?.value || '';

                if (!isValidUsernamePattern(username)) {
                    notify('Username must be 3-24 characters (letters, numbers, _, ., -).', 'warning');
                    return;
                }
                if (!isValidEmail(email)) {
                    notify('Enter a valid email address.', 'warning');
                    return;
                }
                if (password.length < 6) {
                    notify('Password must be at least 6 characters.', 'warning');
                    return;
                }
                if (password !== confirmPw) {
                    notify('Passwords do not match.', 'warning');
                    return;
                }
                if (!termsCheckbox?.checked) {
                    notify('Please accept the Terms of Service and Privacy Policy.', 'warning');
                    return;
                }

                const dbCheck = await checkUsernameInDb(username, usernameStatusEl);
                if (!dbCheck.available || dbCheck.isCurrent) {
                    notify(dbCheck.reason || 'That username is already taken.', 'warning');
                    return;
                }

                const turnstileToken = getTurnstileTokenIfEnabled();
                if (turnstileToken === null) return;

                const res = await postAuth({
                    action: 'signup',
                    username,
                    dob,
                    email,
                    password,
                    turnstileToken
                });
                const data = await res.json();
                if (!res.ok) {
                    if (window.turnstile && turnstileWidgetId !== null) {
                        window.turnstile.reset(turnstileWidgetId);
                    }
                    notify(data.error || 'Registration failed.', 'error');
                    return;
                }

                pendingAuthEmail = email;
                renderModalMode('signup_otp');
                notify('Verification code sent to your email.', 'success');
                return;
            }

            if (currentMode === 'signup_otp') {
                const code = otpCodeInput?.value.trim() || '';
                if (!/^\d{6}$/.test(code)) {
                    notify('Enter the 6-digit security code from your email.', 'warning');
                    return;
                }

                const res = await postAuth({ action: 'verify_signup_otp', email: pendingAuthEmail, code });
                const data = await res.json();
                if (!res.ok || !data.user) {
                    notify(data.error || 'OTP verification failed.', 'error');
                    return;
                }

                applyUserSession(data.user, true);
                window.closeAuthModal();
                return;
            }

            if (currentMode === 'recovery_email') {
                const email = emailInput?.value.trim().toLowerCase() || '';
                if (!isValidEmail(email)) {
                    notify('Enter the email address for your SourNexZ account.', 'warning');
                    return;
                }

                const res = await postAuth({ action: 'request_recovery', email });
                const data = await res.json();
                if (!res.ok) {
                    notify(data.error || 'Unable to send recovery code.', 'error');
                    return;
                }

                pendingAuthEmail = email;
                renderModalMode('recovery_reset');
                notify('If an account exists for that email, a 6-digit recovery code has been sent.', 'success');
                return;
            }

            if (currentMode === 'recovery_reset') {
                const code = otpCodeInput?.value.trim() || '';
                const newPassword = passwordInput?.value || '';
                const confirmPw = confirmPasswordInput?.value || '';

                if (!/^\d{6}$/.test(code)) {
                    notify('Enter the 6-digit recovery code.', 'warning');
                    return;
                }
                if (newPassword.length < 6) {
                    notify('New password must be at least 6 characters.', 'warning');
                    return;
                }
                if (newPassword !== confirmPw) {
                    notify('New passwords do not match.', 'warning');
                    return;
                }

                const res = await postAuth({
                    action: 'reset_password',
                    email: pendingAuthEmail,
                    code,
                    newPassword
                });
                const data = await res.json();
                if (!res.ok) {
                    notify(data.error || 'Could not reset password.', 'error');
                    return;
                }

                if (emailInput) emailInput.value = pendingAuthEmail;
                if (passwordInput) passwordInput.value = '';
                renderModalMode('login');
                notify('Password reset! Sign in with your new password.', 'success');
                return;
            }

            // Default: 'login'
            const email = emailInput?.value.trim().toLowerCase() || '';
            const password = passwordInput?.value || '';
            if (!isValidEmail(email) || !password) {
                notify('Enter your email address and password.', 'warning');
                return;
            }

            const res = await postAuth({ action: 'login', email, password });
            const data = await res.json();
            if (!res.ok) {
                notify(data.error || 'Sign in failed.', 'error');
                return;
            }

            if (data.requiresOtp) {
                pendingAuthEmail = email;
                renderModalMode('signup_otp');
                notify(data.message || 'Check your email for the 6-digit verification code.', 'info');
                return;
            }

            if (data.user) {
                applyUserSession(data.user, true);
                window.closeAuthModal();
            }
        } catch (err) {
            notify(`Authentication Error: ${err.message}`, 'error');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    });

    // Direct SourNexZ OAuth endpoints (shows sournexz.vercel.app instead of Auth0)
    googleBtn?.addEventListener('click', () => {
        window.location.href = '/api/auth?action=google';
    });

    githubBtn?.addEventListener('click', () => {
        window.location.href = '/api/auth?action=github';
    });

    // Modal dismiss handlers
    guestBypassBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        window.closeAuthModal();
    });

    authCloseBtn?.addEventListener('click', () => {
        window.closeAuthModal();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && authOverlay && !authOverlay.classList.contains('hidden')) {
            window.closeAuthModal();
        }
    });

    // Clicking topbar pill opens Account/Profile settings modal (whether logged in or Guest)
    globalAccountBtn?.addEventListener('click', () => {
        window.openAuthModal('', window.isUserLoggedIn ? 'profile' : 'login');
    });

    function updateHeaderIdentity(statusLabel, username, isLoggedIn) {
        if (accountStatusLabel) accountStatusLabel.textContent = statusLabel;
        if (accountStatusDot) {
            accountStatusDot.className = isLoggedIn
                ? 'h-2 w-2 rounded-full bg-emerald-500 shadow-[0_0_8px_#10b981] shrink-0'
                : 'h-2 w-2 rounded-full bg-zinc-500 shrink-0';
        }
        if (username && headerUsername) {
            headerUsername.textContent = `@${username}`;
            headerUsername.classList.remove('hidden');
        } else if (headerUsername) {
            headerUsername.classList.add('hidden');
        }
    }

    function applyUserSession(user, justAuthenticated = false) {
        if (user) {
            window.currentUser = user;
            window.isUserLoggedIn = true;

            const cleanHandle = String(user.username || (user.email ? user.email.split('@')[0] : 'operator'))
                .replace(/\s+/g, '')
                .slice(0, 24);
            updateHeaderIdentity('Authenticated', cleanHandle, true);

            if (justAuthenticated) {
                notify(`Welcome, @${cleanHandle}!`, 'success');
            }
        } else {
            window.currentUser = null;
            window.isUserLoggedIn = false;
            updateHeaderIdentity('Guest Profile', null, false);
        }

        if (typeof window.syncWorkspaceAccess === 'function') {
            window.syncWorkspaceAccess();
        }

        window.dispatchEvent(new CustomEvent('snx:authchange', {
            detail: { user: window.currentUser }
        }));
    }

    async function initSourNexSession() {
        const params = new URLSearchParams(window.location.search);
        let justAuthenticated = false;

        if (params.has('auth_error')) {
            const errMsg = params.get('auth_error') || 'Authentication failed.';
            window.history.replaceState({}, document.title, window.location.pathname);
            notify(errMsg, 'error');
        } else if (params.get('auth') === 'success') {
            window.history.replaceState({}, document.title, window.location.pathname);
            justAuthenticated = true;
        }

        try {
            const res = await fetch('/api/auth?action=session', {
                method: 'GET',
                credentials: 'same-origin'
            });
            if (!res.ok) {
                applyUserSession(null, false);
                return;
            }
            const data = await res.json();
            applyUserSession(data.user || null, justAuthenticated);
        } catch (err) {
            console.warn('Session check fallback to Guest mode:', err);
            applyUserSession(null, false);
        }
    }

    initSourNexSession();
});
