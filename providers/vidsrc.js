/*
 * VidSrc (vidsrc.mov) provider for Nuvio
 * ---------------------------------------
 * vidsrc.mov is an embed front over two kinds of sources:
 *
 *   1. Its "primary" CDN player (vidsrc.sh gate -> rotating player host ->
 *      data.vidsrc.sh api.php). That chain is protected by a Cloudflare
 *      Turnstile captcha gate + single-use tokens, so it CANNOT be queried
 *      headlessly. We only use its OPEN metadata endpoint
 *      (data.vidsrc.sh/api.php) for availability, quality and CAM hints.
 *
 *   2. Its "Premium" backup server, which is vidy.st - and vidy.st's
 *      backend (api.wecollege.net) is what this provider actually queries:
 *      /seed -> /<city>/sources (encrypted "mvm1" payload) -> decrypt ->
 *      playable HLS. That API rejects non-browser TLS fingerprints, so the
 *      companion relay (movy-relay.py) is required; requests carry
 *      ref=vidy so the relay uses the vidy.st Referer.
 *
 * Flow: TMDB details -> vidsrc.mov metadata (quality/CAM hint)
 *       -> relay /seed -> relay /<city>/sources -> decrypt -> streams
 *
 * Diagnostics: if the relay is not configured or unreachable, the provider
 * returns a single explanatory entry instead of silently returning nothing,
 * so "no streams" is never a mystery.
 *
 * License: GPL-3.0 (same as All-in-One-Nuvio)
 */

const MOVY_API = "https://api.wecollege.net";       // vidy.st's stream backend
const VIDSRC_META = "https://data.vidsrc.sh/api.php"; // vidsrc.mov open metadata
const TMDB_MIRROR = "https://db.wecollege.net/3";     // open TMDB mirror (no key)
const TMDB_OFFICIAL = "https://api.themoviedb.org/3";
const REF_KEY = "vidy";                               // relay Referer selector
const PLAYBACK_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Referer": "https://www.vidy.st/",
    "Origin": "https://www.vidy.st"
};
const DEFAULT_CITIES = "miami,boise,atlanta,phoenix,portland,seattle";
const KNOWN_CITIES = ["miami", "boise", "seattle", "atlanta", "phoenix", "portland",
    "austin", "munich", "berlin", "paris", "dallas", "chicago", "nashville",
    "vegas", "reno", "oakland", "delhi", "cancun"];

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
            label: "The stream API behind vidsrc.mov's Premium server blocks non-browser TLS fingerprints, so Nuvio cannot call it directly. Run the companion movy-relay.py on a machine on your network and enter its URL below. With 'Proxy HLS playlists' on, playback also works when this device is on a different network."
        },
        {
            type: "text",
            key: "relayUrl",
            label: "Relay URL",
            placeholder: "http://192.168.1.10:8787",
            description: "Where movy-relay.py is running, e.g. http://192.168.1.10:8787. Leave empty to try direct API calls (usually returns nothing on stock Nuvio)."
        },
        {
            type: "toggle",
            key: "proxyPlayback",
            label: "Proxy HLS playlists through the relay",
            description: "Recommended ON: playlists are signed for the relay's IP. Segments still stream directly to your device.",
            defaultValue: true
        },
        {
            type: "text",
            key: "cities",
            label: "Cities (servers)",
            placeholder: DEFAULT_CITIES,
            description: "Comma-separated servers to query. Available: " + KNOWN_CITIES.join(", ")
        },
        {
            type: "toggle",
            key: "includePlaylist",
            label: "Include master playlist (Auto quality)",
            defaultValue: true
        }
    ];
}

/* ------------------------------------------------------------------ */
/* Wings payload decryption (identical scheme as the Movy provider;    */
/* ported from the site family's own client code)                       */
/* ------------------------------------------------------------------ */

const KL = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174];
const MAGIC = [0x6d, 0x76, 0x6d, 0x31]; // "mvm1"
const GOLDEN = 0x9e3779b9;

function u32(x) { return x >>> 0; }

function fmix(x) {
    x = u32(x);
    x = u32(x ^ (x >>> 16));
    x = u32(Math.imul(x, 0x85ebca6b));
    x = u32(x ^ (x >>> 13));
    x = u32(Math.imul(x, 0xc2b2ae35));
    x = u32(x ^ (x >>> 16));
    return x;
}

function rotl(x, n) {
    x = u32(x);
    n = n & 31;
    if (n === 0) return x;
    return u32((x << n) | (x >>> (32 - n)));
}

