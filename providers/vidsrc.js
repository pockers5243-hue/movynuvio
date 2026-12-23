/*
 * VidSrc (vidsrc.mov) provider for Nuvio - direct, no relay. v2.2
 * ----------------------------------------------------------------
 * vidsrc.mov plays through a multi-server player whose servers are
 * third-party embeds. Its "Vidnest" server (vidnest.fun - the one this
 * provider uses) resolves everything through one JSON API:
 *
 *   GET https://promox.vidnest.fun/<provider>/movie/<tmdbId>?_n=<nonce>
 *   GET https://promox.vidnest.fun/<provider>/tv/<tmdbId>/<s>/<e>?_n=<nonce>
 *
 * The response is {v:2, d:<b64url>, n:<nonce>} where `d` decrypts with
 * AES-256-GCM using key = SHA-256("<n>|<site secret>") and IV = the first
 * 12 bytes of `d` (see decryptV2 below; the scheme is ported from vidnest's
 * own player bundle, crypto implemented in JS so it runs in QuickJS).
 *
 * The plaintext lists stream URLs + the headers each CDN requires (Referer),
 * plus subtitle tracks. Some answers hand out .../hls/<b64>/master.m3u8 proxy
 * URLs whose b64 encodes {u:<real url>, h:<headers>} or a {v:[{u,q}...], h}
 * quality list; those proxy surfaces are complete, player-ready HLS masters,
 * so the provider serves them verbatim and only peeks inside for the
 * "up to <quality>" label.
 *
 * Nuvio's ExoPlayer sends a stream's headers with every playlist AND
 * segment request, so those URLs play directly - no proxy, no relay,
 * nothing to run. Every hop in this chain was verified against Nuvio's
 * own HTTP stack (OkHttp + Conscrypt/BoringSSL): the API, the wrapped
 * playlists, the segments and the subtitle files.
 *
 * Servers: the same list vidsrc.mov's own player offers for Vidnest,
 * queried in parallel - whatever answers shows up in the picker. All
 * crypto is implemented in plain ES5-ish JS so it runs in QuickJS.
 *
 * Speed: some servers of the pool hang for tens of seconds before failing
 * (their upstreams are dead), and waiting for every answer would stall
 * the picker on its slowest member - measured: 31 seconds for a movie
 * whose first streams were ready after 0.8s. All queries therefore fire
 * at once and the picker opens a short grace period after the newest
 * stream lands (~2s, configurable) - once the good servers have spoken
 * the list is shown, and stragglers are skipped instead of blocking it.
 *
 * License: GPL-3.0 (same as All-in-One-Nuvio)
 */

const PROMOX = "https://promox.vidnest.fun";
const SECRET = "K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2";
const REFERER = "https://vidnest.fun/";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TMDB = "https://api.themoviedb.org/3";
/* The TMDB key vidsrc.mov's own player page ships with (used for the
 * nice stream labels only; streams do not depend on it). */
const TMDB_KEY = "b5965bf4bae44d8a4ede83c5725ae74f";

/* Server table = vidnest's own server sheet (names kept identical so
 * users can map results to the vidsrc.mov player's server picker).
 * path: promox prefix; query: extra query params their player sends. */
const SERVERS = [
    { key: "beta",    label: "Beta",    path: "/flixhq",             query: "" },
    { key: "delta",   label: "Delta",   path: "/allmovies",          query: "" },
    { key: "gama",    label: "Gama",    path: "/vidzee",             query: "" },
    { key: "catflix", label: "Catflix", path: "/yflix",              query: "" },
    { key: "alfa",    label: "Primesrc",path: "/primesrc",           query: "embed=voe" },
    { key: "hexa",    label: "Vidlink", path: "/vidlink",            query: "" },
    { key: "prime",   label: "Prime",   path: "/primesrc",           query: "embed=luluvdoo" },
    { key: "ophim",   label: "Ophim",   path: "/primesrc",           query: "embed=vidara" },
    { key: "filxer",  label: "Filxer",  path: "/rogflix",            query: "" },
    { key: "lamda",   label: "Lamda",   path: "/ophim",              query: "" },
    { key: "sigma",   label: "Sigma",   path: "/hollymoviehd",       query: "" },
    { key: "zeta",    label: "Zeta",    path: "/nextgencloudfabric", query: "" }
];
const DEFAULT_SERVERS = "beta,delta,gama,catflix,alfa";
const EXTRA_SERVERS = "hexa,prime,ophim,filxer,lamda,sigma,zeta";

