#!/usr/bin/env python3
"""
movy-relay.py — relay for the Nuvio "Movy" provider
==================================================

movy.sc sits behind three layers of protection:

1. api.wecollege.net (seed + sources) rejects non-browser TLS fingerprints
   with 403 {"error":"forbidden"} - Nuvio's OkHttp stack is blocked.
2. Seeds are bound to the egress IP that requested them (401
   STREAMCRYPTO_SEED_INVALID from other connections).
3. .m3u8 playlists are signed for the IP that fetched /sources; other IPs
   get 403. Segments and subtitles are untokenized and work from anywhere.

This relay fixes all three: it calls the API with curl_cffi's Chrome TLS
impersonation over one pinned session (stable IP), and it proxies HLS
playlists so the token check always passes. Segments still stream directly
from the CDN to the device (no video bytes flow through the relay).

Self-healing /hls
-----------------
If the device fetches a playlist long after /sources ran (or the network
rotates egress IPs, e.g. mobile/CGNAT), the playlist signature may no
longer match the relay's current connection. The provider therefore tags
every proxied URL with a &ctx=<base64url json> describing the content.
On a 403, the relay re-runs the entire chain itself - seed -> sources ->
decrypt -> fetch playlist - in one same-connection burst, maps the stale
URL path to the fresh signed URL, and serves that. Cached for 5 minutes,
so a player retry storm costs nothing.

Usage:
    pip install curl_cffi
    python movy-relay.py            # listens on 0.0.0.0:8787
    HOST=0.0.0.0 PORT=8787 python movy-relay.py

Then in Nuvio: Settings -> Local Scrapers -> Movy (gear icon)
-> Relay URL: http://<this-machine-ip>:8787

Routes: /health, /seed?mediaId=..., /<city>/sources?...,
        /hls?u=<urlencoded playlist url>[&ctx=<base64url json>]

Run it on a trusted LAN (home PC/NAS). It is a personal tool: /hls will
happily fetch any https URL it is given, so do not expose it to the
internet without auth in front.
"""

import base64
import json
import os
import queue
import re
import sys
import threading
import time
from concurrent.futures import Future
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin, urlparse, urlsplit, parse_qs, quote

try:
    from curl_cffi import requests as creq
except ImportError:
    print("curl_cffi is required:  pip install curl_cffi")
    sys.exit(1)

UPSTREAM = "https://api.wecollege.net"
CITIES = {
    "miami", "boise", "seattle", "atlanta", "phoenix", "portland",
    "austin", "munich", "berlin", "paris", "dallas", "chicago",
    "nashville", "vegas", "reno", "oakland", "delhi", "cancun",
}
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8787"))

REFERER_API = "https://www.movy.sc/"
REFERER_CDN = "https://www.vidy.st/"
# The wecollege backend serves two sister sites; the Referer must be one of
# these (anything else is rejected). Providers select via ?ref=<site>.
ALLOWED_REFS = {"movy": REFERER_API, "vidy": REFERER_CDN}


def referer_for(ref_raw):
    """Map ?ref=movy|vidy to an allowed upstream Referer."""
    key = (ref_raw or "movy").strip().lower()
    return ALLOWED_REFS.get(key, REFERER_API)

CACHE_TTL = 300           # seconds a rewritten playlist stays valid
FRESH_TTL = 600           # seconds a self-healed URL mapping stays valid
M32 = 0xFFFFFFFF

# All upstream calls run on a single worker thread through one pinned
# curl_cffi session. This guarantees seed + sources share one connection
# (the API binds seeds to the client egress: STREAMCRYPTO_SEED_INVALID
# otherwise) and sidesteps curl_cffi's thread-safety limits.
_work = queue.Queue()
_worker_session = None


def _worker_loop():
    global _worker_session
    _worker_session = creq.Session(impersonate="chrome")
    while True:
        item = _work.get()
        if item is None:
            break
        url, referer, fut = item
        try:
            r = _worker_session.get(
                url, timeout=30, headers={"Referer": referer}
            )
            fut.set_result((r.status_code, r.content))
        except Exception as e:  # noqa: BLE001
            fut.set_exception(e)
        finally:
            _work.task_done()


def upstream_get(url, referer=REFERER_API):
    """Forward a GET upstream via the pinned worker."""
    fut = Future()
    _work.put((url, referer, fut))
    return fut.result(timeout=90)