function fnv1a(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h = u32(Math.imul(u32(h ^ s.charCodeAt(i)), 0x1000193));
    }
    return fmix(h);
}

function initState(seed, mediaId) {
    let t = fmix(fnv1a(seed) ^ fmix(u32(mediaId) ^ GOLDEN));
    const S = new Array(61);
    for (let i = 0; i < 8; i++) {
        const a = t % 61;
        t = rotl(u32(t + GOLDEN), 7 + (i & 7));
        S[a] = u32(t ^ fmix(t));
        t = fmix(u32(t + a));
    }
    return { S: S, acc: fmix(u32(t ^ 0xa5a5a5a5)) };
}

function nextWord(st, k) {
    const S = st.S;
    let acc = st.acc;
    const d = acc % 61;
    const present = d in S;
    const iMask = present ? -1 : 0;
    const r = present ? u32(S[d]) : 0;
    const c = u32(Math.imul(GOLDEN, k + 1));
    const x = u32(r ^ c);
    let b = u32(u32(acc ^ x) | u32(acc & x & iMask));
    b = u32(rotl(u32(b + acc), d & 31) ^ rotl(acc, u32(Math.imul(d, 7)) & 31));
    acc = fmix(u32(b + GOLDEN));
    S[d] = acc;
    st.acc = acc;
    return acc;
}

function keystream(seed, mediaId, length) {
    const st = initState(seed, mediaId);
    const out = new Uint8Array(length);
    let idx = 0, k = 0;
    while (idx < length) {
        const w = nextWord(st, k++);
        for (let s = 0; s < 4 && idx < length; s++) {
            out[idx++] = (w >>> (8 * s)) & 0xff;
        }
    }
    return out;
}

const B64CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeB64Url(str) {
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x80) bytes.push(c);
        else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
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

function b64ToBytes(s) {
    s = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    const n = s.length;
    const out = new Uint8Array(Math.floor(n * 3 / 4));
    let p = 0;
    for (let i = 0; i < n; i += 4) {
        const c1 = B64CHARS.indexOf(s.charAt(i));
        const c2 = B64CHARS.indexOf(s.charAt(i + 1) || "A");
        const c3 = B64CHARS.indexOf(s.charAt(i + 2) || "A");
        const c4 = B64CHARS.indexOf(s.charAt(i + 3) || "A");
        if (c1 < 0 || c2 < 0 || c3 < 0 || c4 < 0) throw new Error("invalid base64 payload");
        out[p++] = (c1 << 2) | (c2 >> 4);
        if (i + 2 < n) out[p++] = ((c2 & 15) << 4) | (c3 >> 2);
        if (i + 3 < n) out[p++] = ((c3 & 3) << 6) | c4;
    }
    return out.subarray(0, p);
}