/* Search cadence (ms). Healthy servers answer in well under two seconds;
 * dying upstreams can hang for the platform's full 30s request timeout, so
 * waiting for every answer would stall the picker on its slowest member.
 * The wait is therefore bounded: the picker opens graceMs after the newest
 * stream arrives and never waits longer than the hard deadline (see
 * collectResults below). */
const GRACE_MS = 2000;            /* listen this long after the newest stream */
const MAX_WAIT_MS = 10000;        /* hard deadline when nothing arrives       */
const DETAILS_TIMEOUT_MS = 400;   /* extra wait for the parallel label fetch  */

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

function getSetting(key, fallback) {
    try {
        const s = globalThis.SCRAPER_SETTINGS || {};
        const v = s[key];
        return v === undefined || v === null ? fallback : v;
    } catch (e) {
        return fallback;
    }
}

function onSettings() {
    return [
        { type: "header", label: "VidSrc (vidsrc.mov) settings" },
        {
            type: "info",
            label: "Direct mode: no relay and nothing else to run - streams are fetched from vidsrc.mov's own multi-server player and play with the headers each CDN needs. Dead or hanging servers are skipped automatically and never hold up the source picker."
        },
        {
            type: "text",
            key: "servers",
            label: "Servers (comma-separated)",
            placeholder: DEFAULT_SERVERS,
            description: "Server keys to query, e.g. " + DEFAULT_SERVERS +
                ". Available: " + SERVERS.map(function (s) { return s.key + " (" + s.label + ")"; }).join(", ")
        },
        {
            type: "toggle",
            key: "extraServers",
            label: "Also try the extra servers",
            description: "Additionally query " + EXTRA_SERVERS + " (more sources, occasionally offline).",
            defaultValue: true
        },
        {
            type: "text",
            key: "grace",
            label: "Grace period (seconds)",
            placeholder: "2",
            description: "After the newest stream arrives, the picker keeps listening this long for more before opening. Default 2; set 1 for the fastest possible picker, 4-5 to catch slower servers."
        },
        {
            type: "text",
            key: "maxWait",
            label: "Search deadline (seconds)",
            placeholder: "10",
            description: "Hard cap: whatever is found by this point is shown and slow servers still pending are skipped. Default 10; raise it to hunt for more sources on patient networks."
        }
    ];
}

/* ------------------------------------------------------------------ */
/* Byte / base64 helpers (QuickJS-safe: no atob/btoa/TextEncoder)      */
/* ------------------------------------------------------------------ */

const B64CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function b64ToBytes(s) {
    s = String(s).replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "").replace(/=+$/, "");
    const n = s.length;
    const out = new Uint8Array(Math.floor(n * 3 / 4));
    let p = 0;
    for (let i = 0; i < n; i += 4) {
        const c1 = B64CHARS.indexOf(s.charAt(i));
        const c2 = B64CHARS.indexOf(s.charAt(i + 1) || "A");
        const c3 = B64CHARS.indexOf(s.charAt(i + 2) || "A");
        const c4 = B64CHARS.indexOf(s.charAt(i + 3) || "A");
        if (c1 < 0 || c2 < 0 || c3 < 0 || c4 < 0) throw new Error("invalid base64");
        out[p++] = (c1 << 2) | (c2 >> 4);
        if (i + 2 < n) out[p++] = ((c2 & 15) << 4) | (c3 >> 2);
        if (i + 3 < n) out[p++] = ((c3 & 3) << 6) | c4;
    }
    return out.subarray(0, p);
}

