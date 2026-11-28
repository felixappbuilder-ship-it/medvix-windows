// scripts/pages/login.js
import * as auth from '../auth.js';
import * as ui from '../ui.js';
import * as router from '../router.js';
import * as redirect from '../redirect.js';
import * as validation from '../validation.js';
import * as security from '../security.js';
import * as utils from '../utils.js';

// Helper to render the native Google button UI
function renderGoogleButton(container, onClick) {
    container.innerHTML = `
        <button type="button" class="btn-google-login" style="display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; padding: 10px; border: 1px solid #dadce0; border-radius: 4px; background: white; color: #3c4043; font-family: 'Roboto', sans-serif; font-size: 14px; font-weight: 500; cursor: pointer; transition: background 0.15s;">
            <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
            <span>Continue with Google</span>
        </button>
    `;
    const btn = container.querySelector('button');
    if (btn) {
        btn.addEventListener('mouseenter', () => btn.style.background = '#f8f9fa');
        btn.addEventListener('mouseleave', () => btn.style.background = 'white');
        btn.addEventListener('click', onClick);
    }
}

export async function init(context) {
    ui.applyTheme();

    // ── Redirect context ─────────────────────────────────────────
    const redirectCtx = redirect.readRedirectContext();
    const redirectTarget = redirectCtx.returnTo || null;

    if (auth.checkAuth()) {
        redirect.consumeAndReturn('subjects');
        return;
    }

    // ---- DOM refs ----
    const $ = (sel) => context.root.querySelector(sel);

    const loginForm = $('#login-form');
    const emailInput = $('#email');
    const passwordInput = $('#password');
    const toggleBtn = $('#togglePassword');
    const rememberCheck = $('#remember');
    const forgotBtn = $('#forgotBtn');
    const signupBtn = $('#signupBtn');
    const backBtn = $('#backBtn');
    const themeToggle = $('#themeToggle');
    const googleContainer = $('#google-login-container');

    // ---- Live validation ----
    validation.setupLiveValidation('login-form', {
        email: { required: true, email: true },
        password: { required: true, min: 8 }
    });

    // ---- Remembered email ----
    const rememberedEmail = utils.getLocalStorage('rememberedEmail');
    if (rememberedEmail && emailInput) {
        emailInput.value = rememberedEmail;
        if (rememberCheck) rememberCheck.checked = true;
    }

    // ---- Theme toggle ----
    if (themeToggle) {
        themeToggle.addEventListener('click', () => ui.toggleTheme());
    }

    // ---- Toggle password visibility ----
    if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
            ui.togglePasswordVisibility('password');
        });
    }

    // ---- Forgot password ----
    if (forgotBtn) {
        forgotBtn.addEventListener('click', () => {
            let url = 'forgot-password';
            if (redirectTarget) {
                url += `?redirect=${encodeURIComponent(redirectTarget)}`;
                if (redirectCtx.reason) {
                    url += `&redirect_reason=${encodeURIComponent(redirectCtx.reason)}`;
                }
            }
            router.navigateTo(url);
        });
    }

    // ---- Signup ----
    if (signupBtn) {
        signupBtn.addEventListener('click', () => {
            let url = 'signup';
            if (redirectTarget) {
                url += `?redirect=${encodeURIComponent(redirectTarget)}`;
                if (redirectCtx.reason) {
                    url += `&redirect_reason=${encodeURIComponent(redirectCtx.reason)}`;
                }
            }
            router.navigateTo(url);
        });
    }

    // ---- Back ----
    if (backBtn) {
        backBtn.addEventListener('click', () => router.navigateTo('welcome'));
    }

    // ============================================================
    // GOOGLE SIGN-IN (Tauri Loopback Flow)
    // ============================================================
    if (googleContainer) {
        renderGoogleButton(googleContainer, async () => {
            ui.showLoading('Signing in with Google…');
            try {
                // auth.loginWithGoogle handles the loopback flow internally
                const result = await auth.loginWithGoogle();

                if (result.requiresLink) {
                    ui.hideLoading();
                    openGoogleLinkModal({
                        email: result.email,
                        linkToken: result.linkToken,
                        deviceId: result.deviceId,
                        deviceInfo: result.deviceInfo,
                    });
                    return;
                }

                ui.hideLoading();
                ui.showToast(
                    result.isNewUser ? 'Account created — welcome!' : 'Signed in with Google',
                    'success'
                );
                redirect.consumeAndReturn('subjects');
            } catch (err) {
                ui.hideLoading();
                if (err.code === 'DEVICE_LIMIT_REACHED') {
                    openDeviceLimitModal(err.deviceLimitPayload, { redirectTarget });
                    return;
                }
                ui.showToast(err.message || 'Google sign-in failed', 'error');
            }
        });
    }

    // ============================================================
    // PASSWORD LOGIN
    // ============================================================
    if (loginForm) {
        loginForm.addEventListener('submit', async (event) => {
            event.preventDefault();

            const email = emailInput.value.trim();
            const password = passwordInput.value;
            const remember = rememberCheck ? rememberCheck.checked : false;

            if (!validation.validateEmail(email) && !validation.validatePhone(email)) {
                ui.showToast('Enter a valid email or Kenyan phone', 'error');
                return;
            }
            if (!validation.validatePassword(password)) {
                ui.showToast('Password must be 8+ chars with upper, lower, number', 'error');
                return;
            }

            ui.showLoading();
            try {
                await auth.login(email, password);

                if (remember) utils.setLocalStorage('rememberedEmail', email);
                else utils.removeLocalStorage('rememberedEmail');

                ui.hideLoading();
                ui.showToast('Login successful!', 'success');
                redirect.consumeAndReturn('subjects');
            } catch (error) {
                ui.hideLoading();
                if (error.code === 'DEVICE_LIMIT_REACHED') {
                    openDeviceLimitModal(error.deviceLimitPayload, { redirectTarget });
                    return;
                }
                if (error.code === 'ACCOUNT_LOCKED') {
                    ui.showToast(error.message || 'Account locked.', 'error');
                    router.navigateTo('locked?reason=time_manipulation');
                    return;
                }
                ui.showToast(error.message || 'Login failed', 'error');
            }
        });
    }

    // ============================================================
    // DEVICE LIMIT MODAL
    // ============================================================
    function openDeviceLimitModal(payload, { redirectTarget: redir }) {
        const { devices, maxDevices, devicesUsed, switchToken } = payload || {};

        if (!switchToken || !Array.isArray(devices)) {
            ui.showToast('Device limit reached but response was incomplete.', 'error');
            return;
        }

        const modal = $('#device-limit-modal');
        if (!modal) {
            ui.showToast(
                `You're already signed in on ${maxDevices} device(s). Remove one from Settings → Devices to continue.`,
                'warning',
                8000
            );
            return;
        }

        const titleEl = $('#device-limit-title');
        const messageEl = $('#device-limit-message');
        const listEl = $('#device-limit-list');
        const upgradeSection = $('#device-limit-upgrade-section');
        const upgradeBtn = $('#device-limit-upgrade');

        const max = maxDevices ?? 1;
        const used = devicesUsed ?? devices.length;
        const platformMax =
            payload?.platformMaxDevices ??
            utils.getLocalStorage('appConfig', null)?.maxDevicesPerSubscription ??
            2;

        if (max === 1) {
            if (titleEl) titleEl.textContent = 'Device limit reached';
            if (messageEl) {
                messageEl.innerHTML = `
                    <p>Your plan supports <strong>1 device</strong>, and you're already signed in on it.</p>
                    <p>To use this device too, you can either:</p>
                    <ul class="device-limit-options">
                        <li><strong>Remove</strong> the currently-signed-in device below, or</li>
                        <li><strong>Upgrade</strong> to the 2-device plan.</li>
                    </ul>
                `;
            }
            renderDeviceList(listEl, devices);
            if (upgradeSection) upgradeSection.style.display = '';
            if (upgradeBtn) {
                upgradeBtn.onclick = () => {
                    modal.style.display = 'none';
                    const params = new URLSearchParams();
                    params.set('highlight', 'two-device');
                    if (redir) params.set('redirect', redir);
                    router.navigateTo(`subscription?${params.toString()}`);
                };
            }
        } else {
            if (titleEl) titleEl.textContent = 'Device limit reached';
            if (messageEl) {
                messageEl.innerHTML = `
                    <p>You're signed in on <strong>${used}</strong> of <strong>${max}</strong> allowed devices.</p>
                    <p>Remove one of the devices below to continue.</p>
                `;
            }
            renderDeviceList(listEl, devices);
            if (upgradeSection) upgradeSection.style.display = 'none';
        }

        modal.style.display = 'flex';
        const cancelBtn = $('#device-limit-cancel');
        const closeBtn = $('#device-limit-close');
        if (cancelBtn) cancelBtn.style.display = 'none';
        if (closeBtn) closeBtn.style.display = 'none';

        if (listEl) {
            listEl.querySelectorAll('.btn-remove-device').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    const deviceToRemoveId = btn.getAttribute('data-device-id');
                    if (!deviceToRemoveId) return;
                    btn.disabled = true;
                    btn.textContent = 'Removing…';
                    try {
                        await auth.removeDeviceAndContinue(switchToken, deviceToRemoveId);
                        modal.style.display = 'none';
                        ui.showToast('Device removed. You are now signed in here.', 'success');
                        redirect.consumeAndReturn('subjects');
                    } catch (err) {
                        ui.showToast(err.message || 'Could not remove device', 'error');
                        btn.disabled = false;
                        btn.textContent = 'Remove';
                    }
                });
            });
        }
    }

    function renderDeviceList(listEl, devices) {
        if (!listEl) return;
        listEl.innerHTML = (devices || []).map((d) => {
            const name = d.deviceName || d.deviceId || 'Unknown device';
            const platform = d.platform || 'unknown';
            const lastSeen = formatRelativeTime(d.lastSeen);
            const current = d.isCurrent ? '<span class="device-current">This device</span>' : '';
            const removeBtn = d.isCurrent ? '<span class="device-current-note">Currently signing in here</span>' : `<button class="btn-outline btn-remove-device" data-device-id="${escapeHtml(d.deviceId)}">Remove</button>`;
            return `
                <li class="device-limit-item">
                    <div class="device-limit-info">
                        <div class="device-limit-name">${escapeHtml(name)} ${current}</div>
                        <div class="device-limit-meta">${escapeHtml(platform)} · ${lastSeen}</div>
                    </div>
                    <div class="device-limit-actions">${removeBtn}</div>
                </li>
            `;
        }).join('');
    }

    // ============================================================
    // ACCOUNT LINKING MODAL
    // ============================================================
    function openGoogleLinkModal({ email: linkedEmail, linkToken, deviceId, deviceInfo }) {
        const modal = $('#google-link-modal');
        const emailEl = $('#google-link-email');
        const pwdInput = $('#google-link-password');
        const submitBtn = $('#google-link-submit');
        const cancelBtn = $('#google-link-cancel');
        const closeBtn = $('#google-link-close');

        emailEl.textContent = linkedEmail;
        pwdInput.value = '';
        modal.style.display = 'flex';
        setTimeout(() => pwdInput.focus(), 100);

        // No longer need to disable Google AutoSelect since we used the loopback flow
        const close = () => { modal.style.display = 'none'; };

        const submit = async () => {
            const pwd = pwdInput.value;
            if (!pwd) {
                ui.showFormError('google-link-password', 'Password required');
                return;
            }
            ui.clearFormError('google-link-password');

            submitBtn.disabled = true;
            submitBtn.textContent = 'Connecting…';

            try {
                await auth.linkGoogleAccount({
                    linkToken,
                    password: pwd,
                    deviceId,
                    deviceInfo,
                });

                modal.style.display = 'none';
                ui.showToast('Google connected to your account', 'success');
                redirect.consumeAndReturn('subjects');
            } catch (err) {
                if (err.code === 'DEVICE_LIMIT_REACHED') {
                    modal.style.display = 'none';
                    openDeviceLimitModal(err.deviceLimitPayload, { redirectTarget });
                    return;
                }
                ui.showToast(err.message || 'Could not connect Google', 'error');
                ui.showFormError('google-link-password', err.message || 'Invalid password');
            } finally {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Connect Google';
            }
        };

        submitBtn.onclick = submit;
        cancelBtn.onclick = close;
        closeBtn.onclick = close;
        pwdInput.onkeydown = (e) => {
            if (e.key === 'Enter') { e.preventDefault(); submit(); }
        };
    }

    // ============================================================
    // HELPERS
    // ============================================================
    function formatRelativeTime(ts) {
        if (!ts) return 'never';
        const diff = Date.now() - ts;
        const min = Math.floor(diff / 60000);
        if (min < 1) return 'active now';
        if (min < 60) return `${min}m ago`;
        const hr = Math.floor(min / 60);
        if (hr < 24) return `${hr}h ago`;
        const day = Math.floor(hr / 24);
        if (day < 7) return `${day}d ago`;
        const wk = Math.floor(day / 7);
        if (wk < 5) return `${wk}w ago`;
        const mo = Math.floor(day / 30);
        return `${mo}mo ago`;
    }

    function escapeHtml(str) {
        if (str == null) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    redirect.consumeSnapshot();
    console.log('[Login] Initialized.');
}

export function destroy() {
    // Nothing to clean up
}