// security/device.js

/**
 * MedVix Device Identity & Hardware Info (Windows/Tauri).
 *
 * Retrieves true hardware specs (CPU, RAM, OS) directly from the Rust backend
 * via `invoke('get_hardware_info')`, bypassing browser privacy limits.
 *
 * ─── DEVICEINFO SHAPE ─────────────────────────────────────────────────────
 *   platform    'windows' | 'web'                        (internal routing tag)
 *   browser     'Edge WebView2' | 'Chrome' | ...         (engine name)
 *   model       "Intel Core i9..." | "Windows PC"        (CPU model)
 *   osName      "Windows" | "macOS" | "Linux" | null
 *   osVersion   "11" | "10" | null
 *   appVersion  "1.0.0" | null
 *   cpu_cores   24                                       (Actual thread count)
 *   ram_total_mb 32768                                   (Actual RAM in MB)
 *
 * ─── IDENTITY STABILITY ───────────────────────────────────────────────────
 * deviceId is a *stable device identity signal* for subscription
 * authorization. On Windows/Web, it is derived from a persistent 
 * crypto.randomUUID() stored in local storage.
 */

import { invoke } from '@tauri-apps/api/core';
import * as utils from '../utils.js';

const RAW_KEY       = 'medvix.device.raw';        // persistent fallback UUID
const ID_KEY        = 'medvix.device.id';         // cached derived MedVix ID
const ID_SOURCE_KEY = 'medvix.device.id.source';  // 'local' | 'fallback'
const INFO_KEY      = 'medvix.device.info';       // cached normalized info
const INFO_SOURCE_KEY = 'medvix.device.info.source';

const ID_NAMESPACE = 'medvix.device.v1';

// Form guard for cached IDs. Anything else is treated as corrupt and re-derived.
const MEDVIX_ID_RE = /^dv_[0-9a-f]{32}$/;

let _deviceId    = null;
let _deviceInfo  = null;
let _appVersion  = null;
let _pendingId   = null;
let _pendingInfo = null;

let _idSource   = null;
let _infoSource = null;

// ---------------------------------------------------------------- crypto ---

function randomUuid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if (globalThis.crypto?.getRandomValues) {
        crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input) {
    if (globalThis.crypto?.subtle) {
        try {
            const buf = new TextEncoder().encode(input);
            const digest = await crypto.subtle.digest('SHA-256', buf);
            return [...new Uint8Array(digest)]
                .map(b => b.toString(16).padStart(2, '0'))
                .join('');
        } catch { /* fall through */ }
    }
    return fnv1aRepeat(input);
}

function fnv1aRepeat(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0').repeat(8);
}

async function deriveMedvixId(source) {
    const hex = await sha256Hex(`${ID_NAMESPACE}:${source}`);
    return `dv_${hex.slice(0, 32)}`;
}

// ----------------------------------------------------------- platform ------

/**
 * Detects if running inside Tauri (Windows desktop app) or a standard browser.
 */
function runtime() {
    try {
        if (typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)) {
            return 'windows';
        }
    } catch { /* ignore */ }
    return 'web';
}

// ------------------------------------------------------------- app info ----

export function setAppVersion(v) { _appVersion = v; }
export function getAppVersion() { return _appVersion; }

// -------------------------------------------------------- sync accessors ---

export function getCachedDeviceId()   { return _deviceId; }
export function getCachedDeviceInfo() { return _deviceInfo; }
export function deviceIdIsFallback()   { return _idSource   === 'fallback'; }
export function deviceInfoIsFallback() { return _infoSource === 'fallback'; }
export function getDeviceIdSource()    { return _idSource;   }
export function getDeviceInfoSource()  { return _infoSource; }

// ------------------------------------------------------------- fallbacks ---

function getOrCreateRawUuid(platformTag) {
    let raw = utils.getLocalStorage(RAW_KEY);
    if (typeof raw !== 'string' || raw.length < 8) {
        raw = `${platformTag}-${randomUuid()}`;
        utils.setLocalStorage(RAW_KEY, raw);
    }
    return raw;
}

async function fallbackDeviceId(platformTag) {
    const raw = getOrCreateRawUuid(platformTag);
    return deriveMedvixId(`${platformTag}:${raw}`);
}