function bytesToB64Url(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const b1 = bytes[i], b2 = bytes[i + 1], b3 = bytes[i + 2];
        out += B64CHARS[b1 >> 2];
        out += B64CHARS[((b1 & 3) << 4) | ((b2 === undefined ? 0 : b2) >> 4)];
        out += b2 === undefined ? "=" : B64CHARS[((b2 & 15) << 2) | ((b3 === undefined ? 0 : b3) >> 6)];
        out += b3 === undefined ? "=" : B64CHARS[b3 & 63];
    }
    return out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function utf8Encode(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0xd800 || c >= 0xe000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else {
            i++;
            const c2 = str.charCodeAt(i);
            const cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        }
    }
    return new Uint8Array(out);
}

function utf8Decode(bytes) {
    let s = "";
    let i = 0;
    while (i < bytes.length) {
        const b = bytes[i++];
        if (b < 0x80) s += String.fromCharCode(b);
        else if (b > 0xbf && b < 0xe0) s += String.fromCharCode(((b & 31) << 6) | (bytes[i++] & 63));
        else if (b > 0xdf && b < 0xf0) s += String.fromCharCode(((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
        else {
            /* 4-byte sequence: re-emit as a UTF-16 surrogate pair */
            const cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
            const off = cp - 0x10000;
            s += String.fromCharCode(0xd800 + (off >> 10), 0xdc00 + (off & 0x3ff));
        }
    }
    return s;
}

/* ------------------------------------------------------------------ */
/* SHA-256 (pure JS)                                                   */
/* ------------------------------------------------------------------ */

const SHA_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];

function sha256(msgBytes) {
    /* Pad: 0x80 then zeros until length ≡ 56 mod 64, then 8-byte big-endian bit length */
    const bitLen = msgBytes.length * 8;
    const withPad = new Uint8Array((((msgBytes.length + 9) >> 6) + 1) << 6);
    withPad.set(msgBytes);
    withPad[msgBytes.length] = 0x80;
    const dv = withPad.length - 4;   /* low 32 bits of the 64-bit big-endian length live in the LAST 4 bytes; the high 4 stay zero */
    withPad[dv] = (bitLen >>> 24) & 0xff;
    withPad[dv + 1] = (bitLen >>> 16) & 0xff;
    withPad[dv + 2] = (bitLen >>> 8) & 0xff;
    withPad[dv + 3] = bitLen & 0xff;

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Array(64);
    for (let off = 0; off < withPad.length; off += 64) {
        for (let i = 0; i < 16; i++) {
            const j = off + i * 4;
            w[i] = ((withPad[j] << 24) | (withPad[j + 1] << 16) | (withPad[j + 2] << 8) | withPad[j + 3]) >>> 0;
        }
        for (let i = 16; i < 64; i++) {
            const s0 = (((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)) >>> 0;
            const s1 = (((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)) >>> 0;
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e;
            e = (d + t1) >>> 0;
            d = c; c = b; b = a;
            a = (t1 + t2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    const out = new Uint8Array(32);
    const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 8; i++) {
        out[i * 4] = (hs[i] >>> 24) & 0xff;
        out[i * 4 + 1] = (hs[i] >>> 16) & 0xff;
        out[i * 4 + 2] = (hs[i] >>> 8) & 0xff;
        out[i * 4 + 3] = hs[i] & 0xff;
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* AES-256 CTR (= GCM without the auth tag) - pure JS                  */
/* ------------------------------------------------------------------ */

const AES_SBOX = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16];

const RCON = [0, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];

function aesExpandKey256(keyBytes) {
    /* 60 words for AES-256 (Nr=14) */
    const w = new Array(60);
    for (let i = 0; i < 8; i++) {
        w[i] = ((keyBytes[i * 4] << 24) | (keyBytes[i * 4 + 1] << 16) | (keyBytes[i * 4 + 2] << 8) | keyBytes[i * 4 + 3]) >>> 0;
    }
    for (let i = 8; i < 60; i++) {
        let t = w[i - 1];
        if (i % 8 === 0) {
            t = (((t << 8) | (t >>> 24)) >>> 0);                  /* RotWord */
            t = ((AES_SBOX[(t >>> 24) & 0xff] << 24) | (AES_SBOX[(t >>> 16) & 0xff] << 16) |
                  (AES_SBOX[(t >>> 8) & 0xff] << 8) | AES_SBOX[t & 0xff]) >>> 0;   /* SubWord */
            t = (t ^ (RCON[i / 8] << 24)) >>> 0;
        } else if (i % 8 === 4) {
            t = ((AES_SBOX[(t >>> 24) & 0xff] << 24) | (AES_SBOX[(t >>> 16) & 0xff] << 16) |
                  (AES_SBOX[(t >>> 8) & 0xff] << 8) | AES_SBOX[t & 0xff]) >>> 0;
        }
        w[i] = (w[i - 8] ^ t) >>> 0;
    }
    return w;
}

function xtime(x) {
    x = x << 1;
    if (x & 0x100) x ^= 0x11b;   /* reduce modulo x^8+x^4+x^3+x+1 while the carry bit is still present */
    return x & 0xff;
}

function aesEncryptBlock(w, input, output) {
    /* Flat column-major state: st[4*c + r] (== input byte order of AES). */
    const st = new Uint8Array(16);
    st.set(input.subarray(0, 16));
    const tmp = new Uint8Array(16);

    /* AddRoundKey(0) */
    for (let c = 0; c < 4; c++) {
        const k = w[c];
        st[4 * c] ^= (k >>> 24) & 0xff;
        st[4 * c + 1] ^= (k >>> 16) & 0xff;
        st[4 * c + 2] ^= (k >>> 8) & 0xff;
        st[4 * c + 3] ^= k & 0xff;
    }

    for (let round = 1; round <= 14; round++) {
        const last = round === 14;
        /* SubBytes */
        for (let i = 0; i < 16; i++) st[i] = AES_SBOX[st[i]];
        /* ShiftRows: row r shifts left by r -> tmp[4*c + r] = st[4*((c + r) % 4) + r] */
        for (let r = 0; r < 4; r++) {
            for (let c = 0; c < 4; c++) {
                tmp[4 * c + r] = st[4 * ((c + r) % 4) + r];
            }
        }
        st.set(tmp);
        /* MixColumns (skipped in the final round) */
        if (!last) {
            for (let c = 0; c < 4; c++) {
                const a0 = st[4 * c], a1 = st[4 * c + 1], a2 = st[4 * c + 2], a3 = st[4 * c + 3];
                st[4 * c]     = (xtime(a0) ^ xtime(a1) ^ a1 ^ a2 ^ a3) & 0xff;          /* 2a0 3a1 a2 a3 */
                st[4 * c + 1] = (a0 ^ xtime(a1) ^ xtime(a2) ^ a2 ^ a3) & 0xff;          /* a0 2a1 3a2 a3 */
                st[4 * c + 2] = (a0 ^ a1 ^ xtime(a2) ^ xtime(a3) ^ a3) & 0xff;          /* a0 a1 2a2 3a3 */
                st[4 * c + 3] = (xtime(a0) ^ a0 ^ a1 ^ a2 ^ xtime(a3)) & 0xff;          /* 3a0 a1 a2 2a3 */
            }
        }
        /* AddRoundKey(round) */
        const base = round * 4;
        for (let c = 0; c < 4; c++) {
            const k = w[base + c];
            st[4 * c] ^= (k >>> 24) & 0xff;
            st[4 * c + 1] ^= (k >>> 16) & 0xff;
            st[4 * c + 2] ^= (k >>> 8) & 0xff;
            st[4 * c + 3] ^= k & 0xff;
        }
    }
    output.set(st);
}

/* AES-GCM data decryption = CTR mode with the counter starting at IV||2
 * (IV||1 is used only for the tag, which we do not need to verify). */
function decryptV2(encB64, nonce) {
    const raw = b64ToBytes(encB64);
    if (raw.length < 13 + 16) throw new Error("cipher payload too short");
    const keyBytes = sha256(utf8Encode(nonce + "|" + SECRET));
    const w = aesExpandKey256(keyBytes);

    const counter = new Uint8Array(16);
    for (let i = 0; i < 12; i++) counter[i] = raw[i];
    counter[15] = 2;                                   /* data blocks start at IV||2 */

    /* ciphertext = raw[12 .. len-16]; the final 16 bytes are the GCM auth tag,
     * which we neither need nor decrypt (plaintext = CTR over the ciphertext). */
    const ctLen = raw.length - 12 - 16;
    const pt = new Uint8Array(ctLen);
    const ks = new Uint8Array(16);
    for (let off = 0; off < ctLen; off += 16) {
        aesEncryptBlock(w, counter, ks);
        const n = Math.min(16, ctLen - off);
        for (let i = 0; i < n; i++) pt[off + i] = raw[12 + off + i] ^ ks[i];
        /* increment the 32-bit big-endian counter (bytes 12..15) */
        for (let i = 15; i >= 12; i--) {
            if (++counter[i] !== 0) break;             /* mind overflow wraps */
        }
    }
    return utf8Decode(pt);
}

/* ------------------------------------------------------------------ */
/* vidnest API plumbing                                                */
/* ------------------------------------------------------------------ */

function makeNonce() {
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        b[i] = Math.floor(Math.random() * 256) & 0xff;
    }
    return bytesToB64Url(b);
}

async function fetchText(url, headers) {
    const resp = await fetch(url, { headers: headers || {} });
    const text = await resp.text();
    return { status: resp.status, text: text };
}

/* Some answers carry .../hls/<b64>/master.m3u8 URLs whose b64 decodes to
 * either {u, h} or a quality list {v:[{u,q}...], h}. Those proxy URLs are
 * complete player-facing HLS surfaces (they even synthesize multi-variant
 * masters), so we serve them VERBATIM - we only peek inside to read the
 * best quality for the label. */
function qualityHintFromProxy(url) {
    const m = /^https?:\/\/[^/]+\/hls\/([A-Za-z0-9_-]{16,})(?:\/master\.m3u8)?/.exec(String(url || ""));
    if (!m) return "";
    try {
        const txt = utf8Decode(b64ToBytes(m[1]));
        const i = txt.indexOf("{");
        const j = txt.lastIndexOf("}");
        if (i < 0 || j <= i) return "";
        const inner = JSON.parse(txt.slice(i, j + 1));
        if (Array.isArray(inner.v) && inner.v.length) {
            let best = 0;
            inner.v.forEach(function (x) {
                const p = parseInt(String(x.q || ""), 10);
                if (p > best) best = p;
            });
            return best ? best + "p" : "";
        }
    } catch (e) { /* hint only */ }
    return "";
}

function cleanHeaders(h) {
    const out = {};
    if (!h || typeof h !== "object") return out;
    for (const k of Object.keys(h)) {
        const v = String(h[k]).trim();
        if (v) out[String(k).trim()] = v;
    }
    return out;
}

/* Normalise one decrypted server answer into {streams:[{url,headers,quality,language}], subs:[...]} */
function normaliseAnswer(dec) {
    const streams = [];
    const subs = [];
    if (!dec || typeof dec !== "object") return { streams: streams, subs: subs };

    const push = function (url, headers, quality, language) {
        if (!url || typeof url !== "string") return;
        const explicit = String(quality || "").trim();
        /* "auto"/empty means the payload did not say - prefer the proxy hint */
        const hint = /\/hls\//.test(url) ? qualityHintFromProxy(url) : "";
        const effQ = (explicit && explicit.toLowerCase() !== "auto") ? explicit : (hint || explicit || "");
        streams.push({
            url: url,
            headers: cleanHeaders(headers),
            quality: effQ,
            language: String(language || "").trim(),
            master: /master\.m3u8(\?|$)/.test(url)   /* multi-variant master (ABR) */
        });
    };

    /* hexa / vidlink style: {data:{stream:{playlist,...}}, headers} */
    if (dec.data && dec.data.stream && dec.data.stream.playlist) {
        push(dec.data.stream.playlist, dec.headers || dec.data.stream.headers, dec.data.stream.quality, "");
    }
    /* beta / catflix / filxer style: single url (+headers / +quality) */
    if (dec.url) push(dec.url, dec.headers, dec.quality, dec.language);
    /* arrays: streams (allmovies/vidzee/lamda/zeta/sigma) or sources (primesrc) */
    const arr = Array.isArray(dec.streams) ? dec.streams : (Array.isArray(dec.sources) ? dec.sources : null);
    if (arr) {
        arr.forEach(function (s) {
            if (s && typeof s === "object") {
                const u = s.url || s.link || "";
                push(u, s.headers, s.quality, s.language || s.lang);
            }
        });
    }
    /* subtitles */
    const subArr = Array.isArray(dec.subtitles) ? dec.subtitles
        : (dec.data && Array.isArray(dec.data.subtitles) ? dec.data.subtitles : []);
    subArr.forEach(function (x) {
        if (!x || !x.url) return;
        subs.push({
            url: x.url,
            headers: cleanHeaders(x.headers),
            language: x.language || x.lang || "en",
            name: x.name || x.label || x.language || x.lang || "Subtitle"
        });
    });
    return { streams: streams, subs: subs };
}

/* ------------------------------------------------------------------ */
/* Details for labels (TMDB via the key vidsrc.mov's own player uses)  */
/* ------------------------------------------------------------------ */

async function fetchDetails(id, type) {
    try {
        const r = await fetchText(TMDB + "/" + type + "/" + id + "?api_key=" + TMDB_KEY, { "User-Agent": UA });
        if (r.status !== 200) return null;
        const d = JSON.parse(r.text);
        if (!d || (!d.title && !d.name)) return null;
        return {
            title: d.title || d.name || "",
            year: String(d.release_date || d.first_air_date || "").slice(0, 4)
        };
    } catch (e) {
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                    */
/* ------------------------------------------------------------------ */

function serverList() {
    const raw = String(getSetting("servers", "") || "").trim();
    const wanted = (raw || DEFAULT_SERVERS).split(",")
        .map(function (s) { return s.trim().toLowerCase(); })
        .filter(function (s) { return !!s; });
    if (String(getSetting("extraServers", true)) !== "false") {
        EXTRA_SERVERS.split(",").forEach(function (k) {
            if (wanted.indexOf(k.trim()) < 0) wanted.push(k.trim());
        });
    }
    return SERVERS.filter(function (s) { return wanted.indexOf(s.key) >= 0; });
}

function apiPathFor(server, type, id, season, episode) {
    let p = server.path + "/" + (type === "tv" ? "tv" : "movie") + "/" + id;
    if (type === "tv") p += "/" + (season || 1) + "/" + (episode || 1);
    if (server.query) p += "?" + server.query + "&_n=" + makeNonce();
    else p += "?_n=" + makeNonce();
    return p;
}

function qualityLabel(q, url) {
    const s = String(q || "").toLowerCase();
    let m = String(url).match(/index-s(\d+)p/i) || String(url).match(/(\d{3,4})p/i);
    const p = m ? m[1] + "p" : "";
    if (s.indexOf("2160") !== -1 || s.indexOf("4k") !== -1) return "2160p";
    if (s.indexOf("1080") !== -1) return "1080p";
    if (s.indexOf("720") !== -1) return "720p";
    if (s.indexOf("480") !== -1 || s.indexOf("360") !== -1) return "480p";
    return p || "auto";
}

function rank(q) {
    if (q === "2160p") return 0;
    if (q === "1080p") return 1;
    if (q === "720p") return 2;
    if (q === "480p") return 3;
    return 4;
}

/* ------------------------------------------------------------------ */
/* Fast search: bounded wait                                           */
/* ------------------------------------------------------------------ */

function numSetting(key, fallback, min, max) {
    const v = Number(getSetting(key, fallback));
    if (!isFinite(v) || v <= 0) return fallback;
    return Math.min(Math.max(v, min), max);
}

/* Race a promise against a timer. Never rejects: resolves `fallback` if
 * the timer wins (the losing side's eventual result is ignored). */
function withTimeout(promise, ms, fallback) {
    return new Promise(function (resolve) {
        let done = false;
        const settle = function (v) { if (!done) { done = true; resolve(v); } };
        setTimeout(function () { settle(fallback); }, ms);
        Promise.resolve(promise).then(settle, function () { settle(fallback); });
    });
}

/* Wait for the server queries (promises that always resolve) until
 *   (a) all of them settle,
 *   (b) graceMs pass with no new stream arriving after the newest one,
 *   (c) the hard deadline passes.
 * Answers arriving after the cutoff are dropped: the picker opens shortly
 * after the good servers have spoken instead of waiting on a server that
 * is hanging, so one dead upstream can never hold up the whole list. */
function collectResults(promises, maxMs, graceMs) {
    return new Promise(function (resolve) {
        const results = [];
        let remaining = promises.length;
        let streamsFound = 0;
        let settled = false;
        let graceTimer = null;

        function finish() {
            if (settled) return;
            settled = true;
            if (graceTimer) clearTimeout(graceTimer);
            resolve({ results: results, skipped: remaining });
        }

        promises.forEach(function (p) {
            Promise.resolve(p).then(function (res) {
                if (settled) return;
                results.push(res);
                remaining--;
                if (remaining === 0) return finish();
                if (res && res.streams && res.streams.length) {
                    streamsFound += res.streams.length;
                    /* re-arm the grace window: keep listening graceMs past
                     * the newest stream, then show what we have */
                    if (graceTimer) clearTimeout(graceTimer);
                    graceTimer = setTimeout(finish, graceMs);
                }
            });
        });
        if (remaining === 0) return finish();

        setTimeout(finish, maxMs);
    });
}

async function queryServer(server, id, type, season, episode) {
    const url = PROMOX + apiPathFor(server, type, id, season, episode);
    const r = await fetchText(url, {
        "User-Agent": UA,
        "Referer": REFERER,
        "Origin": "https://vidnest.fun",
        "Accept": "application/json, text/plain, */*"
    });
    if (r.status === 0) throw new Error("network");
    if (r.status !== 200) return { streams: [], subs: [], down: true };   /* 502 etc: server offline for this title */
    let dec;
    try {
        const j = JSON.parse(r.text);
        if (!j || !j.d || !j.n) return { streams: [], subs: [], down: true };
        dec = JSON.parse(decryptV2(j.d, j.n));
    } catch (e) {
        return { streams: [], subs: [], down: true };
    }
    const norm = normaliseAnswer(dec);
    return { streams: norm.streams, subs: norm.subs, down: false };
}

function diagnosticStream(name, message) {
    return {
        name: name,
        title: message,
        size: message,
        url: "data:text/plain;charset=utf-8," + encodeURIComponent(message),
        quality: "",
        language: "",
        provider: "vidsrc"
    };
}

async function getStreams(tmdbId, mediaType, season = null, episode = null) {
    try {
        const type = mediaType === "tv" ? "tv" : "movie";
        const id = String(tmdbId).replace(/\D/g, "");
        if (!id) return [];
        console.log("[VidSrc] getStreams " + id + " " + type + (type === "tv" ? " S" + (season || 1) + "E" + (episode || 1) : ""));

        /* Everything fires at the same instant. The TMDB label fetch is
         * only needed once the answers are being formatted, so it rides
         * along in parallel instead of adding a round trip to the front. */
        const detailsPromise = fetchDetails(id, type);

        const servers = serverList();
        const maxWaitMs = numSetting("maxWait", MAX_WAIT_MS / 1000, 4, 50) * 1000;
        const graceMs = numSetting("grace", GRACE_MS / 1000, 1, 10) * 1000;

        const pending = servers.map(function (server) {
            return queryServer(server, id, type, season, episode)
                .then(function (res) {
                    console.log("[VidSrc] " + server.key + " (" + server.label + "): " +
                        (res.down ? "offline/empty" : res.streams.length + " stream(s), " + res.subs.length + " sub(s)"));
                    res.server = server;
                    return res;
                })
                .catch(function (e) {
                    console.warn("[VidSrc] " + server.key + " error: " + (e && e.message ? e.message : e));
                    return { server: server, streams: [], subs: [], netFail: true };
                });
        });

        const collected = await collectResults(pending, maxWaitMs, graceMs);
        const results = collected.results;
        if (collected.skipped > 0) {
            console.log("[VidSrc] " + collected.skipped + " slow server(s) skipped after the deadline");
        }

        /* The label fetch started together with the servers; if it is not
         * done by now it only gets a last 400ms - the fallback label costs
         * nothing and the picker must not wait on TMDB. */
        const details = await withTimeout(detailsPromise, DETAILS_TIMEOUT_MS, null);
        const label = details && details.title
            ? details.title + (type === "tv" ? " S" + (season || 1) + "E" + (episode || 1) : "") + " (" + (details.year || "") + ")"
            : (type === "tv" ? "TV " + id + " S" + (season || 1) + "E" + (episode || 1) : "Movie " + id);
        console.log("[VidSrc] " + label);

        const netFails = results.filter(function (r) { return r.netFail; }).length;
        if (pending.length && (!results.length || netFails === results.length)) {
            /* nothing answered within the deadline, or every server that did
             * answer failed at the network level - explain instead of
             * looking like the title simply is not available */
            return [diagnosticStream("VidSrc (network unreachable)",
                "VidSrc: could not reach " + PROMOX + "\n" +
                "Check the device's internet connection and try again.")];
        }

        const seen = {};
        const out = [];
        results.forEach(function (res) {
            if (!res.streams.length) return;
            const server = res.server;
            const subs = res.subs.map(function (s) {
                return {
                    url: s.url,
                    language: s.language,
                    name: s.name,
                    headers: Object.keys(s.headers).length ? s.headers : undefined
                };
            });
            res.streams.forEach(function (s) {
                const url = String(s.url);
                if (!/^https?:\/\//i.test(url) || seen[url]) return;
                seen[url] = true;
                const rawQ = qualityLabel(s.quality || "", url);
                /* a multi-variant master ABR-switches internally - present the
                 * best quality it advertises as "Auto up to ..." */
                const q = s.master && /\d{3,4}p/.test(rawQ) ? "Auto up to " + rawQ : rawQ;
                const isDirect = /\.(mp4|mkv)(\?|$)/i.test(url);
                const headers = Object.keys(s.headers).length
                    ? s.headers
                    : { "User-Agent": UA, "Referer": REFERER };
                const lang = s.language && s.language.toLowerCase() !== "multi"
                    ? s.language : "";
                const icon = /2160/.test(q) ? "\u2728" : /1080/.test(q) ? "\uD83D\uDD25" : /720/.test(q) ? "\u26A1" : "\uD83C\uDFA5";
                const info = label + "\n" + icon + " " + q +
                    (lang ? " | " + lang : "") +
                    " | vidsrc.mov (Vidnest " + server.label + ")";
                const stream = {
                    name: "VidSrc " + server.label + " | " + q + (lang ? " | " + lang : ""),
                    title: info,
                    size: info,
                    url: url,
                    quality: "",
                    language: s.language || "",
                    provider: "vidsrc",
                    _rank: /auto/i.test(q) ? rank(rawQ) + 0.5 : rank(q)
                };
                if (isDirect) {
                    stream.behaviorHints = { proxyHeaders: { request: headers } };
                } else {
                    stream.headers = headers;
                }
                if (subs.length) stream.subtitles = subs.slice();
                out.push(stream);
            });
        });

        out.sort(function (a, b) {
            return (a._rank === undefined ? 9 : a._rank) - (b._rank === undefined ? 9 : b._rank);
        });
        out.forEach(function (s) { delete s._rank; });

        console.log("[VidSrc] returning " + out.length + " stream(s)");
        return out;
    } catch (e) {
        console.warn("[VidSrc] error: " + (e && e.message ? e.message : e));
        return [];
    }
}

module.exports = { name: "VidSrc", getStreams: getStreams, onSettings: onSettings };
