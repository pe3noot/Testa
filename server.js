const express = require('express');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const path = require('path');
const zlib = require('zlib');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Parse request bodies for POST proxy
app.use('/proxy', express.raw({ type: '*/*', limit: '10mb' }));

// Add CORS headers to all proxy responses
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Serve the frontend
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'Proxy.html'));
});

// Suppress favicon 404
app.get('/favicon.ico', (_req, res) => res.status(204).end());

// Search endpoint — fetches DuckDuckGo HTML lite and returns parsed results as JSON
app.get('/search', (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Missing ?q= parameter' });

  const searchUrl = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);

  https.get(searchUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    timeout: 10000,
  }, (ddgRes) => {
    // Follow redirects
    if ([301, 302, 303, 307].includes(ddgRes.statusCode) && ddgRes.headers.location) {
      https.get(ddgRes.headers.location, (r2) => { collectAndParse(r2, res); });
      return;
    }
    collectAndParse(ddgRes, res);
  }).on('error', (err) => {
    res.status(502).json({ error: 'Search failed: ' + err.message });
  });
});

// Image search endpoint — fetches DuckDuckGo image JSON results
app.get('/images', async (req, res) => {
  const query = String(req.query.q || '').trim();
  const limit = Math.max(1, Math.min(24, Number(req.query.limit) || 12));
  if (!query) return res.status(400).json({ error: 'Missing ?q= parameter' });

  try {
    const vqd = await ddgGetVqd(query);
    if (!vqd) return res.json({ images: [] });
    // Use parameters similar to what DDG returns in its own "next" URL.
    const apiUrl = 'https://duckduckgo.com/i.js?l=us-en&o=json&p=1&s=0&u=bing&q=' + encodeURIComponent(query) + '&vqd=' + encodeURIComponent(vqd);

    async function fetchDdgImages(ua) {
      return httpsGetResponse(apiUrl, {
        'User-Agent': ua,
        'Accept': 'application/json,text/plain,*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Referer': 'https://duckduckgo.com/',
      }, 15000);
    }

    let ddgResp = await fetchDdgImages('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    // DDG sometimes blocks "real browser" UAs from server IPs; retry with a minimal UA.
    if (ddgResp.statusCode === 403) {
      ddgResp = await fetchDdgImages('Mozilla/5.0');
    }

    const ct = String(ddgResp.headers['content-type'] || '');
    const bodyHead = (ddgResp.body || '').slice(0, 120);
    const looksJson = /json|javascript/i.test(ct) && bodyHead.trim().startsWith('{');
    if (ddgResp.statusCode !== 200 || !looksJson) {
      // Don't fail the whole UI; just return no images.
      return res.json({ images: [], note: 'DDG images unavailable', debug: `i.js HTTP ${ddgResp.statusCode} CT ${ct} HEAD ${bodyHead.replace(/\s+/g,' ').trim()}` });
    }

    const data = JSON.parse(ddgResp.body);
    const results = Array.isArray(data && data.results) ? data.results : [];
    const images = results.slice(0, limit).map(r => ({
      title: String(r.title || ''),
      image: String(r.image || ''),
      thumbnail: String(r.thumbnail || ''),
      url: String(r.url || ''),
      source: String(r.source || ''),
    })).filter(x => x.image || x.thumbnail);

    res.json({ images });
  } catch (err) {
    console.error('[images] failed:', err && (err.stack || err.message || err));
    // Graceful fallback for the UI
    res.json({ images: [], note: 'Image search failed', debug: (err && err.message) ? err.message : String(err) });
  }
});

function httpsGetResponse(url, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: timeoutMs }, (resp) => {
      // Follow redirects
      if ([301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location) {
        const nextUrl = new URL(resp.headers.location, url).href;
        resp.resume();
        httpsGetResponse(nextUrl, headers, timeoutMs).then(resolve, reject);
        return;
      }

      const chunks = [];
      let stream = resp;
      const enc = resp.headers['content-encoding'];
      if (enc === 'gzip') stream = resp.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = resp.pipe(zlib.createInflate());
      else if (enc === 'br') stream = resp.pipe(zlib.createBrotliDecompress());

      stream.on('data', c => chunks.push(c));
      stream.on('end', () => resolve({
        statusCode: resp.statusCode || 0,
        headers: resp.headers || {},
        body: Buffer.concat(chunks).toString('utf-8')
      }));
      stream.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
    req.on('error', reject);
  });
}

function httpsGetText(url, headers, timeoutMs) {
  return httpsGetResponse(url, headers, timeoutMs).then(r => r.body);
}

async function ddgGetVqd(query) {
  const html = await httpsGetText(
    'https://duckduckgo.com/?q=' + encodeURIComponent(query) + '&iax=images&ia=images',
    {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
    },
    15000
  );

  // Common vqd patterns
  let m = html.match(/vqd=([\d-]+)/i);
  if (m && m[1]) return m[1];
  m = html.match(/"vqd"\s*:\s*"([^"]+)"/i);
  if (m && m[1]) return m[1];
  m = html.match(/vqd\s*=\s*'([^']+)'/i);
  if (m && m[1]) return m[1];
  return '';
}