function fallbackDeviceInfo(platformTag, reason) {
    const diagnosticFields = {
        _fallback:       true,
        _fallbackReason: reason || 'unavailable',
    };

    if (!platformTag || platformTag === 'web') {
        const browser = detectBrowserName();
        return {
            platform:   'web',
            browser,
            model:      browser,
            osName:     detectWebOsName(),
            osVersion:  null,
            appVersion: getAppVersion(),
            ...diagnosticFields,
        };
    }

    // Fallback if the Rust command fails unexpectedly
    return {
        platform:   'windows',
        browser:    'Edge WebView2',
        model:      'Windows Desktop',
        osName:     'Windows',
        osVersion:  '10 / 11',
        appVersion: getAppVersion(),
        cores:      navigator.hardwareConcurrency || null,
        memory:     navigator.deviceMemory || null,
        ...diagnosticFields,
    };
}

// -------------------------------------------------------------- device ID --

export async function getDeviceId() {
    if (_pendingId) return _pendingId;
    if (_deviceId)  return _deviceId;

    const cached       = utils.getLocalStorage(ID_KEY);
    const cachedSource = utils.getLocalStorage(ID_SOURCE_KEY);

    if (isValidMedvixId(cached) && (cachedSource === 'native' || cachedSource === 'local')) {
        _deviceId = cached;
        _idSource = cachedSource;
        return _deviceId;
    }

    if (cached && !isValidMedvixId(cached)) {
        utils.removeLocalStorage(ID_KEY);
        utils.removeLocalStorage(ID_SOURCE_KEY);
    } else if (isValidMedvixId(cached) && cachedSource === 'fallback') {
        _deviceId = cached;
        _idSource = 'fallback';
    }

    _pendingId = (async () => {
        try {
            const rt = runtime();
            const id = await fallbackDeviceId(rt);
            _deviceId = id;
            _idSource = 'local';
            utils.setLocalStorage(ID_KEY, id);
            utils.setLocalStorage(ID_SOURCE_KEY, 'local');
            return id;
        } catch (err) {
            console.error('[device] resolveDeviceId threw unexpectedly', err);
            const id = await fallbackDeviceId('web');
            _deviceId = id;
            _idSource = 'fallback';
            utils.setLocalStorage(ID_KEY, id);
            utils.setLocalStorage(ID_SOURCE_KEY, 'fallback');
            return id;
        } finally {
            _pendingId = null;
        }
    })();

    return _pendingId;
}

function isValidMedvixId(id) {
    return typeof id === 'string' && MEDVIX_ID_RE.test(id);
}

// ------------------------------------------------------------ device info --

export async function getDeviceInfo() {
    if (_deviceInfo) return _deviceInfo;

    const cachedRaw    = utils.getLocalStorage(INFO_KEY);
    const cachedSource = utils.getLocalStorage(INFO_SOURCE_KEY);

    if (cachedRaw) {
        try {
            const cached = JSON.parse(cachedRaw);
            if (cached && typeof cached === 'object' && !cached._fallback) {
                // Discard caches written before hardware info was added
                const staleLocalCache =
                    (cached.platform === 'web' || cached.platform === 'windows') &&
                    !cached.browser;

                if (!staleLocalCache) {
                    _deviceInfo = cached;
                    _infoSource = cachedSource || 'local';
                    return _deviceInfo;
                }

                utils.removeLocalStorage(INFO_KEY);
                utils.removeLocalStorage(INFO_SOURCE_KEY);
            }
        } catch {
            utils.removeLocalStorage(INFO_KEY);
            utils.removeLocalStorage(INFO_SOURCE_KEY);
        }
    }

    if (_pendingInfo) return _pendingInfo;

    _pendingInfo = (async () => {
        try {
            const rt = runtime();
            const info = rt === 'windows' ? await normalizeWindowsInfo() : normalizeWebInfo();
            
            _deviceInfo = info;
            _infoSource = 'local';
            utils.setLocalStorage(INFO_KEY, JSON.stringify(info));
            utils.setLocalStorage(INFO_SOURCE_KEY, 'local');
            return info;
        } catch (err) {
            console.error('[device] resolveDeviceInfo threw unexpectedly', err);
            const info = fallbackDeviceInfo('web', 'unexpected-error');
            _deviceInfo = info;
            _infoSource = 'fallback';
            utils.setLocalStorage(INFO_KEY, JSON.stringify(info));
            utils.setLocalStorage(INFO_SOURCE_KEY, 'fallback');
            return info;
        } finally {
            _pendingInfo = null;
        }
    })();

    return _pendingInfo;
}

