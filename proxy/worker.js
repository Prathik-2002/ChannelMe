/* ChannelMe stream proxy: a Cloudflare Worker.
 *
 * Lets the ChannelMe website play streams that browsers would otherwise block:
 *  - servers that send no CORS headers,
 *  - insecure http:// streams (the worker is https),
 *  - streams that need a Referer or User-Agent header (VLC-style).
 *
 * Usage:  https://<your-worker>.workers.dev/?url=<encoded stream url>[&ref=<referer>][&ua=<user agent>]
 * HLS playlists are rewritten so every segment, key and sub-playlist also goes through the proxy.
 *
 * Only pages from ALLOWED_ORIGINS may use it, so other sites cannot borrow your worker.
 * Set ALLOWED_ORIGINS as a Worker variable (comma separated) to change the list.
 */
const DEFAULT_ALLOWED_ORIGINS = [
  'https://prathik-2002.github.io',
  'https://raw.githack.com',
];
const DEFAULT_UA = 'VLC/3.0.21 LibVLC/3.0.21';

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env && env.ALLOWED_ORIGINS ? String(env.ALLOWED_ORIGINS).split(',') : DEFAULT_ALLOWED_ORIGINS).map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.includes('*') || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

    const cors = {
      'Access-Control-Allow-Origin': originOk ? origin || '*' : allowed[0] || '',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Content-Type',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Accept-Ranges',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const self = new URL(request.url);
    const target = self.searchParams.get('url');
    if (!target) return new Response('ChannelMe proxy is running.', { status: 200, headers: { ...cors, 'Content-Type': 'text/plain' } });
    if (!originOk) return new Response('ChannelMe proxy: ' + 'Origin not allowed', { status: 452, headers: cors });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('ChannelMe proxy: ' + 'Method not allowed', { status: 405, headers: cors });

    let targetUrl;
    try { targetUrl = new URL(target); } catch { return new Response('ChannelMe proxy: ' + 'Bad url', { status: 453, headers: cors }); }
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') return new Response('ChannelMe proxy: ' + 'Only http and https', { status: 453, headers: cors });
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[?::1)/.test(targetUrl.hostname)) return new Response('ChannelMe proxy: ' + 'Private address', { status: 454, headers: cors });

    const ref = self.searchParams.get('ref') || '';
    const ua = self.searchParams.get('ua') || DEFAULT_UA;
    const headers = new Headers({ 'User-Agent': ua, Accept: '*/*' });
    if (ref) { headers.set('Referer', ref); try { headers.set('Origin', new URL(ref).origin); } catch {} }
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);

    // Cloudflare Workers may not fetch bare IP addresses (many http:// IPTV streams use them).
    // sslip.io is a public DNS name that resolves "1-2-3-4.sslip.io" to 1.2.3.4, so we go through that.
    const fetchUrl = new URL(targetUrl.toString());
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(fetchUrl.hostname)) fetchUrl.hostname = fetchUrl.hostname.replace(/\./g, '-') + '.sslip.io';

    let upstream;
    try {
      upstream = await fetch(fetchUrl.toString(), { method: request.method, headers, redirect: 'follow' });
    } catch (e) {
      return new Response('ChannelMe proxy: ' + 'Upstream fetch failed: ' + e.message, { status: 502, headers: cors });
    }

    let finalUrl = upstream.url || fetchUrl.toString();
    finalUrl = finalUrl.replace(/\/\/(\d{1,3}(?:-\d{1,3}){3})\.sslip\.io/, (_, ip) => '//' + ip.replace(/-/g, '.'));
    const type = upstream.headers.get('Content-Type') || '';
    const looksLikePlaylist = /mpegurl/i.test(type) || /\.m3u8?($|\?)/i.test(new URL(finalUrl).pathname + new URL(finalUrl).search);

    const outHeaders = new Headers(cors);
    for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Cache-Control', 'Last-Modified', 'ETag']) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }

    if (looksLikePlaylist && request.method === 'GET' && upstream.ok) {
      const text = await upstream.text();
      if (text.trimStart().startsWith('#EXTM3U')) {
        const body = rewritePlaylist(text, finalUrl, self, ref, self.searchParams.get('ua'));
        outHeaders.set('Content-Type', 'application/vnd.apple.mpegurl');
        outHeaders.delete('Content-Length');
        outHeaders.set('Cache-Control', 'no-cache');
        return new Response(body, { status: 200, headers: outHeaders });
      }
      return new Response(text, { status: upstream.status, headers: outHeaders });
    }

    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  },
};

export function rewritePlaylist(text, baseUrl, self, ref, ua) {
  const wrap = (u) => {
    let abs;
    try { abs = new URL(u, baseUrl).toString(); } catch { return u; }
    if (abs.startsWith('data:')) return u;
    let out = self.origin + self.pathname + '?url=' + encodeURIComponent(abs);
    if (ref) out += '&ref=' + encodeURIComponent(ref);
    if (ua) out += '&ua=' + encodeURIComponent(ua);
    return out;
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
    return wrap(t);
  }).join('\n');
}