function utf8Decode(bytes) {
    let s = "";
    let i = 0;
    while (i < bytes.length) {
        const b = bytes[i++];
        if (b < 0x80) s += String.fromCharCode(b);
        else if (b > 0xbf && b < 0xe0) s += String.fromCharCode(((b & 31) << 6) | (bytes[i++] & 63));
        else if (b > 0xdf && b < 0xf0) s += String.fromCharCode(((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
        else s += String.fromCharCode(((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
    }
    return s;
}

function decryptPayload(payload, seed, mediaId) {
    const data = b64ToBytes(String(payload).trim());
    const ks = keystream(seed, Number(mediaId), data.length);
    for (let i = 0; i < data.length; i++) data[i] ^= ks[i];
    for (let i = 0; i < MAGIC.length; i++) {
        if (data[i] !== MAGIC[i]) throw new Error("decrypt failed: bad seed or tampered payload");
    }
    return utf8Decode(data.subarray(MAGIC.length));
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

async function fetchText(url, headers) {
    const resp = await fetch(url, { headers: headers || {} });
    const text = await resp.text();
    return { status: resp.status, text: text };
}

/* ------------------------------------------------------------------ */
/* Details (title / year / imdbId / totalSeasons)                       */
/* ------------------------------------------------------------------ */

async function fetchDetails(id, type) {
    const key = (typeof TMDB_API_KEY !== "undefined" && TMDB_API_KEY) || "";
    for (const base of [TMDB_MIRROR]) {
        try {
            const r = await fetchText(base + "/" + type + "/" + id + "?append_to_response=external_ids");
            if (r.status !== 200) continue;
            const d = JSON.parse(r.text);
            if (!d || (!d.title && !d.name)) continue;
            return {
                title: d.title || d.name || d.original_title || d.original_name || "",
                year: String(d.release_date || d.first_air_date || "").slice(0, 4),
                imdbId: (d.external_ids && d.external_ids.imdb_id) || "",
                totalSeasons: d.number_of_seasons || 0
            };
        } catch (e) { /* try next */ }
    }
    if (key) {
        try {
            const r = await fetchText(TMDB_OFFICIAL + "/" + type + "/" + id + "?api_key=" + encodeURIComponent(key) + "&append_to_response=external_ids");
            if (r.status === 200) {
                const d = JSON.parse(r.text);
                return {
                    title: d.title || d.name || "",
                    year: String(d.release_date || d.first_air_date || "").slice(0, 4),
                    imdbId: (d.external_ids && d.external_ids.imdb_id) || "",
                    totalSeasons: d.number_of_seasons || 0
                };
            }
        } catch (e) { /* ignore */ }
    }
    return null;
}

/* ------------------------------------------------------------------ */
/* vidsrc.mov open metadata: availability + quality/CAM hint            */
/* ------------------------------------------------------------------ */

function parseQualityFromFile(name) {
    const s = String(name || "").toLowerCase();
    if (!s) return "";
    if (s.indexOf("2160") !== -1 || s.indexOf("4k") !== -1) return "2160p";
    if (s.indexOf("1080") !== -1) return "1080p";
    if (s.indexOf("720") !== -1) return "720p";
    if (s.indexOf("480") !== -1 || s.indexOf("360") !== -1) return "480p";
    return "";
}

async function fetchVidsrcMeta(details, type, season, episode) {
    // Needs an IMDb id for movie lookups; tv accepts imdb too.
    if (!details.imdbId) return null;
    let url = VIDSRC_META + "?type=" + (type === "tv" ? "tv" : "movie") +
        "&imdb=" + encodeURIComponent(details.imdbId);
    if (type === "tv") url += "&season=" + (season || 1) + "&episode=" + (episode || 1);
    try {
        const r = await fetchText(url, { "Referer": "https://vidsrc.mov/" });
        if (r.status !== 200) return null;
        const j = JSON.parse(r.text);
        if (!j || String(j.status_code) !== "200" || !j.data) return null;
        const fn = j.data.file_name || "";
        return {
            fileName: fn,
            quality: parseQualityFromFile(fn),
            isCam: /\b(cam|camrip|ts\s|telesync|hdcam)\b/i.test(fn),
            title: j.data.title || ""
        };
    } catch (e) {
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* Relay / stream API                                                  */
/* ------------------------------------------------------------------ */

function apiBase() {
    const relay = String(getSetting("relayUrl", "")).trim().replace(/\/+$/, "");
    return relay || MOVY_API;
}

function relayConfigured() {
    return String(getSetting("relayUrl", "")).trim() !== "";
}

function proxyPlayback() {
    return relayConfigured() && String(getSetting("proxyPlayback", true)) !== "false";
}

function playbackUrl(url, ctxB64) {
    if (proxyPlayback() && /\.m3u8(\?|$)/i.test(url)) {
        let u = apiBase() + "/hls?u=" + encodeURIComponent(url);
        if (ctxB64) u += "&ctx=" + ctxB64;
        return u;
    }
    return url;
}

function cityList() {
    const raw = String(getSetting("cities", "") || "").trim();
    const list = (raw || DEFAULT_CITIES)
        .split(",")
        .map(function (c) { return c.trim().toLowerCase(); })
        .filter(function (c) { return KNOWN_CITIES.indexOf(c) !== -1; });
    return list.length ? list : DEFAULT_CITIES.split(",");
}

async function getSeed(base, id) {
    const r = await fetchText(base + "/seed?mediaId=" + encodeURIComponent(id) + "&ref=" + REF_KEY,
        { "Referer": "https://www.vidy.st/" });
    if (r.status !== 200) {
        throw new Error("seed request failed (HTTP " + r.status +
            (base !== MOVY_API ? ", is the relay up?" : ", API blocked - configure the relay in settings") + ")");
    }
    const j = JSON.parse(r.text);
    if (!j || !j.seed) throw new Error("no seed in response");
    return j.seed;
}

async function checkRelayHealth(base) {
    try {
        const r = await fetchText(base + "/health");
        return r.status === 200;
    } catch (e) {
        return false;
    }
}

async function fetchCity(base, city, details, id, type, season, episode, seed) {
    const params = {
        title: encodeURIComponent(details.title), // intentionally double-encoded (matches the site)
        mediaType: type,
        year: details.year || "",
        episodeId: episode || 1,
        seasonId: season || 1,
        tmdbId: id,
        imdbId: details.imdbId || "",
        seed: seed,
        ref: REF_KEY
    };
    if (type === "tv" && details.totalSeasons) params.totalSeasons = details.totalSeasons;
    const qs = Object.keys(params)
        .map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); })
        .join("&");
    const url = base + "/" + city + "/sources?" + qs;

    const attempt = async function (useSeed) {
        const u = url.replace(/seed=[^&]*/, "seed=" + encodeURIComponent(useSeed));
        return fetchText(u, { "Referer": "https://www.vidy.st/" });
    };
    let r = await attempt(seed);
    if (r.status === 401) {
        const fresh = await getSeed(base, id);
        r = await attempt(fresh);
        seed = fresh;
    }
    if (r.status === 403 || (r.text || "").indexOf('{"error":"forbidden"}') === 0) {
        throw new Error(city + ": API blocked (403 forbidden) - " +
            (base !== MOVY_API ? "relay returned 403" : "direct call blocked, configure the relay in settings"));
    }
    if (r.status !== 200) throw new Error(city + ": HTTP " + r.status);
    const text = r.text.trim();
    if (!text || text.charAt(0) === "{") throw new Error(city + ": unexpected response " + text.slice(0, 60));

    let obj = JSON.parse(decryptPayload(text, seed, Number(id)));
    if (typeof obj === "string") obj = JSON.parse(obj);
    return obj;
}

/* ------------------------------------------------------------------ */
/* Stream mapping                                                      */
/* ------------------------------------------------------------------ */

function qualityLabel(q, url) {
    const s = String(q || "").toLowerCase();
    let m = String(url).match(/index-s(\d+)p/i);
    if (!m) m = String(url).match(/(\d{3,4})p/i);
    const p = m ? m[1] + "p" : "";
    if (s.indexOf("2160") !== -1 || s.indexOf("4k") !== -1) return "2160p";
    if (s.indexOf("1080") !== -1) return "1080p";
    if (s.indexOf("720") !== -1) return "720p";
    if (s.indexOf("480") !== -1 || s.indexOf("360") !== -1) return "480p";
    return p || "HD";
}

function rank(q) {
    if (q === "2160p") return 0;
    if (q === "1080p") return 1;
    if (q === "720p") return 2;
    return 3;
}

function toNuvioStream(src, city, details, type, season, episode, isMaster, ctxB64, meta) {
    const originalUrl = src.url;
    if (!originalUrl) return null;
    const url = playbackUrl(originalUrl, ctxB64);
    // The master playlist is always "Auto"; meta.quality (from the site's own
    // file_name) is only a hint shown in the text, never the stream's label -
    // the playlist may contain lower variants than the site's primary file.
    const q = isMaster ? "Auto" : qualityLabel(src.quality, originalUrl);
    const siteHint = meta ? (meta.quality ? "\nSite lists " + meta.quality + (meta.isCam ? " CAM" : "") : (meta.isCam ? "\nSite lists a CAM copy" : "")) : "";
    const isDirect = /\.(mp4|mkv)(\?|$)/i.test(originalUrl);
    const label = details.title + (type === "tv" ? " S" + (season || 1) + "E" + (episode || 1) : "") +
        " (" + (details.year || "") + ")\n" +
        (q === "2160p" ? "\u2728 " : q === "1080p" ? "\uD83D\uDD25 " : "\u26A1 ") + q +
        " | VidSrc " + city.charAt(0).toUpperCase() + city.slice(1) +
        (meta && meta.isCam && !isMaster ? " (CAM)" : "") + siteHint;
    const stream = {
        name: "VidSrc " + city.charAt(0).toUpperCase() + city.slice(1) + " | " + q,
        title: label,
        size: label,
        url: url,
        quality: "",
        language: "",
        provider: "vidsrc"
    };
    if (isDirect) {
        stream.behaviorHints = { proxyHeaders: { request: PLAYBACK_HEADERS } };
    } else {
        stream.headers = PLAYBACK_HEADERS;
    }
    return stream;
}

function mapCityPayload(obj, city, details, type, season, episode, id, meta) {
    const ctx = {
        mediaId: Number(id) || 0,
        city: city,
        type: type,
        title: details.title || "",
        year: details.year || "",
        imdbId: details.imdbId || "",
        seasonId: season || 1,
        episodeId: episode || 1,
        totalSeasons: details.totalSeasons || 0,
        ref: REF_KEY
    };
    let ctxB64 = "";
    try { ctxB64 = encodeB64Url(JSON.stringify(ctx)); } catch (e) { /* direct URLs still work */ }

    const out = [];
    (obj && obj.sources ? obj.sources : []).forEach(function (s) {
        const st = toNuvioStream(s, city, details, type, season, episode, false, ctxB64, meta);
        if (st) out.push(st);
    });
    if (String(getSetting("includePlaylist", true)) !== "false" && obj && obj.playlist &&
        typeof obj.playlist === "string" && obj.playlist.indexOf(".m3u8") !== -1) {
        const st = toNuvioStream({ url: obj.playlist }, city, details, type, season, episode, true, ctxB64, meta);
        if (st) out.push(st);
    }
    const subs = [];
    (obj && obj.subtitles ? obj.subtitles : []).forEach(function (x) {
        if (!x || !x.url) return;
        subs.push({
            url: x.url,
            language: x.language || x.lang || "en",
            name: x.name || x.language || x.lang || "Subtitle",
            headers: PLAYBACK_HEADERS
        });
    });
    if (out.length && subs.length) {
        out.forEach(function (st) { st.subtitles = subs.slice(); });
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* Diagnostics (never fail silently)                                   */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/* Main entry point                                                    */
/* ------------------------------------------------------------------ */

async function getStreams(tmdbId, mediaType, season = null, episode = null) {
    try {
        const type = mediaType === "tv" ? "tv" : "movie";
        const id = String(tmdbId).replace(/\D/g, "");
        if (!id) return [];
        console.log("[VidSrc] getStreams " + id + " " + type + (type === "tv" ? " S" + season + "E" + episode : ""));

        const details = await fetchDetails(id, type);
        if (!details || !details.title) {
            console.warn("[VidSrc] could not resolve details for tmdb " + id);
            return [];
        }
        console.log("[VidSrc] " + details.title + " (" + details.year + ")");

        const meta = await fetchVidsrcMeta(details, type, season, episode);
        if (meta) console.log("[VidSrc] vidsrc.mov meta: file=" + meta.fileName.slice(0, 60) + " cam=" + meta.isCam);

        const base = apiBase();
        if (!relayConfigured()) {
            const r = await fetchText(MOVY_API + "/seed?mediaId=" + id, { "Referer": "https://www.vidy.st/" });
            if (r.status === 403 || r.status === 0 || (r.text || "").indexOf("forbidden") !== -1) {
                return [diagnosticStream("VidSrc (relay required)",
                    "VidSrc: the stream API blocks Nuvio's requests directly.\n" +
                    "Run movy-relay.py on your network, then open this scraper's settings (gear icon)\n" +
                    "and set the Relay URL, e.g. http://192.168.1.10:8787")];
            }
        } else if (!(await checkRelayHealth(base))) {
            return [diagnosticStream("VidSrc (relay unreachable)",
                "VidSrc: cannot reach the relay at " + base + "\n" +
                "Check that movy-relay.py is running and the address is correct,\n" +
                "e.g. open http://" + base.replace(/^https?:\/\//, "") + "/health in a browser (should say ok)")];
        }

        let seed;
        try {
            seed = await getSeed(base, id);
        } catch (e) {
            console.warn("[VidSrc] " + e.message);
            return [diagnosticStream("VidSrc (seed failed)",
                "VidSrc: could not get a seed from " + base + "\n" + e.message)];
        }

        const cities = cityList();
        const results = await Promise.all(cities.map(function (city) {
            return fetchCity(base, city, details, id, type, season, episode, seed)
                .then(function (obj) {
                    const mapped = mapCityPayload(obj, city, details, type, season, episode, id, meta);
                    console.log("[VidSrc] " + city + ": " + mapped.length + " stream(s)");
                    return mapped;
                })
                .catch(function (e) {
                    console.warn("[VidSrc] " + e.message);
                    return [];
                });
        }));

        const seen = {};
        const all = [];
        results.forEach(function (list) {
            list.forEach(function (s) {
                if (seen[s.url]) return;
                seen[s.url] = true;
                all.push(s);
            });
        });
        all.sort(function (a, b) {
            const qa = /Auto/.test(a.name) ? 9 : rank(a.name.split("|")[1] ? a.name.split("|")[1].trim() : "");
            const qb = /Auto/.test(b.name) ? 9 : rank(b.name.split("|")[1] ? b.name.split("|")[1].trim() : "");
            return qa - qb;
        });

        console.log("[VidSrc] returning " + all.length + " stream(s)");
        return all;
    } catch (e) {
        console.warn("[VidSrc] error: " + (e && e.message ? e.message : e));
        return [];
    }
}

module.exports = { name: "VidSrc", getStreams: getStreams, onSettings: onSettings };
