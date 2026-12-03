
// scripts/auth/google.js

// Must match an accepted audience in Convex token verification.
const GOOGLE_CLIENT_ID =
    '811569563531-s9dhe1v0jvgdo0ii48ce7h933l07pq9k.apps.googleusercontent.com';

const GOOGLE_TIMEOUT_MS = 10 * 60 * 1000;

// This exact placeholder must remain unencoded.
// Rust replaces it with the actual loopback redirect URI.
const REDIRECT_URI_PLACEHOLDER = '{{REDIRECT_URI}}';

function invokeRust(cmd, args = {}) {
    if (!window.__TAURI_INTERNALS__?.invoke) {
        return Promise.reject(
            new Error('Tauri native bridge is unavailable in this environment.')
        );
    }

    return window.__TAURI_INTERNALS__.invoke(cmd, args);
}

/**
 * Encodes bytes using Base64 URL-safe encoding.
 */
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

/**
 * Generates cryptographically secure random Base64URL data.
 */
function generateRandomValue(byteLength = 32) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
    return base64URLEncode(bytes.buffer);
}

/**
 * Generates an RFC 7636-compatible PKCE verifier and S256 challenge.
 *
 * A 32-byte random value produces a 43-character verifier.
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
 * Builds the Google authorization URL template.
 *
 * IMPORTANT:
 * Do not put redirect_uri inside URLSearchParams.
 * Doing so URL-encodes the braces and prevents Rust from replacing
 * the {{REDIRECT_URI}} placeholder.
 */
function buildAuthorizationUrl({ challenge, state }) {
    const params = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        response_type: 'code',
        scope: 'openid email profile',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
    });

    return (
        'https://accounts.google.com/o/oauth2/v2/auth?' +
        `redirect_uri=${REDIRECT_URI_PLACEHOLDER}&` +
        params.toString()
    );
}

/**
 * Validates the callback returned by the Rust loopback listener.
 */
function validateCallback(callbackUrl, expectedState) {
    let callback;

    try {
        callback = new URL(callbackUrl);
    } catch {
        throw new Error(
            'Google returned an invalid authentication response.'
        );
    }

    // Only accept HTTP loopback callbacks.
    const isLoopback =
        callback.protocol === 'http:' &&
        (
            callback.hostname === '127.0.0.1' ||
            callback.hostname === 'localhost' ||
            callback.hostname === '[::1]'
        );

    if (!isLoopback) {
        throw new Error(
            'Google authentication returned an unexpected callback address.'
        );
    }

    if (callback.username || callback.password) {
        throw new Error('Invalid Google authentication callback.');
    }

    // Validate OAuth state before accepting either success or error.
    const returnedState = callback.searchParams.get('state');

    if (!returnedState || returnedState !== expectedState) {
        throw new Error(
            'Google sign-in security validation failed. Please try again.'
        );
    }

    const error = callback.searchParams.get('error');

    if (error) {
        const description = callback.searchParams.get('error_description');

        throw new Error(
            description
                ? `Google login failed: ${description}`
                : `Google login failed: ${error}`
        );
    }

    const code = callback.searchParams.get('code');

    if (!code) {
        throw new Error(
            'No authorization code was returned by Google.'
        );
    }

    return {
        code,
        redirectUri: callback.origin,
    };
}

/**
 * Exchanges the authorization code for Google tokens.
 */
async function exchangeAuthorizationCode({ code, verifier, redirectUri }) {
    let response;

    try {
        response = await fetch('https://oauth2.googleapis.com/token', {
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
            'Could not contact Google to complete sign-in. ' +
            'Check your internet connection and try again.'
        );
    }

    let tokens;

    try {
        tokens = await response.json();
    } catch {
        throw new Error(
            'Google returned an unreadable token response.'
        );
    }

    if (!response.ok || !tokens.id_token) {
        const detail =
            tokens.error_description ||
            tokens.error ||
            'Google did not return an ID token.';

        throw new Error(detail);
    }

    return tokens.id_token;
}

/**
 * Starts desktop Google Sign-In through the Rust loopback listener.
 *
 * Flow:
 * 1. Generate PKCE verifier and challenge.
 * 2. Generate OAuth state.
 * 3. Build the authorization URL template.
 * 4. Ask Rust to open the system browser and wait for the callback.
 * 5. Validate the callback and exchange the authorization code.
 *
 * @returns {Promise<string>} Google ID token (JWT).
 */
export async function signInWithGoogleDesktop() {
    const { verifier, challenge } = await generatePKCE();

    // Protect against callback substitution and cross-request confusion.
    const state = generateRandomValue(32);

    const authUrlTemplate = buildAuthorizationUrl({
        challenge,
        state,
    });

    let timeoutId;

    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            reject(
                new Error(
                    'Google sign-in timed out after 10 minutes. ' +
                    'Please try again.'
                )
            );
        }, GOOGLE_TIMEOUT_MS);
    });

    let callbackUrl;

    try {
        callbackUrl = await Promise.race([
            invokeRust('start_google_oauth', {
                authUrlTemplate,
            }),
            timeoutPromise,
        ]);
    } finally {
        clearTimeout(timeoutId);
    }

    const { code, redirectUri } = validateCallback(
        callbackUrl,
        state
    );

    return exchangeAuthorizationCode({
        code,
        verifier,
        redirectUri,
    });
}

// Compatibility exports: retain existing imports across the codebase.
export const GOOGLE_WEB_CLIENT_ID = GOOGLE_CLIENT_ID;

export function disableGoogleAutoSelect() {}

/**
 * Cancellation requires a Rust-side cancellation command.
 * This remains a compatibility placeholder until that command
 * is implemented and connected to the frontend.
 */
export function cancelGoogleSignIn() {}