# ---------------------------------------------------------------------
# Payload decryption (ported 1:1 from movy.sc's client code; verified
# against live payloads: base64url -> keystream(seed, tmdbId) -> XOR,
# "mvm1" magic, then JSON)
# ---------------------------------------------------------------------

def fmix32(x):
    x &= M32
    x ^= x >> 16
    x = (x * 0x85EBCA6B) & M32
    x ^= x >> 13
    x = (x * 0xC2B2AE35) & M32
    x ^= x >> 16
    return x


def rotl32(x, n):
    x &= M32
    n &= 31
    if n == 0:
        return x
    return ((x << n) | (x >> (32 - n))) & M32


def fnv1a_fmix(s):
    h = 0x811C9DC5
    for ch in s:
        h = ((h ^ ord(ch)) * 0x1000193) & M32
    return fmix32(h)


def state_init(seed, media_id):
    t = fmix32(fnv1a_fmix(seed) ^ fmix32((media_id & M32) ^ 0x9E3779B9))
    S = {}
    for i in range(8):
        a = t % 61
        t = rotl32((t + 0x9E3779B9) & M32, 7 + (i & 7))
        S[a] = (t ^ fmix32(t)) & M32
        t = fmix32((t + a) & M32)
    acc = fmix32((t ^ 0xA5A5A5A5) & M32)
    return S, acc


def state_next(state, k):
    S, acc = state
    d = acc % 61
    if d in S:
        i_mask = 0xFFFFFFFF
        r = S[d]
    else:
        i_mask = 0
        r = 0
    c = (0x9E3779B9 * (k + 1)) & M32
    b = ((acc ^ ((r ^ c) & M32)) & M32) | (acc & ((r ^ c) & M32) & i_mask)
    b = rotl32((b + acc) & M32, d & 31) ^ rotl32(acc, (d * 7) & 31)
    acc_new = fmix32((b + 0x9E3779B9) & M32)
    S[d] = acc_new
    return S, acc_new


def keystream(seed, media_id, length):
    state = state_init(seed, media_id)
    out = bytearray(length)
    idx, k = 0, 0
    while idx < length:
        state = state_next(state, k)
        k += 1
        v = state[1]
        for shift in range(4):
            if idx >= length:
                break
            out[idx] = (v >> (8 * shift)) & 0xFF
            idx += 1
    return out