/**
 * Calls the Rust backend to get real hardware stats.
 */
async function normalizeWindowsInfo() {
    try {
        // Fetch actual PC specs from the OS via Tauri
        const hw = await invoke('get_hardware_info');

        return {
            platform:   'windows',
            browser:    'Edge WebView2',
            model:      hw.cpu_brand || 'Windows PC',
            osName:     hw.os_name || 'Windows',
            osVersion:  hw.os_version || null,
            appVersion: getAppVersion(),
            
            // Real Hardware Specs
            cpu_cores:  hw.cpu_cores || null,
            ram_total_mb: hw.total_memory_mb || null,
        };
    } catch (err) {
        console.warn('[device] Failed to fetch hardware info from Rust, falling back', err);
        
        return {
            platform:   'windows',
            browser:    'Edge WebView2',
            model:      'Windows Desktop',
            osName:     'Windows',
            osVersion:  '10 / 11',
            appVersion: getAppVersion(),
            cores:      navigator.hardwareConcurrency || null,
            memory:     navigator.deviceMemory || null,
            _fallback:  true,
            _fallbackReason: 'rust-invoke-failed'
        };
    }
}

function normalizeWebInfo() {
    const browser = detectBrowserName();
    return {
        platform:   'web',
        browser,
        model:      browser,
        osName:     detectWebOsName(),
        osVersion:  null,
        appVersion: getAppVersion(),
        cores:      navigator.hardwareConcurrency || null,
        memory:     navigator.deviceMemory || null,
    };
}

function detectBrowserName() {
    try {
        const ua = navigator.userAgent || '';
        if (/EdgiOS\//.test(ua))           return 'Edge';
        if (/Edg\//.test(ua))              return 'Edge';
        if (/OPiOS\//.test(ua))            return 'Opera';
        if (/OPR\/|Opera\//.test(ua))      return 'Opera';
        if (/SamsungBrowser/.test(ua))     return 'Samsung Internet';
        if (/CriOS\//.test(ua))            return 'Chrome';
        if (/FxiOS\//.test(ua))            return 'Firefox';
        if (/Firefox\//.test(ua))          return 'Firefox';
        if (/Chrome\//.test(ua))           return 'Chrome';
        if (/Safari\//.test(ua))           return 'Safari';
        if (/MSIE|Trident\//.test(ua))     return 'Internet Explorer';
    } catch { /* ignore */ }
    return 'Unknown';
}

function detectWebOsName() {
    const ua = navigator.userAgent || '';
    if (/Windows/.test(ua))          return 'Windows';
    if (/Android/.test(ua))          return 'Android';
    if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
    if (/Mac OS X/.test(ua))         return 'macOS';
    if (/Linux/.test(ua))            return 'Linux';
    return null;
}

// -------------------------------------------------------------- lifecycle --

export async function initializeDevice(opts = {}) {
    if (opts.appVersion) _appVersion = opts.appVersion;
    await Promise.all([getDeviceId(), getDeviceInfo()]);
    return { deviceId: _deviceId, deviceInfo: _deviceInfo };
}

export async function refreshDeviceInfo() {
    _deviceInfo = null;
    _infoSource = null;
    utils.removeLocalStorage(INFO_KEY);
    utils.removeLocalStorage(INFO_SOURCE_KEY);
    return getDeviceInfo();
}

export function clearDeviceData({ clearWebIdentity = false } = {}) {
    _deviceId    = null;
    _deviceInfo  = null;
    _pendingId   = null;
    _pendingInfo = null;
    _idSource    = null;
    _infoSource  = null;

    utils.removeLocalStorage(ID_KEY);
    utils.removeLocalStorage(ID_SOURCE_KEY);
    utils.removeLocalStorage(INFO_KEY);
    utils.removeLocalStorage(INFO_SOURCE_KEY);

    if (clearWebIdentity) {
        utils.removeLocalStorage(RAW_KEY);
    }
}