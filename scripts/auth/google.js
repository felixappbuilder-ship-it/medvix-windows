
// scripts/auth/google.js

// Must match an accepted audience in Convex token verification.
const GOOGLE_CLIENT_ID =
    '811569563531-s9dhe1v0jvgdo0ii48ce7h933l07pq9k.apps.googleusercontent.com';

const GOOGLE_TIMEOUT_MS = 10 * 60 * 1000;

function invokeRust(cmd, args = {}) {
    if (!window.__TAURI_INTERNALS__?.invoke) {
        return Promise.reject(
            new Error('Tauri native bridge is unavailable in this environment.')
        );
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

function generateRandomValue(byteLength = 32) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
    return base64URLEncode(bytes.buffer);
}

/**
 * Generates an RFC 7636-compatible PKCE verifier and S256 challenge.
 *
 * A 32-byte random value encoded as base64url produces a 43-character
 * verifier, within the required 43–128 character range.
 */
async function generatePKCE() {
    const verifier = generateRandomValue(32);

    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);

    const hash = await crypto.subtle.digest('SHA-256', data);
    const challenge = base64URLEncode(hash);

    return { verifier, challenge };
}

/**
 * Starts desktop Google Sign-In through the Rust loopback listener.
 *
 * Opens the system browser and waits for Google's redirect.
 * The frontend allows up to 10 minutes for slow PCs or browsers.
 *
 * @returns {Promise<string>} Google ID token (JWT)
 */
export async function signInWithGoogleDesktop() {
    const { verifier, challenge } = await generatePKCE();

    // Prevent callback substitution and cross-request confusion.
    const state = generateRandomValue(32);

    const authParams = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        redirect_uri: '{{REDIRECT_URI}}',
        response_type: 'code',
        scope: 'openid email profile',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
    });

    const authUrlTemplate =
        `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`;

    let timeoutId;

    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            reject(
                new Error(
                    'Google sign-in timed out after 10 minutes. Please try again.'
                )
            );
        }, GOOGLE_TIMEOUT_MS);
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

    let callback;

    try {
        callback = new URL(callbackUrl);
    } catch {
        throw new Error('Google returned an invalid authentication response.');
    }

    const returnedState = callback.searchParams.get('state');
    const code = callback.searchParams.get('code');
    const error = callback.searchParams.get('error');

    // Validate state before accepting either success or error responses.
    if (!returnedState || returnedState !== state) {
        throw new Error(
            'Google sign-in security validation failed. Please try again.'
        );
    }

    if (error) {
        const description = callback.searchParams.get('error_description');

        throw new Error(
            description
                ? `Google login failed: ${description}`
                : `Google login failed: ${error}`
        );
    }

    if (!code) {
        throw new Error('No authorization code was returned by Google.');
    }

    // The redirect URI must match the exact URI used in the authorization
    // request. Rust replaces {{REDIRECT_URI}} with its actual loopback URI.
    const redirectUri = callback.origin;

    let tokenRes;

    try {
        tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                client_id: GOOGLE_CLIENT_ID,
                code,
                code_verifier: verifier,
                grant_type: 'authorization_code',
                redirect_uri: redirectUri,
            }),
        });
    } catch {
        throw new Error(
            'Could not contact Google to complete sign-in. Check your internet connection and try again.'
        );
    }

    let tokens;

    try {
        tokens = await tokenRes.json();
    } catch {
        throw new Error('Google returned an unreadable token response.');
    }

    if (!tokenRes.ok || !tokens.id_token) {
        const detail =
            tokens.error_description ||
            tokens.error ||
            'Google did not return an ID token.';

        throw new Error(detail);
    }

    return tokens.id_token;
}

// Compatibility exports: retain existing imports across the application.
export const GOOGLE_WEB_CLIENT_ID = GOOGLE_CLIENT_ID;

export function disableGoogleAutoSelect() {}

// Cancellation requires a matching Rust-side cancellation command.
// This compatibility function is intentionally not pretending to cancel
// the native listener.
export function cancelGoogleSignIn() {}