def b64decode_url(s):
    s = s.replace("-", "+").replace("_", "/").rstrip("=")
    pad = 4 * ((len(s) + 3) // 4) - len(s)
    return base64.b64decode(s + "=" * pad)


def decrypt_payload(payload, seed, media_id):
    data = bytearray(b64decode_url(payload.strip()))
    ks = keystream(seed, media_id, len(data))
    for i in range(len(data)):
        data[i] ^= ks[i]
    if bytes(data[:4]) != b"mvm1":
        raise ValueError("decrypt failed: bad seed or tampered payload")
    return data[4:].decode("utf-8")


# ---------------------------------------------------------------------
# Self-heal context
# ---------------------------------------------------------------------

def parse_ctx(raw):
    try:
        pad = "=" * (-len(raw) % 4)
        obj = json.loads(base64.urlsafe_b64decode(raw + pad).decode("utf-8"))
        if isinstance(obj, dict) and str(obj.get("mediaId", "")).isdigit():
            return obj
    except Exception:  # noqa: BLE001
        pass
    return None


def sources_qs(ctx, seed):
    """Build the /sources query exactly like the providers do
    (title double-encoded, everything else single-encoded)."""
    media_id = str(ctx["mediaId"])
    mtype = "tv" if str(ctx.get("type")) == "tv" else "movie"
    params = [
        ("title", quote(quote(str(ctx.get("title", "")), safe=""), safe="")),
        ("mediaType", mtype),
        ("year", quote(str(ctx.get("year", "")), safe="")),
        ("episodeId", str(ctx.get("episodeId") or 1)),
        ("seasonId", str(ctx.get("seasonId") or 1)),
        ("tmdbId", media_id),
        ("imdbId", quote(str(ctx.get("imdbId", "")), safe="")),
    ]
    if mtype == "tv" and ctx.get("totalSeasons"):
        params.append(("totalSeasons", str(ctx["totalSeasons"])))
    params.append(("seed", seed))
    return "&".join("%s=%s" % (k, v) for k, v in params)


# ctx_key -> (expires, {stale_path: fresh_url})
_fresh_urls = {}
# stale_url -> (expires, rewritten_text, content_type)
_playlist_cache = {}


def self_heal(ctx, stale_path):
    """Re-run seed -> sources -> decrypt on the pinned session and return
    a fresh signed URL whose path matches stale_path."""
    key = (
        ctx.get("city", "miami"), str(ctx.get("mediaId")),
        str(ctx.get("seasonId") or 1), str(ctx.get("episodeId") or 1),
        str(ctx.get("ref", "movy")),
    )
    now = time.time()
    hit = _fresh_urls.get(key)
    if hit and hit[0] > now:
        fresh = hit[1].get(stale_path)
        if fresh:
            return fresh
    media_id = str(ctx["mediaId"])
    city = str(ctx.get("city", "miami")).lower()
    if city not in CITIES:
        city = "miami"
    referer = referer_for(str(ctx.get("ref", "movy")))
    try:
        status, body = upstream_get(
            UPSTREAM + "/seed?mediaId=" + media_id, referer)
        if status != 200:
            return None
        seed = json.loads(body).get("seed")
        if not seed:
            return None
        status, body = upstream_get(
            UPSTREAM + "/" + city + "/sources?" + sources_qs(ctx, seed),
            referer)
        if status != 200:
            return None
        plain = decrypt_payload(body.decode("utf-8", "replace"), seed,
                                int(media_id))
        obj = json.loads(plain)
        if isinstance(obj, str):
            obj = json.loads(obj)
        if not isinstance(obj, dict):
            return None
        urls = []
        if obj.get("playlist"):
            urls.append(obj["playlist"])
        for s in obj.get("sources") or []:
            if isinstance(s, dict) and s.get("url"):
                urls.append(s["url"])
        by_path = {urlsplit(u).path: u for u in urls}
        _fresh_urls[key] = (now + FRESH_TTL, by_path)
        # exact path match, then master/playlist fallback, then basename
        fresh = by_path.get(stale_path)
        if fresh is None and stale_path.endswith("master.m3u8") \
                and obj.get("playlist"):
            fresh = obj["playlist"]
        if fresh is None:
            for p, u in by_path.items():
                if p.rsplit("/", 1)[-1] == stale_path.rsplit("/", 1)[-1]:
                    fresh = u
                    break
        return fresh
    except Exception as e:  # noqa: BLE001
        print("[relay] self-heal failed: %s: %s" % (type(e).__name__, e),
              flush=True)
        return None


# ---------------------------------------------------------------------
# Playlist rewriting
# ---------------------------------------------------------------------

def proxy_url(url, ctx_raw=""):
    u = "/hls?u=" + quote(url, safe="")
    if ctx_raw:
        u += "&ctx=" + ctx_raw
    return u


def rewrite_playlist(text, base_url, ctx_raw=""):
    """Rewrite an HLS playlist fetched from the CDN.

    Tokenized .m3u8 URIs (variant playlists) are routed back through this
    relay, because their signature is bound to the IP that fetched
    /sources. Segment/init/key URIs are absolutized but left direct: they
    are untokenized and the player already sends the Referer header the
    CDN requires. ctx is propagated so variants can self-heal too.
    """
    out = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            out.append(line)
            continue
        if stripped.startswith("#"):
            m = re.search(r'URI="([^"]+)"', stripped)
            if m:
                absu = urljoin(base_url, m.group(1))
                if urlparse(absu).path.endswith(".m3u8"):
                    line = line.replace(m.group(1), proxy_url(absu, ctx_raw))
                else:
                    line = line.replace(m.group(1), absu)
            out.append(line)
            continue
        absu = urljoin(base_url, stripped)
        if urlparse(absu).path.endswith(".m3u8"):
            out.append(proxy_url(absu, ctx_raw))
        else:
            out.append(absu)
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------

class Relay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print("[relay] " + (fmt % args), flush=True)

    def _send(self, status, body, content_type="text/plain; charset=utf-8"):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u = urlparse(self.path)
        path = u.path.strip("/")
        qs = parse_qs(u.query, keep_blank_values=True)
        referer = referer_for(qs.get("ref", [""])[0])

        if path == "health":
            return self._send(200, "ok")

        if path == "hls":
            return self._hls(qs.get("u", [""])[0],
                             qs.get("ctx", [""])[0])

        if path == "seed":
            media_id = (qs.get("mediaId", [""])[0] or "").strip()
            if not re.fullmatch(r"\d+", media_id):
                return self._send(400, '{"error":"bad mediaId"}')
            return self._forward("/seed?mediaId=" + media_id, referer)

        if "/" in path:
            city, _, rest = path.partition("/")
            if city.lower() in CITIES and rest == "sources":
                query = u.query
                if not query or "tmdbId=" not in query:
                    return self._send(400, '{"error":"missing tmdbId"}')
                return self._forward("/" + city.lower() + "/sources?" + query,
                                     referer)

        return self._send(404, '{"error":"not found"}')

    def _forward(self, upstream_path, referer=REFERER_API):
        url = UPSTREAM + upstream_path
        try:
            status, body = upstream_get(url, referer)
            self._send(status, body)
        except Exception as e:  # noqa: BLE001
            self._send(502, '{"error":"relay upstream failed: %s"}'
                       % type(e).__name__)

    def _serve_playlist(self, body, target, ctx_raw):
        """Rewrite a fetched playlist and cache it under the stale URL."""
        text = body.decode("utf-8", errors="replace")
        try:
            rewritten = rewrite_playlist(text, target, ctx_raw)
        except Exception:  # noqa: BLE001
            return self._send(502, '{"error":"playlist rewrite failed"}')
        if len(_playlist_cache) > 128:
            _playlist_cache.clear()
        _playlist_cache[target] = (time.time() + CACHE_TTL, rewritten)
        return self._send(200, rewritten, "application/vnd.apple.mpegurl")

    def _hls(self, target, ctx_raw):
        p = urlparse(target)
        if p.scheme not in ("http", "https") or not p.netloc:
            return self._send(400, '{"error":"bad u parameter"}')

        # 1. recently served (player retries, variant re-fetches)
        hit = _playlist_cache.get(target)
        if hit and hit[0] > time.time():
            return self._send(200, hit[1],
                              "application/vnd.apple.mpegurl")

        # 2. direct fetch via the pinned session (stable-IP networks)
        try:
            status, body = upstream_get(target, REFERER_CDN)
        except Exception as e:  # noqa: BLE001
            return self._send(502, '{"error":"relay upstream failed: %s"}'
                              % type(e).__name__)

        # 3. self-heal: re-run seed -> sources -> fetch in one burst
        if status == 403 and ctx_raw:
            ctx = parse_ctx(ctx_raw)
            if ctx:
                print("[relay] 403 on %s - self-healing" % p.path[:40],
                      flush=True)
                fresh = self_heal(ctx, p.path)
                print("[relay] self-heal fresh url: %s"
                      % (fresh[:90] if fresh else "NONE"), flush=True)
                if fresh:
                    try:
                        status, body = upstream_get(fresh, REFERER_CDN)
                        print("[relay] self-heal refetch: %d" % status,
                              flush=True)
                        if status == 200 and body.lstrip()[:7].startswith(
                                b"#EXTM3U"):
                            return self._serve_playlist(body, target,
                                                        ctx_raw)
                    except Exception as e:  # noqa: BLE001
                        print("[relay] self-heal refetch failed: %s"
                              % type(e).__name__, flush=True)

        # 4. last resort: fresh connections (helps on some NATs)
        if status == 403:
            for _ in range(3):
                try:
                    alt = creq.Session(impersonate="chrome")
                    r = alt.get(target, timeout=30,
                                headers={"Referer": REFERER_CDN})
                    if r.status_code == 200:
                        status, body = 200, r.content
                        break
                except Exception:  # noqa: BLE001
                    pass

        if status != 200:
            return self._send(status, body)

        head = body[:1024].lstrip()
        if head.startswith(b"#EXTM3U"):
            return self._serve_playlist(body, target, ctx_raw)
        return self._send(200, body, "application/octet-stream")


def main():
    threading.Thread(target=_worker_loop, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Relay)
    print(f"Movy relay listening on http://{HOST}:{PORT}")
    print(f"upstream: {UPSTREAM} (Chrome TLS impersonation)")
    print("Set this URL as 'Relay URL' in the Nuvio Movy scraper settings.")
    print("Routes: /health, /seed, /<city>/sources, /hls?u=...&ctx=...")
    print("Keep it on a trusted LAN; do not expose it to the internet.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