function collectAndParse(stream, res) {
  const chunks = [];
  stream.on('data', c => chunks.push(c));
  stream.on('end', () => {
    const html = Buffer.concat(chunks).toString('utf-8');
    let results = [];
    // Try DDG result__a links first
    const resultRegex = /<a[^>]+class="result__a"[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    const links = [...html.matchAll(resultRegex)];
    const snippets = [...html.matchAll(snippetRegex)];
    for (let i = 0; i < links.length; i++) {
      let href = links[i][1];
      const match = href.match(/uddg=([^&]+)/);
      if (match) href = decodeURIComponent(match[1]);
      const title = links[i][2].replace(/<[^>]*>/g, '').trim();
      const snippet = snippets[i] ? snippets[i][1].replace(/<[^>]*>/g, '').trim() : '';
      if (href && title) {
        results.push({ title, url: href, snippet });
      }
    }
    // Fallback: parse all anchor tags if no results
    if (results.length === 0) {
      const fallbackRegex = /<a[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
      const fallbackLinks = [...html.matchAll(fallbackRegex)];
      for (let i = 0; i < fallbackLinks.length; i++) {
        let href = fallbackLinks[i][1];
        const match = href.match(/uddg=([^&]+)/);
        if (match) href = decodeURIComponent(match[1]);
        const title = fallbackLinks[i][2].replace(/<[^>]*>/g, '').trim();
        if (href && title && href.startsWith('http')) {
          results.push({ title, url: href, snippet: '' });
        }
      }
    }
    res.json({ results });
  });
  stream.on('error', () => {
    res.status(502).json({ error: 'Failed to read search response' });
  });
}

// Proxy endpoint — supports all HTTP methods
app.all('/proxy', (req, res) => {
  const targetUrl = req.query.url;

  if (!targetUrl) {
    return res.status(400).json({ error: 'Missing ?url= parameter' });
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }

  // Unwrap nested local proxy URLs like:
  // http://localhost:3000/proxy?url=https%3A%2F%2Fapi.example.com%2F...
  // This can happen when a page accidentally re-proxies an already proxied URL.
  if (/^(localhost|127\.0\.0\.1|::1)$/i.test(parsed.hostname) && parsed.pathname === '/proxy') {
    const inner = parsed.searchParams.get('url');
    if (inner) {
      try {
        parsed = new URL(decodeURIComponent(inner));
      } catch {
        try { parsed = new URL(inner); } catch {}
      }
    }
  }

  // Compatibility rewrite: some Steam hostnames can fail DNS in certain networks.
  // Route them to the canonical store host.
  if (/^(www\.)?steam\.com$/i.test(parsed.hostname) || /^steam\.steampowered\.com$/i.test(parsed.hostname)) {
    parsed = new URL(parsed.toString());
    parsed.hostname = 'store.steampowered.com';
  }

  // Compatibility rewrite: gnmath.com resolves poorly on some networks.
  // Use gn-math.com which is reachable.
  if (/^(www\.)?gnmath\.com$/i.test(parsed.hostname)) {
    parsed = new URL(parsed.toString());
    parsed.hostname = 'gn-math.com';
  }

  // Only allow http/https
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return res.status(400).json({ error: 'Only HTTP and HTTPS URLs are allowed' });
  }

  // now.gg relies on complex anti-bot + realtime app flows (WS/WebRTC/token checks)
  // that are not reliably proxyable with this simple HTTP proxy and can trigger
  // request storms in the browser. Fail fast with a clear message instead.
  if (/^([a-z0-9-]+\.)*now\.gg$/i.test(parsed.hostname)) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(501).send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Unsupported Site</title>
<style>body{font-family:Segoe UI,system-ui,sans-serif;background:#0f0f1a;color:#e4e4f0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{max-width:620px;padding:28px;border:1px solid #2a2a45;border-radius:12px;background:#1c1c30;line-height:1.6}
h2{margin:0 0 10px;color:#ef4444}code{background:#12121f;padding:2px 6px;border-radius:4px;color:#7c5cfc}</style></head>
<body><div class="box"><h2>now.gg is not supported in this proxy</h2>
<p><code>now.gg</code> uses realtime/game streaming and anti-abuse checks that require browser contexts this proxy cannot provide.
Attempting to proxy it can overload the page with failing requests.</p>
<p>Use now.gg directly in a normal browser tab.</p></div></body></html>`);
  }

  // Block requests to private/internal networks
  const hostname = parsed.hostname;
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local') ||
    /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(hostname)
  ) {
    return res.status(403).json({ error: 'Requests to internal networks are not allowed' });
  }

  const client = parsed.protocol === 'https:' ? https : http;

  // Forward the original HTTP method and relevant headers
  const forwardHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': req.headers['accept'] || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate',
  };
  if (req.headers['content-type']) forwardHeaders['Content-Type'] = req.headers['content-type'];
  if (req.headers['referer']) forwardHeaders['Referer'] = req.headers['referer'];
  if (req.headers['range']) forwardHeaders['Range'] = req.headers['range'];
  if (req.headers['if-range']) forwardHeaders['If-Range'] = req.headers['if-range'];
  if (req.headers['origin']) forwardHeaders['Origin'] = parsed.origin;

  // Forward cookies from the browser to the target site
  if (req.headers['cookie']) {
    // Strip our internal proxy_origin cookie, forward the rest
    const cookies = req.headers['cookie'].replace(/proxy_origin=[^;]*(;\s*)?/g, '').trim();
    if (cookies) forwardHeaders['Cookie'] = cookies;
  }

  const options = {
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: req.method,
    headers: forwardHeaders,
    timeout: 30000,
  };

  const proxyReq = client.request(options, (proxyRes) => {
    // Handle redirects (up to 5)
    if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
      const redirectUrl = new URL(proxyRes.headers.location, targetUrl).href;
      return res.redirect(307, '/proxy?url=' + encodeURIComponent(redirectUrl));
    }

    // Forward Set-Cookie headers (rewrite domain/path so they work on localhost)
    const setCookies = proxyRes.headers['set-cookie'];
    if (setCookies) {
      const rewritten = (Array.isArray(setCookies) ? setCookies : [setCookies]).map(c =>
        c.replace(/;\s*Domain=[^;]*/gi, '')
         .replace(/;\s*Secure/gi, '')
         .replace(/;\s*SameSite=[^;]*/gi, '; SameSite=Lax')
         .replace(/;\s*Path=[^;]*/gi, '; Path=/')
      );
      res.setHeader('Set-Cookie', rewritten);
    }

    // Strip headers that block iframe embedding, restrict scripts, or limit Referer
    delete proxyRes.headers['x-frame-options'];
    delete proxyRes.headers['content-security-policy'];
    delete proxyRes.headers['content-security-policy-report-only'];
    delete proxyRes.headers['cross-origin-opener-policy'];
    delete proxyRes.headers['cross-origin-embedder-policy'];
    delete proxyRes.headers['permissions-policy'];
    delete proxyRes.headers['referrer-policy'];

    const contentType = proxyRes.headers['content-type'] || '';

    // For HTML responses: rewrite relative URLs so the page renders properly
    if (contentType.includes('text/html')) {
      let chunks = [];

      let stream = proxyRes;
      const encoding = proxyRes.headers['content-encoding'];
      if (encoding === 'gzip') {
        stream = proxyRes.pipe(zlib.createGunzip());
      } else if (encoding === 'deflate') {
        stream = proxyRes.pipe(zlib.createInflate());
      }

      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => {
        let html = Buffer.concat(chunks).toString('utf-8');

        // Detect Cloudflare challenge pages and return a friendly error
        // Require multiple Cloudflare-specific markers to avoid false positives
        if (html.includes('_cf_chl_opt') && (html.includes('challenge-platform') || html.includes('/cdn-cgi/challenge-platform'))) {
          const errorPage = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>body{font-family:Segoe UI,system-ui,sans-serif;background:#0f0f1a;color:#e4e4f0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{text-align:center;max-width:480px;padding:40px}.icon{font-size:3rem;margin-bottom:16px}
h2{color:#ef4444;margin-bottom:12px}p{color:#7a7a9e;line-height:1.7;margin-bottom:8px}
code{background:#1c1c30;padding:2px 8px;border-radius:5px;color:#7c5cfc}</style>
</head><body><div class="box"><div class="icon">\u{1F6E1}</div>
<h2>Cloudflare Protection Detected</h2>
<p><code>${parsed.hostname}</code> is protected by Cloudflare's bot challenge.</p>
<p>This site requires solving a JavaScript challenge on the original domain, which a proxy cannot do.</p>
<p style="color:#50506a;font-size:.85rem;margin-top:16px">Sites like ChatGPT, Twitter/X, Discord, and many others use this protection. Try simpler sites like Wikipedia, StackOverflow, or news sites.</p>
</div></body></html>`;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          return res.send(errorPage);
        }

        // Strip ALL Content-Security-Policy meta tags (any attribute order)
        html = html.replace(/<meta[^>]*Content-Security-Policy[^>]*>/gi, '');
        // Strip referrer policy meta tags so the full Referer is sent
        html = html.replace(/<meta[^>]*name=["']referrer["'][^>]*>/gi, '');
        // Rewrite <meta http-equiv="refresh"> URLs to route through proxy instead of navigating directly
        html = html.replace(/<meta[^>]*http-equiv=["']refresh["'][^>]*>/gi, function(match) {
          return match.replace(/(content=["']\d+;\s*url=)(https?:\/\/[^"'\s>]+)/i, function(m, prefix, url) {
            return prefix + '/proxy?url=' + encodeURIComponent(url);
          });
        });
        // Strip nonce attributes from scripts/styles so they can run
        html = html.replace(/\s+nonce="[^"]*"/gi, '');
        html = html.replace(/\s+nonce='[^']*'/gi, '');
        // Strip crossorigin and integrity attributes (CORS mismatch + SRI fails through proxy)
        html = html.replace(/\s+crossorigin(?:="[^"]*"|='[^']*'|=[^\s>]*)?/gi, '');
        html = html.replace(/\s+integrity="[^"]*"/gi, '');
        html = html.replace(/\s+integrity='[^']*'/gi, '');
        // Strip manifest links; keep preload/preconnect/dns-prefetch because
        // many modern sites rely on them to bootstrap critical CSS/JS.
        html = html.replace(/<link[^>]*rel=["']manifest["'][^>]*>/gi, '');

        // Inject a script that intercepts fetch() and XMLHttpRequest to route
        // all requests through our proxy server, bypassing CORS restrictions.
        // Uses absolute URL to avoid <base> tag resolving to the wrong origin.
        const proxyOrigin = 'http://' + (req.headers.host || 'localhost:3000');
        const targetOrigin = parsed.origin;
        const targetPathBase = parsed.origin + parsed.pathname.replace(/\/[^/]*$/, '/');

        // Resolve all relative URLs in HTML attributes to absolute URLs.
        // This replaces the <base> tag approach which caused replaceState cross-origin errors.
        function resolveHtmlUrl(val) {
          if (!val) return val;
          val = val.trim();
          if (/^https?:\/\//i.test(val)) return val;
          if (/^data:|^javascript:|^blob:|^mailto:|^#|^about:/i.test(val)) return val;
          if (val.startsWith('//')) return 'https:' + val;
          if (val.startsWith('/')) return targetOrigin + val;
          return targetPathBase + val;
        }

        // Rewrite src, href, action, poster, data attributes
        html = html.replace(/((?:src|href|action|poster|data)\s*=\s*)(["'])([^"']*)\2/gi, function(match, attr, quote, url) {
          if (!url || /^https?:\/\//i.test(url) || /^data:|^javascript:|^blob:|^mailto:|^#|^about:|^\{/i.test(url)) return match;
          return attr + quote + resolveHtmlUrl(url) + quote;
        });

        // Rewrite srcset (each entry is "url size")
        html = html.replace(/(srcset\s*=\s*)(["'])([^"']*)\2/gi, function(match, attr, quote, val) {
          var rewritten = val.split(',').map(function(entry) {
            var parts = entry.trim().split(/\s+/);
            if (parts[0]) parts[0] = resolveHtmlUrl(parts[0]);
            return parts.join(' ');
          }).join(', ');
          return attr + quote + rewritten + quote;
        });

        // NOTE: Do not run a global url(...) rewrite across all HTML.
        // It can corrupt JavaScript like: new URL(url, location.origin)
        // by rewriting URL(url, ...) as url(...), causing syntax errors.

        // Rewrite iframe src attributes to go through proxy
        html = html.replace(/(<iframe[^>]+src=["'])(https?:\/\/[^"']+)(["'])/gi, function(m, pre, url, post) {
          return pre + proxyOrigin + '/proxy?url=' + encodeURIComponent(url) + post;
        });

        // Route external stylesheet links through proxy only for Discord.
        // Most sites render better with native stylesheet loading.
        var isDiscordHost = /(\.|^)discord\.com$/i.test(parsed.hostname);
        if (isDiscordHost) {
          html = html.replace(/<link\b([^>]*)>/gi, function(match, attrs) {
            if (!/rel\s*=\s*["']?stylesheet["']?/i.test(attrs)) return match;
            return match.replace(/(href\s*=\s*)(["'])(https?:\/\/[^"']*)\2/i, function(m, pre, quote, url) {
              return pre + quote + '/proxy?url=' + encodeURIComponent(url) + quote;
            });
          });
        }

        const interceptScript = `<script>
(function(){
  // Save real parent/top BEFORE we spoof them — needed for postMessage communication
  var _realParent = window.parent;
  var _realTop = window.top;

  // Suppress SecurityError noise from history API and other cross-origin issues
  window.addEventListener('error', function(e) {
    if (e.error && (e.error.name === 'SecurityError' || e.error.name === 'DOMException')) { e.preventDefault(); e.stopImmediatePropagation(); return true; }
    if (e.message && /SecurityError|blocked a frame|cross-origin|Failed to execute/i.test(e.message)) { e.preventDefault(); e.stopImmediatePropagation(); return true; }
  }, true);
  window.addEventListener('unhandledrejection', function(e) {
    var r = e.reason;
    if (r && (r.name === 'SecurityError' || r.name === 'DOMException' || /SecurityError/i.test(String(r)))) { e.preventDefault(); }
  });

  var PROXY_BASE = '${proxyOrigin}/proxy?url=';
  var TARGET_ORIGIN = '${targetOrigin}';
  var TARGET_PATH_BASE = '${targetPathBase}';
  var TARGET_FULL_URL = decodeURIComponent('${encodeURIComponent(targetUrl)}');
  var LOCAL_RE = /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\/(?!proxy[?]|search[?])/i;

  // Host capability profile: only enable aggressive spoofing for known breakage cases.
  var _targetHost = (function(){ try { return new URL(TARGET_FULL_URL).hostname; } catch(e){ return ''; } })();
  var ENABLE_LOCATION_SPOOF = /(\.|^)tiktok\.com$/i.test(_targetHost) || /^sites\.google\.com$/i.test(_targetHost);

  // -- Location spoofing: make the page think it's at the real URL, not /proxy?url=... --
  var _fakeUrl = TARGET_FULL_URL;
  function _parseFake() { try { return new URL(_fakeUrl); } catch(e) { return null; } }
  function _updateFakeUrl(u) {
    if (u && typeof u === 'string') {
      if (/^https?:\\/\\//i.test(u)) _fakeUrl = u;
      else if (u.startsWith('/')) _fakeUrl = TARGET_ORIGIN + u;
      else { try { _fakeUrl = new URL(u, _fakeUrl).href; } catch(e) {} }
    }
  }

  // Override location getters on the instance
  var _locOverrides = {
    href:     function() { return _fakeUrl; },
    hostname: function() { var p = _parseFake(); return p ? p.hostname : ''; },
    pathname: function() { var p = _parseFake(); return p ? p.pathname : '/'; },
    search:   function() { var p = _parseFake(); return p ? p.search : ''; },
    hash:     function() { var p = _parseFake(); return p ? p.hash : ''; },
    origin:   function() { var p = _parseFake(); return p ? p.origin : ''; },
    protocol: function() { var p = _parseFake(); return p ? p.protocol : 'https:'; },
    host:     function() { var p = _parseFake(); return p ? p.host : ''; },
    port:     function() { var p = _parseFake(); return p ? p.port : ''; }
  };
  if (ENABLE_LOCATION_SPOOF) {
    // Try instance-level override (shadows prototype)
    for (var _lk in _locOverrides) {
      try {
        var _origDesc = Object.getOwnPropertyDescriptor(Location.prototype, _lk);
        (function(key, getter, origDesc) {
          Object.defineProperty(location, key, {
            get: getter,
            set: origDesc && origDesc.set ? origDesc.set : undefined,
            configurable: true, enumerable: true
          });
        })(_lk, _locOverrides[_lk], _origDesc);
      } catch(e) {}
    }

    // Override document.URL and document.documentURI
    try { Object.defineProperty(document, 'URL', { get: function(){ return _fakeUrl; }, configurable: true }); } catch(e) {}
    try { Object.defineProperty(document, 'documentURI', { get: function(){ return _fakeUrl; }, configurable: true }); } catch(e) {}
    try { Object.defineProperty(document, 'baseURI', { get: function(){ return _fakeUrl; }, configurable: true }); } catch(e) {}
    try { Object.defineProperty(document, 'domain', { get: function(){ var p = _parseFake(); return p ? p.hostname : ''; }, set: function(){}, configurable: true }); } catch(e) {}
  }

  function resolveUrl(url) {
    if (!url || typeof url !== 'string') return url;
    // Already proxied URL: unwrap to the original target to avoid proxy-of-proxy loops.
    if (url.startsWith(PROXY_BASE)) {
      try { return decodeURIComponent(url.slice(PROXY_BASE.length)); } catch(e) { return url; }
    }
    if (/^https?:\\/\\//i.test(url)) {
      // Local proxy URL in absolute form: unwrap ?url= target.
      if (/^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\/proxy\\?url=/i.test(url)) {
        try {
          var lp = new URL(url);
          var inner = lp.searchParams.get('url');
          if (inner) return decodeURIComponent(inner);
        } catch(e) {}
      }
      if (LOCAL_RE.test(url)) {
        try { var p = new URL(url); return TARGET_ORIGIN + p.pathname + p.search + p.hash; } catch(e) {}
      }
      return url;
    }
    if (/^blob:|^data:|^javascript:/i.test(url)) return url;
    if (url.startsWith('//')) return 'https:' + url;
    if (url.startsWith('/')) return TARGET_ORIGIN + url;
    return TARGET_PATH_BASE + url;
  }

  // -- Intercept fetch() --
  var origFetch = window.fetch;
  window.fetch = function(input, init) {
    var url = typeof input === 'string' ? input
            : (input instanceof Request) ? input.url
            : (input && typeof input.href === 'string') ? input.href : '';
    url = resolveUrl(url);
    if (url && (url.startsWith(PROXY_BASE) || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\/proxy\\?url=/i.test(url))) {
      return origFetch.call(this, url, init);
    }
    if (url && /^https?:\\/\\//i.test(url)) {
      return origFetch.call(this, PROXY_BASE + encodeURIComponent(url), init);
    }
    return origFetch.apply(this, arguments);
  };

  // -- Intercept XMLHttpRequest --
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    if (url && typeof url === 'string') {
      var resolved = resolveUrl(url);
      if (resolved && (resolved.startsWith(PROXY_BASE) || /^https?:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?\\/proxy\\?url=/i.test(resolved))) {
        arguments[1] = resolved;
      } else 
      if (/^https?:\\/\\//i.test(resolved)) {
        arguments[1] = PROXY_BASE + encodeURIComponent(resolved);
      }
    }
    return origOpen.apply(this, arguments);
  };

  // -- Spoof iframe detection (using saved _realParent/_realTop above) --
  try { Object.defineProperty(window, 'top',    { get: function(){ return window; }, configurable: true }); } catch(e) {}
  try { Object.defineProperty(window, 'parent', { get: function(){ return window; }, configurable: true }); } catch(e) {}
  try { Object.defineProperty(window, 'frameElement', { get: function(){ return null; }, configurable: true }); } catch(e) {}

  // -- Block service workers --
  try {
    var fakeSW = { installing:null,waiting:null,active:null,scope:'/',updateViaCache:'imports',
      addEventListener:function(){},removeEventListener:function(){},
      update:function(){return Promise.resolve();},unregister:function(){return Promise.resolve(true);} };
    var fakeContainer = { register:function(){return Promise.resolve(fakeSW);},
      getRegistration:function(){return Promise.resolve(undefined);},
      getRegistrations:function(){return Promise.resolve([]);},
      ready:Promise.resolve(fakeSW),controller:null,
      addEventListener:function(){},removeEventListener:function(){},startMessages:function(){} };
    Object.defineProperty(navigator, 'serviceWorker', { get:function(){return fakeContainer;}, configurable:true });
  } catch(e) {}

  // -- Navigation API: intercepts ALL navigations (location.href=, assign, replace, clicks, forms) --
  var _realLocation = location; // save ref before any overrides
  try {
    if (ENABLE_LOCATION_SPOOF && window.navigation) {
      navigation.addEventListener('navigate', function(event) {
        var dest = event.destination && event.destination.url;
        if (!dest || !event.cancelable) return;
        try {
          var destUrl = new URL(dest);
          // Cross-origin navigation → route through proxy
          if (destUrl.origin !== location.origin) {
            event.preventDefault();
            _realLocation.href = PROXY_BASE + encodeURIComponent(dest);
            return;
          }
          // Same-origin but not our proxy routes → resolve against target and redirect through proxy
          var p = destUrl.pathname;
          if (p !== '/' && p !== '/proxy' && !p.startsWith('/proxy?') && p !== '/search' && !p.startsWith('/search?') && p !== '/favicon.ico') {
            event.preventDefault();
            var resolvedTarget = TARGET_ORIGIN + destUrl.pathname + destUrl.search + destUrl.hash;
            _updateFakeUrl(resolvedTarget);
            _realLocation.href = PROXY_BASE + encodeURIComponent(resolvedTarget);
            return;
          }
        } catch(ex) {}
      });
    }
  } catch(e) {}

  // -- beforeunload: last-resort detection of navigation away from proxy --
  try {
    if (ENABLE_LOCATION_SPOOF) window.addEventListener('beforeunload', function(e) {
      // Store the intended navigation target so parent can recover
      try { _realParent.postMessage({ type: 'beforeunload', origin: TARGET_ORIGIN }, '*'); } catch(ex) {}
    });
  } catch(e) {}

  // -- Fallback: intercept location.assign/replace for browsers without Navigation API --
  try {
    if (ENABLE_LOCATION_SPOOF) {
    var origLocAssign = Location.prototype.assign;
    var origLocReplace = Location.prototype.replace;
    Location.prototype.assign = function(url) {
      if (url && typeof url === 'string') {
        var resolved = resolveUrl(url);
        if (/^https?:\\/\\//i.test(resolved) && !resolved.startsWith(location.origin)) {
          return origLocAssign.call(this, PROXY_BASE + encodeURIComponent(resolved));
        }
      }
      return origLocAssign.call(this, url);
    };
    Location.prototype.replace = function(url) {
      if (url && typeof url === 'string') {
        var resolved = resolveUrl(url);
        if (/^https?:\\/\\//i.test(resolved) && !resolved.startsWith(location.origin)) {
          return origLocReplace.call(this, PROXY_BASE + encodeURIComponent(resolved));
        }
      }
      return origLocReplace.call(this, url);
    };
    }
  } catch(e) {}

  // Intercept window.open to route through proxy
  try {
    var origWindowOpen = window.open;
    window.open = function(url, name, features) {
      if (url && typeof url === 'string') {
        var resolved = resolveUrl(url);
        if (/^https?:\\/\\//i.test(resolved) && !resolved.startsWith(location.origin)) {
          return origWindowOpen.call(this, PROXY_BASE + encodeURIComponent(resolved), name, features);
        }
      }
      return origWindowOpen.apply(this, arguments);
    };
  } catch(e) {}

  // -- Safe history wrapper --
  // Uses _realParent (not window.parent which we spoofed) for postMessage
  var origPushState    = History.prototype.pushState;
  var origReplaceState = History.prototype.replaceState;

  function safeHistory(origFn, ctx, state, title, url) {
    if (url === undefined || url === null) {
      try { origFn.call(ctx, state, title); } catch(e) {}
      return;
    }
    var u = String(url);
    // Resolve relative URLs that the browser would resolve against the <base> tag
    if (u.startsWith('/')) u = TARGET_ORIGIN + u;
    else if (!/^https?:\\/\\//i.test(u) && !/^about:/i.test(u)) {
      // Path-relative or same-page — pass through (browser resolves against document URL)
      try { origFn.call(ctx, state, title, u); } catch(e) {}
      return;
    }
    // Cross-origin?
    if (/^https?:\\/\\//i.test(u) && !u.startsWith(location.origin)) {
      // Don't call native (would throw SecurityError) — update fake URL and notify parent
      _updateFakeUrl(u);
      try { _realParent.postMessage({ type: 'pushstate', url: u }, '*'); } catch(e) {}
    } else {
      _updateFakeUrl(u);
      try { origFn.call(ctx, state, title, u); } catch(e) {}
    }
  }

  var safePush    = function(s,t,u){ safeHistory(origPushState,    this, s, t, u); };
  var safeReplace = function(s,t,u){ safeHistory(origReplaceState, this, s, t, u); };

  // Override at BOTH prototype and instance level
  History.prototype.pushState    = safePush;
  History.prototype.replaceState = safeReplace;
  history.pushState    = safePush;
  history.replaceState = safeReplace;

  // Lock the prototype overrides with defineProperty
  try {
    Object.defineProperty(History.prototype, 'pushState',    { value: safePush,    writable: true, configurable: true });
    Object.defineProperty(History.prototype, 'replaceState', { value: safeReplace, writable: true, configurable: true });
  } catch(e) {}

  // -- MutationObserver: rewrite external iframes, remove manifests --
  function proxyUrl(u) {
    if (!u || u.startsWith(PROXY_BASE)) return u;
    var resolved = resolveUrl(u);
    if (/^https?:\\/\\//i.test(resolved) && !resolved.startsWith(location.origin)) {
      return PROXY_BASE + encodeURIComponent(resolved);
    }
    return u;
  }
  function rewriteCssUrls(css) {
    if (!css || typeof css !== 'string') return css;
    return css.replace(/url\\(\\s*(['"]?)([^)'"]+)\\1\\s*\\)/gi, function(match, quote, url) {
      if (!url || /^data:|^blob:/i.test(url) || url.indexOf('/proxy?url=') !== -1) return match;
      var resolved = resolveUrl(url);
      if (/^https?:\\/\\//i.test(resolved)) {
        return 'url(' + quote + PROXY_BASE + encodeURIComponent(resolved) + quote + ')';
      }
      return match;
    });
  }
  function rewriteNode(node) {
    if (node.nodeType !== 1) return;
    var tag = node.tagName;
    // gn-math fix: many game cover URLs are emitted as https://gn-math.dev/<id>.png,
    // but files actually live under the jsDelivr covers repository.
    if (tag === 'IMG' && /(^|\.)gn-math\.dev$/i.test(TARGET_ORIGIN.replace(/^https?:\/\//i, ''))) {
      var s = node.getAttribute('src') || '';
      var m = s.match(/^https?:\/\/gn-math\.dev\/([^\/\?#]+\.png)(?:[\?#].*)?$/i);
      if (m) {
        node.setAttribute('src', 'https://cdn.jsdelivr.net/gh/gn-math/covers@main/' + m[1]);
      }
    }
    if (tag === 'IFRAME' && node.src && /^https?:\\/\\//i.test(node.src) && !node.src.startsWith(location.origin)) {
      node.src = proxyUrl(node.src);
    }
    if (tag === 'FORM' && node.action && /^https?:\\/\\//i.test(node.action) && !node.action.startsWith(location.origin)) {
      node.action = proxyUrl(node.action);
    }
    if (tag === 'LINK' && (node.getAttribute('rel')||'').toLowerCase() === 'manifest') node.remove();
    // Rewrite dynamically added <style> elements to proxy font/image URLs in CSS
    if (tag === 'STYLE' && node.textContent) {
      node.textContent = rewriteCssUrls(node.textContent);
    }
    // Rewrite script src and link href that are still relative or point to target origin
    if (tag === 'SCRIPT' || tag === 'LINK') {
      var attr = tag === 'SCRIPT' ? 'src' : 'href';
      var val = node.getAttribute(attr);
      if (val && !/^data:|^blob:|^javascript:/i.test(val)) {
        var resolved = resolveUrl(val);
        if (resolved !== val && /^https?:\\/\\//i.test(resolved)) {
          node.setAttribute(attr, resolved);
        }
      }
      // Route stylesheet links through proxy for CSS url() font rewriting
      if (tag === 'LINK' && /^stylesheet$/i.test(node.getAttribute('rel') || '') && /(\.|^)discord\.com$/i.test(TARGET_ORIGIN)) {
        var lhref = node.getAttribute('href');
        if (lhref && /^https?:\\/\\//i.test(lhref) && lhref.indexOf('/proxy?url=') === -1) {
          node.setAttribute('href', PROXY_BASE + encodeURIComponent(lhref));
        }
      }
    }
  }

  // Patch createElement for dynamically created iframes
  var origCreateElement = document.createElement.bind(document);
  document.createElement = function(tagName) {
    var el = origCreateElement.apply(document, arguments);
    if (tagName && tagName.toLowerCase() === 'iframe') {
      try {
        var desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
        Object.defineProperty(el, 'src', {
          get: function(){ return desc && desc.get ? desc.get.call(el) : el.getAttribute('src'); },
          set: function(v) {
            if (v && /^https?:\\/\\//i.test(v) && !v.startsWith(location.origin) && !v.startsWith(PROXY_BASE)) {
              v = PROXY_BASE + encodeURIComponent(v);
            }
            if (desc && desc.set) desc.set.call(el, v); else el.setAttribute('src', v);
          },
          configurable: true
        });
      } catch(e) {}
    }
    return el;
  };

  // -- Intercept setAttribute to resolve relative URLs --
  var origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    if (value && typeof value === 'string') {
      var n = name.toLowerCase();
      if ((n === 'src' || n === 'href' || n === 'action' || n === 'poster') && !/^https?:\\/\\//i.test(value) && !/^data:|^blob:|^javascript:|^#|^about:/i.test(value)) {
        value = resolveUrl(value);
      }
    }
    return origSetAttribute.call(this, name, value);
  };

  // -- Intercept script.src and link.href property setters --
  try {
    var sSrcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    if (sSrcDesc && sSrcDesc.set) {
      Object.defineProperty(HTMLScriptElement.prototype, 'src', {
        get: sSrcDesc.get,
        set: function(v) {
          if (v && typeof v === 'string' && !/^https?:\\/\\//i.test(v) && !/^data:|^blob:|^javascript:/i.test(v)) {
            v = resolveUrl(v);
          }
          sSrcDesc.set.call(this, v);
        },
        configurable: true, enumerable: true
      });
    }
  } catch(e) {}
  try {
    var lHrefDesc = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, 'href');
    if (lHrefDesc && lHrefDesc.set) {
      Object.defineProperty(HTMLLinkElement.prototype, 'href', {
        get: lHrefDesc.get,
        set: function(v) {
          if (v && typeof v === 'string' && !/^https?:\\/\\//i.test(v) && !/^data:|^blob:|^javascript:/i.test(v)) {
            v = resolveUrl(v);
          }
          lHrefDesc.set.call(this, v);
        },
        configurable: true, enumerable: true
      });
    }
  } catch(e) {}

  // -- Intercept CSSStyleSheet.insertRule to rewrite font/image URLs --
  try {
    var origInsertRule = CSSStyleSheet.prototype.insertRule;
    CSSStyleSheet.prototype.insertRule = function(rule, index) {
      if (rule && typeof rule === 'string') rule = rewriteCssUrls(rule);
      return origInsertRule.call(this, rule, index);
    };
  } catch(e) {}

  // -- Intercept FontFace constructor to route fonts through proxy --
  try {
    if (window.FontFace) {
      var OrigFontFace = window.FontFace;
      window.FontFace = function(family, source, descriptors) {
        if (source && typeof source === 'string') source = rewriteCssUrls(source);
        return new OrigFontFace(family, source, descriptors);
      };
      window.FontFace.prototype = OrigFontFace.prototype;
    }
  } catch(e) {}

  // -- Rewrite HTML strings: route iframe/frame src through proxy BEFORE they hit the DOM --
  function rewriteHtmlString(html) {
    if (!html || typeof html !== 'string') return html;
    // Only process if it contains iframe/frame tags (performance optimization)
    if (!/(<iframe|<frame\\b)/i.test(html)) return html;
    return html.replace(/(<i?frame[^>]*\\ssrc\\s*=\\s*)(['"])(https?:\\/\\/[^'"]*?)\\2/gi, function(m, pre, q, url) {
      if (url.indexOf('/proxy?url=') !== -1) return m;
      return pre + q + PROXY_BASE + encodeURIComponent(url) + q;
    });
  }

  // Override innerHTML setter to rewrite iframe src before insertion
  try {
    var inHTMLDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (inHTMLDesc && inHTMLDesc.set) {
      Object.defineProperty(Element.prototype, 'innerHTML', {
        get: inHTMLDesc.get,
        set: function(v) { inHTMLDesc.set.call(this, rewriteHtmlString(v)); },
        configurable: true, enumerable: true
      });
    }
  } catch(e) {}

  // Override outerHTML setter
  try {
    var outHTMLDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'outerHTML');
    if (outHTMLDesc && outHTMLDesc.set) {
      Object.defineProperty(Element.prototype, 'outerHTML', {
        get: outHTMLDesc.get,
        set: function(v) { outHTMLDesc.set.call(this, rewriteHtmlString(v)); },
        configurable: true, enumerable: true
      });
    }
  } catch(e) {}

  // Override insertAdjacentHTML
  try {
    var origInsertAdj = Element.prototype.insertAdjacentHTML;
    Element.prototype.insertAdjacentHTML = function(pos, html) {
      return origInsertAdj.call(this, pos, rewriteHtmlString(html));
    };
  } catch(e) {}

  // Override document.write / writeln
  try {
    var origWrite = document.write.bind(document);
    var origWriteln = document.writeln.bind(document);
    document.write = function() {
      var args = Array.from(arguments).map(rewriteHtmlString);
      return origWrite.apply(document, args);
    };
    document.writeln = function() {
      var args = Array.from(arguments).map(rewriteHtmlString);
      return origWriteln.apply(document, args);
    };
  } catch(e) {}

  try {
    var mo = new MutationObserver(function(muts) {
      muts.forEach(function(m) { m.addedNodes.forEach(rewriteNode); });
    });
    mo.observe(document.documentElement || document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', function() {
      document.querySelectorAll('iframe[src]').forEach(rewriteNode);
      document.querySelectorAll('link[rel="manifest"]').forEach(function(n) { n.remove(); });
    });
  } catch(e) {}

  // -- Link click interception (uses _realParent for postMessage) --
  document.addEventListener('click', function(e) {
    var a = e.target.closest('a');
    if (a && a.href && /^https?:/.test(a.href)) {
      e.preventDefault();
      try { _realParent.postMessage({ type: 'navigate', url: a.href }, '*'); } catch(ex) {}
    }
  }, true);
})();
<\/script>`;

        // Also strip any existing <base> tags to avoid cross-origin resolution issues
        html = html.replace(/<base[^>]*>/gi, '');

        if (/<head[^>]*>/i.test(html)) {
          html = html.replace(/<head([^>]*)>/i, `<head$1>${interceptScript}`);
        } else {
          html = interceptScript + html;
        }

        // Append our proxy_origin cookie to any existing Set-Cookie headers
        const existing = res.getHeader('Set-Cookie') || [];
        const cookieArr = Array.isArray(existing) ? existing : [existing];
        cookieArr.push('proxy_origin=' + encodeURIComponent(targetOrigin) + '; path=/; SameSite=Lax');
        res.setHeader('Set-Cookie', cookieArr);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(html);
      });
      stream.on('error', () => {
        res.status(502).json({ error: 'Error reading response from target' });
      });
    } else if (contentType.includes('text/css') && /(\.|^)discord\.com$/i.test(parsed.hostname)) {
      // Rewrite CSS url() references to route through proxy for Discord font CORS.
      let cssChunks = [];
      let cssStream = proxyRes;
      const cssEnc = proxyRes.headers['content-encoding'];
      if (cssEnc === 'gzip') cssStream = proxyRes.pipe(zlib.createGunzip());
      else if (cssEnc === 'deflate') cssStream = proxyRes.pipe(zlib.createInflate());

      cssStream.on('data', chunk => cssChunks.push(chunk));
      cssStream.on('end', () => {
        let css = Buffer.concat(cssChunks).toString('utf-8');
        const cssDir = targetUrl.replace(/[?#].*$/, '').replace(/[^/]*$/, '');

        css = css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, function(match, quote, rawUrl) {
          var u = rawUrl.trim();
          if (!u || /^data:|^blob:/i.test(u)) return match;
          var resolved;
          if (/^https?:\/\//i.test(u)) resolved = u;
          else if (u.startsWith('//')) resolved = 'https:' + u;
          else if (u.startsWith('/')) resolved = parsed.origin + u;
          else resolved = cssDir + u;
          return 'url(' + quote + '/proxy?url=' + encodeURIComponent(resolved) + quote + ')';
        });

        css = css.replace(/@import\s+(['"])([^'"]+)\1/gi, function(match, quote, u) {
          if (!u || /^data:|^blob:/i.test(u)) return match;
          var resolved;
          if (/^https?:\/\//i.test(u)) resolved = u;
          else if (u.startsWith('//')) resolved = 'https:' + u;
          else if (u.startsWith('/')) resolved = parsed.origin + u;
          else resolved = cssDir + u;
          return '@import ' + quote + '/proxy?url=' + encodeURIComponent(resolved) + quote;
        });

        res.setHeader('Content-Type', contentType);
        res.send(css);
      });
      cssStream.on('error', () => {
        res.status(502).json({ error: 'Error reading CSS response' });
      });
    } else {
      // For non-HTML (images, JS, video, etc.) — pipe directly
      res.setHeader('Content-Type', contentType);
      if (proxyRes.headers['content-length']) {
        res.setHeader('Content-Length', proxyRes.headers['content-length']);
      }
      // Forward range/streaming headers
      if (proxyRes.headers['content-range']) res.setHeader('Content-Range', proxyRes.headers['content-range']);
      if (proxyRes.headers['accept-ranges']) res.setHeader('Accept-Ranges', proxyRes.headers['accept-ranges']);
      if (proxyRes.headers['cache-control']) res.setHeader('Cache-Control', proxyRes.headers['cache-control']);
      if (proxyRes.headers['etag']) res.setHeader('ETag', proxyRes.headers['etag']);
      // Use correct status code (206 for partial content)
      res.status(proxyRes.statusCode);
      // Decompress if needed
      const enc = proxyRes.headers['content-encoding'];
      if (enc === 'gzip') {
        res.removeHeader('Content-Length');
        proxyRes.pipe(zlib.createGunzip()).pipe(res);
      } else if (enc === 'deflate') {
        res.removeHeader('Content-Length');
        proxyRes.pipe(zlib.createInflate()).pipe(res);
      } else {
        proxyRes.pipe(res);
      }
    }
  });

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    res.status(504).json({ error: 'Request timed out' });
  });

  proxyReq.on('error', (err) => {
    res.status(502).json({ error: 'Could not reach the site: ' + err.message });
  });

  // Forward request body for POST/PUT/PATCH
  if (req.body && req.body.length > 0) {
    proxyReq.write(req.body);
  }
  proxyReq.end();
});

// Catch-all: redirect unmatched paths through the proxy.
// Uses Referer to extract the target origin, with cookie fallback.
app.all('*', (req, res) => {
  let targetOrigin = '';

  // Try Referer first
  const referer = req.headers['referer'] || '';
  const refMatch = referer.match(/\/proxy\?url=([^&]+)/);
  if (refMatch) {
    try { targetOrigin = new URL(decodeURIComponent(refMatch[1])).origin; } catch (e) {}
  }

  // Fallback: use cookie
  if (!targetOrigin) {
    const cookies = req.headers['cookie'] || '';
    const cm = cookies.match(/proxy_origin=([^;]+)/);
    if (cm) {
      try { targetOrigin = decodeURIComponent(cm[1]); } catch (e) {}
    }
  }

  if (!targetOrigin) {
    return res.status(404).json({ error: 'Not found' });
  }

  const fullUrl = targetOrigin + req.originalUrl;
  res.redirect(307, '/proxy?url=' + encodeURIComponent(fullUrl));
});

app.listen(PORT, () => {
  console.log(`Proxy server running at http://localhost:${PORT}`);
});
