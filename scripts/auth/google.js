// scripts/auth/google.js

// ⚠️ Use your Desktop/Web Client ID here.
// It must match an accepted audience in your Convex backend token verification.
const GOOGLE_CLIENT_ID = '811569563531-s9dhe1v0jvgdo0ii48ce7h933l07pq9k.apps.googleusercontent.com';

function invokeRust(cmd, args = {}) {
    if (!window.__TAURI_INTERNALS__?.invoke) {
        return Promise.reject(new Error('Tauri native bridge is unavailable in this environment.'));
    }
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

function base64URLEncode(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

async function generatePKCE() {
    const array = new Uint32Array(56);
    crypto.getRandomValues(array);
    const verifier = Array.from(array, dec => dec.toString(16).padStart(2, '0')).join('');

    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const hash = await crypto.subtle.digest('SHA-256', data);
    const challenge = base64URLEncode(hash);

    return { verifier, challenge };
}

/**
 * Starts the desktop Google Sign-In flow via pure Rust loopback TcpListener.
 * Opens the system browser, catches the loopback redirect, and returns the idToken.
 * @returns {Promise<string>} The Google ID Token (JWT)
 */
export async function signInWithGoogleDesktop() {
    const { verifier, challenge } = await generatePKCE();

    // Rust replaces {{REDIRECT_URI}} with the exact ephemeral http://127.0.0.1:<port> it binds
    const authUrlTemplate =
        `https://accounts.google.com/o/oauth2/v2/auth?` +
        `client_id=${GOOGLE_CLIENT_ID}&` +
        `redirect_uri={{REDIRECT_URI}}&` +
        `response_type=code&` +
        `scope=openid%20email%20profile&` +
        `code_challenge=${challenge}&` +
        `code_challenge_method=S256`;

    // Enforce a 5-minute timeout on the frontend promise
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            reject(new Error('Google login timed out.'));
        }, 1000 * 60 * 5);
    });

    let callbackUrl;
    try {
        callbackUrl = await Promise.race([
            invokeRust('start_google_oauth', { authUrlTemplate }),
            timeoutPromise,
        ]);
    } finally {
        clearTimeout(timeoutId);
    }

    const urlObj = new URL(callbackUrl);
    const code = urlObj.searchParams.get('code');
    const error = urlObj.searchParams.get('error');
    const redirectUri = urlObj.origin; // Exact http://127.0.0.1:<port> used during auth

    if (error) {
        throw new Error(`Google login failed: ${error}`);
    }

    if (!code) {
        throw new Error('No authorization code returned.');
    }

    // Exchange the authorization code for tokens using PKCE
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: GOOGLE_CLIENT_ID,
            code,
            code_verifier: verifier,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
        }),
    });

    const tokens = await tokenRes.json();
    if (!tokens.id_token) {
        const detail = tokens.error_description || tokens.error || 'Failed to retrieve ID token from Google.';
        throw new Error(detail);
    }

    return tokens.id_token;
}

// Compatibility exports so existing imports across the codebase do not break
export const GOOGLE_WEB_CLIENT_ID = GOOGLE_CLIENT_ID;
export function disableGoogleAutoSelect() {}
export function cancelGoogleSignIn() {}