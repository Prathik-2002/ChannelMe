/* ChannelMe: a fast IPTV player for the iptv-org playlist.
 * No build step. hls.js is loaded from a CDN in index.html. */
(() => {
  'use strict';

  const PLAYLIST_URL = 'https://iptv-org.github.io/iptv/index.m3u';
  const API = 'https://iptv-org.github.io/api/';
  const START_TIMEOUT_MS = 15000;     // give up on a stream that does not start in this time
  const ZAP_DEBOUNCE_MS = 220;        // wait while the user is holding ↑/↓ before loading
  const NUM_ENTRY_MS = 2000;          // wait for more digits before jumping
  const AUTO_SKIP_SECONDS = 4;        // countdown before skipping a dead stream while zapping
  // Your Cloudflare Worker proxy (see proxy/README.md). Set it here to use it on every device,
  // or paste it in the player under Settings → Stream proxy.
  const DEFAULT_PROXY = 'https://channelme-proxy.acharyaprathik4.workers.dev';

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $('app'), list: $('list'), listItems: $('listItems'), listSpacer: $('listSpacer'), listEmpty: $('listEmpty'),
    search: $('search'), count: $('countLabel'), tabs: $('tabs'),
    fCategory: $('fCategory'), fCountry: $('fCountry'), fLanguage: $('fLanguage'), fHideBad: $('fHideBad'),
    player: $('player'), video: $('video'), splash: $('splash'), spinner: $('spinner'),
    errorBox: $('errorBox'), errorTitle: $('errorTitle'), errorText: $('errorText'), skipCountdown: $('skipCountdown'),
    osd: $('osd'), osdNum: $('osdNum'), osdLogo: $('osdLogo'), osdName: $('osdName'), osdMeta: $('osdMeta'),
    numEntry: $('numEntry'), toast: $('toast'), nowTitle: $('nowTitle'), livePill: $('livePill'),
    btnPlay: $('btnPlay'), btnPrev: $('btnPrev'), btnNext: $('btnNext'), btnLast: $('btnLast'),
    btnMute: $('btnMute'), volume: $('volume'), btnFav: $('btnFav'), btnAudio: $('btnAudio'), audioBadge: $('audioBadge'),
    btnSubs: $('btnSubs'), btnSettings: $('btnSettings'), btnPip: $('btnPip'), btnFull: $('btnFull'), menu: $('menu'),
    help: $('help'),
  };

  /* ---------------- Persistent state ---------------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('cm.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('cm.' + k, JSON.stringify(v)); } catch {} },
  };
  const favs = new Set(store.get('favs', []));
  let recents = store.get('recents', []);
  const bad = new Set(JSON.parse(sessionStorage.getItem('cm.bad') || '[]'));
  const saveBad = () => sessionStorage.setItem('cm.bad', JSON.stringify([...bad]));
  const prefs = Object.assign({ volume: 1, muted: false, aspect: 'fit', audioLang: '', hideBad: true, proxy: '' }, store.get('prefs', {}));
  const savePrefs = () => store.set('prefs', prefs);
  // ?proxy=https://… in the address sets the proxy once, then is removed from the address bar.
  const qp = new URLSearchParams(location.search);
  if (qp.has('proxy')) { prefs.proxy = qp.get('proxy').trim(); savePrefs(); qp.delete('proxy'); history.replaceState(null, '', location.pathname + (qp.toString() ? '?' + qp : '') + location.hash); }
  const proxyBase = () => (prefs.proxy || DEFAULT_PROXY).replace(/\/+$/, '');
  const needsProxy = new Set(store.get('needsProxy', []));
  const saveNeedsProxy = () => store.set('needsProxy', [...needsProxy].slice(-3000));

  /* ---------------- Data ---------------- */
  let channels = [];       // all parsed channels, playlist order
  let view = [];           // filtered list currently shown
  let tab = 'all';
  let current = null;      // channel playing
  let previous = null;     // for "last channel"
  const meta = { countries: new Map(), languages: new Map(), feedLangs: new Map(), mainFeed: new Map() };
  const pageIsHttps = location.protocol === 'https:';

  function parseM3U(text) {
    const out = [];
    const lines = text.split(/\r?\n/);
    let cur = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#EXTINF')) {
        cur = { attrs: {} };
        const attrRe = /([\w-]+)="([^"]*)"/g;
        let m, lastEnd = 0;
        while ((m = attrRe.exec(line))) { cur.attrs[m[1]] = m[2]; lastEnd = attrRe.lastIndex; }
        const rest = line.slice(lastEnd);
        const comma = rest.indexOf(',');
        cur.title = (comma >= 0 ? rest.slice(comma + 1) : rest).trim();
      } else if (line.startsWith('#EXTVLCOPT') && cur) {
        // Browsers cannot set referrer / user agent headers; the proxy sends them for us.
        const m = line.match(/^#EXTVLCOPT:http-(referrer|user-agent)=(.*)$/i);
        if (m) cur[m[1].toLowerCase() === 'referrer' ? 'referrer' : 'userAgent'] = m[2].trim();
        cur.needsHeaders = true;
      } else if (!line.startsWith('#') && cur) {
        cur.url = line;
        out.push(cur);
        cur = null;
      }
    }
    return out.map((c, i) => {
      let name = c.title;
      const tags = [];
      name = name.replace(/\[([^\]]+)\]/g, (_, t) => { tags.push(t); return ''; });
      let quality = '';
      name = name.replace(/\((\d{3,4}[pi])\)/i, (_, q) => { quality = q; return ''; }).replace(/\s+/g, ' ').trim();
      const tvgId = c.attrs['tvg-id'] || '';
      const chId = tvgId.split('@')[0];
      const cc = (chId.match(/\.([a-z]{2})$/i) || [])[1];
      const cats = (c.attrs['group-title'] || '').split(';').map(s => s.trim()).filter(s => s && s !== 'Undefined');
      return {
        num: i + 1,
        key: c.url,
        name: name || c.title || 'Unknown',
        logo: c.attrs['tvg-logo'] || '',
        tvgId, chId,
        country: cc ? cc.toUpperCase() : '',
        categories: cats,
        languages: [],
        quality, tags,
        url: c.url,
        http: c.url.startsWith('http:'),
        needsHeaders: !!(c.needsHeaders || c.attrs['http-referrer'] || c.attrs['http-user-agent']),
        referrer: c.referrer || c.attrs['http-referrer'] || '',
        userAgent: c.userAgent || c.attrs['http-user-agent'] || '',
        search: '',
      };
    });
  }

  const geo = (c) => c.tags.some(t => /geo/i.test(t));
  function blocked(c) { return (pageIsHttps && c.http && !proxyBase()) || bad.has(c.key) || geo(c); }
  function proxied(c) {
    let u = proxyBase() + '/?url=' + encodeURIComponent(c.url);
    if (c.referrer) u += '&ref=' + encodeURIComponent(c.referrer);
    if (c.userAgent) u += '&ua=' + encodeURIComponent(c.userAgent);
    return u;
  }

  async function loadPlaylist() {
    try {
      const res = await fetch(PLAYLIST_URL, { cache: 'default' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      channels = parseM3U(await res.text());
    } catch (e) {
      el.count.textContent = 'Could not load playlist';
      showError('Playlist failed to load', 'The iptv-org playlist could not be downloaded (' + e.message + '). Check your connection and reload.', false);
      return;
    }
    for (const c of channels) c.search = (c.name + ' ' + c.chId + ' ' + c.categories.join(' ')).toLowerCase();
    buildFilterOptions();
    applyFilters();
    // ?ch=123 opens channel 123 directly (shareable link); otherwise resume the last channel.
    const chParam = +new URLSearchParams(location.search).get('ch');
    const lastKey = store.get('last', null);
    const last = (chParam && channels[chParam - 1]) || channels.find(c => c.key === lastKey);
    if (last) { scrollToChannel(last); play(last, { auto: true }); }
    loadMetadata(); // enrich with country names and languages in the background
  }

  async function loadMetadata() {
    const get = (f) => fetch(API + f).then(r => r.ok ? r.json() : []).catch(() => []);
    const [countries, languages, feeds] = await Promise.all([get('countries.json'), get('languages.json'), get('feeds.json')]);
    for (const c of countries) meta.countries.set(c.code, c);
    for (const l of languages) meta.languages.set(l.code, l.name);
    for (const f of feeds) {
      const langs = f.languages || [];
      meta.feedLangs.set(f.channel + '@' + f.id, langs);
      if (f.is_main || !meta.mainFeed.has(f.channel)) meta.mainFeed.set(f.channel, langs);
    }
    for (const c of channels) {
      const langs = (c.tvgId.includes('@') && meta.feedLangs.get(c.tvgId)) || meta.mainFeed.get(c.chId) || [];
      c.languages = langs;
      const langNames = langs.map(l => meta.languages.get(l) || l).join(' ');
      c.search = (c.name + ' ' + c.chId + ' ' + c.categories.join(' ') + ' ' + countryName(c.country) + ' ' + langNames).toLowerCase();
    }
    buildFilterOptions();
    renderList(true);
    if (current) updateNowPlaying();
  }

  function countryName(cc) { const c = meta.countries.get(cc); return c ? c.name : cc; }
  function countryLabel(cc) { const c = meta.countries.get(cc); return c ? (c.flag ? c.flag + ' ' : '') + c.name : cc; }

  function buildFilterOptions() {
    const count = (fn) => { const m = new Map(); for (const c of channels) for (const v of fn(c)) m.set(v, (m.get(v) || 0) + 1); return m; };
    const fill = (sel, map, label, allText, sortKey = label) => {
      const keep = sel.value;
      const entries = [...map.entries()].map(([v, n]) => [v, label(v), n, sortKey(v)]).sort((a, b) => a[3].localeCompare(b[3]));
      sel.innerHTML = `<option value="">${allText}</option>` + entries.map(([v, l, n]) => `<option value="${esc(v)}">${esc(l)} (${n})</option>`).join('');
      sel.value = keep;
    };
    fill(el.fCategory, count(c => c.categories), v => v, 'All categories');
    fill(el.fCountry, count(c => c.country ? [c.country] : []), countryLabel, 'All countries', countryName);
    const langs = count(c => c.languages);
    if (langs.size) fill(el.fLanguage, langs, v => meta.languages.get(v) || v, 'All languages');
    else el.fLanguage.innerHTML = '<option value="">Languages loading…</option>';
  }

  /* ---------------- Filtering & virtual list ---------------- */
  let searchTimer;
  function applyFilters() {
    const q = el.search.value.trim().toLowerCase();
    const terms = q ? q.split(/\s+/) : [];
    const cat = el.fCategory.value, cc = el.fCountry.value, lang = el.fLanguage.value;
    const hide = el.fHideBad.checked;
    let src = channels;
    if (tab === 'fav') src = channels.filter(c => favs.has(c.key));
    if (tab === 'recent') { const by = new Map(channels.map(c => [c.key, c])); src = recents.map(k => by.get(k)).filter(Boolean); }
    view = src.filter(c =>
      (!cat || c.categories.includes(cat)) &&
      (!cc || c.country === cc) &&
      (!lang || c.languages.includes(lang)) &&
      (!hide || !blocked(c) || c === current) &&
      (!terms.length || terms.every(t => c.search.includes(t)))
    );
    const total = channels.length;
    const http = pageIsHttps && !proxyBase() ? channels.filter(c => c.http).length : 0;
    const geoN = channels.filter(geo).length;
    el.count.textContent = `${view.length.toLocaleString()} of ${total.toLocaleString()} channels` + (hide && http ? ` · ${http} http hidden` : '') + (hide && geoN ? ` · ${geoN} geo-blocked hidden` : '');
    el.listEmpty.hidden = view.length > 0;
    el.listSpacer.style.height = view.length * rowH() + 'px';
    renderList(true);
  }

  const rowH = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row')) || 60;
  let lastRange = '';
  function renderList(force) {
    const h = rowH();
    const top = el.list.scrollTop, height = el.list.clientHeight || 600;
    const start = Math.max(0, Math.floor(top / h) - 8);
    const end = Math.min(view.length, Math.ceil((top + height) / h) + 8);
    const sig = start + ':' + end + ':' + (current && current.key);
    if (!force && sig === lastRange) return;
    lastRange = sig;
    let html = '';
    for (let i = start; i < end; i++) {
      const c = view[i];
      const cls = 'row' + (c === current ? ' active' : '') + (blocked(c) ? ' bad' : '');
      const initials = esc(c.name.replace(/[^\p{L}\p{N} ]/gu, '').split(' ').filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?');
      const logo = c.logo ? `<img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${esc(c.logo)}" alt="" onerror="this.remove()">` : '';
      const bits = [];
      if (c.country) bits.push(esc(countryName(c.country)));
      if (c.categories.length) bits.push(esc(c.categories.join(', ')));
      const tags = (c.quality ? `<span class="tag">${esc(c.quality)}</span>` : '') +
        c.tags.map(t => `<span class="tag warn">${esc(t)}</span>`).join('') +
        (c.http && pageIsHttps ? '<span class="tag warn">http</span>' : '');
      html += `<div class="${cls}" data-i="${i}" style="top:${i * h}px">
        <span class="num">${c.num}</span><span class="thumb">${initials}${logo}</span>
        <div class="info"><div class="name">${esc(c.name)}</div><div class="meta">${tags}${bits.join(' · ')}</div></div>
        ${favs.has(c.key) ? '<span class="star">★</span>' : ''}</div>`;
    }
    el.listItems.innerHTML = html;
  }
  // thumbnails: show initials until the logo loads
  el.listItems.addEventListener('load', (e) => { if (e.target.tagName === 'IMG') e.target.parentNode.firstChild.textContent = ''; }, true);

  el.list.addEventListener('scroll', () => requestAnimationFrame(() => renderList(false)), { passive: true });
  window.addEventListener('resize', () => renderList(true));
  el.listItems.addEventListener('click', (e) => {
    const row = e.target.closest('.row'); if (!row) return;
    play(view[+row.dataset.i]);
    if (matchMedia('(max-width: 820px)').matches) el.app.classList.remove('show-list');
  });

  function scrollToChannel(c) {
    const i = view.indexOf(c); if (i < 0) return;
    const h = rowH(), top = i * h;
    if (top < el.list.scrollTop || top + h > el.list.scrollTop + el.list.clientHeight) el.list.scrollTop = top - el.list.clientHeight / 2 + h / 2;
  }

  el.search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { el.list.scrollTop = 0; applyFilters(); }, 120); });
  for (const s of [el.fCategory, el.fCountry, el.fLanguage]) s.addEventListener('change', () => { el.list.scrollTop = 0; applyFilters(); });
  el.fHideBad.checked = prefs.hideBad;
  el.fHideBad.addEventListener('change', () => { prefs.hideBad = el.fHideBad.checked; savePrefs(); applyFilters(); });
  el.tabs.addEventListener('click', (e) => {
    const b = e.target.closest('.tab'); if (!b) return;
    tab = b.dataset.tab;
    for (const t of el.tabs.children) t.classList.toggle('active', t === b);
    el.list.scrollTop = 0; applyFilters();
  });

  /* ---------------- Playback ---------------- */
  let hls = null;
  let loadTimer, startTimer, skipTimer, zapping = false, zapDir = 1, playToken = 0;

  const hlsConfig = {
    enableWorker: true,
    lowLatencyMode: true,
    startLevel: -1,
    capLevelToPlayerSize: true,
    startFragPrefetch: true,       // fetch the first segment while the manifest is parsed
    maxBufferLength: 20,
    backBufferLength: 15,
    abrEwmaDefaultEstimate: 2_000_000,
    testBandwidth: false,          // start right away instead of probing bandwidth
    manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 8000, maxLoadTimeMs: 10000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1000 } } },
  };

  function destroyHls() {
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
  }

  function play(c, opts = {}) {
    if (!c) return;
    if (current && current !== c) previous = current;
    current = c;
    store.set('last', c.key);
    recents = [c.key, ...recents.filter(k => k !== c.key)].slice(0, 50);
    store.set('recents', recents);
    updateNowPlaying();
    showOsd(c);
    renderList(true);
    scrollToChannel(c);
    hideError();
    clearTimeout(loadTimer);
    // While zapping quickly, only load the channel the user settles on.
    if (opts.zap) loadTimer = setTimeout(() => load(c), ZAP_DEBOUNCE_MS);
    else load(c);
  }

  function load(c, viaProxy) {
    const token = ++playToken;
    clearTimeout(startTimer); clearTimeout(skipTimer);
    destroyHls();
    el.splash.hidden = true;
    el.spinner.hidden = false;
    el.video.removeAttribute('src');
    resetTracksUi();

    const useProxy = !!proxyBase() && (viaProxy || needsProxy.has(c.key) || (pageIsHttps && c.http) || c.needsHeaders);
    const src = useProxy ? proxied(c) : c.url;
    if (pageIsHttps && c.http && !useProxy) {
      return fail(c, token, 'Blocked by the browser', 'This channel only has an insecure http:// stream, and browsers block those on secure (https) pages. Set up the stream proxy (Settings → Stream proxy) to play it here, or use “Copy URL for VLC”.');
    }

    startTimer = setTimeout(() => fail(c, token, 'Stream did not start', 'No video arrived within ' + START_TIMEOUT_MS / 1000 + ' seconds. The stream may be offline or overloaded.'), START_TIMEOUT_MS);

    const isHls = /\.m3u8(\?|$)/i.test(c.url) || !/\.(mp4|webm|mkv|ts|mp3|aac)(\?|$)/i.test(c.url);
    const native = el.video.canPlayType('application/vnd.apple.mpegurl');
    if (isHls && window.Hls && Hls.isSupported()) {
      hls = new Hls(hlsConfig);
      hls.on(Hls.Events.MANIFEST_PARSED, () => { if (token === playToken) { refreshTracks(); applyPreferredAudio(); startPlayback(); } });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => { if (token === playToken) { refreshTracks(); applyPreferredAudio(); } });
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, refreshTracks);
      hls.on(Hls.Events.LEVEL_SWITCHED, refreshTracks);
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, refreshTracks);
      let recovered = false;
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (token !== playToken || !d.fatal) return;
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
        // Blocked by CORS (or the network)? Try once more through the proxy and remember that this channel needs it.
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR && !useProxy && proxyBase()) {
          needsProxy.add(c.key); saveNeedsProxy();
          toast('Retrying through the proxy…');
          load(c, true); return;
        }
        fail(c, token, 'Stream unavailable', explain(d, c, useProxy));
      });
      hls.attachMedia(el.video);
      hls.loadSource(src);
    } else if (native || !isHls) {
      el.video.src = src;
      el.video.addEventListener('loadedmetadata', refreshTracks, { once: true });
      startPlayback();
    } else {
      return fail(c, token, 'Not supported', 'This browser cannot play HLS streams.');
    }
  }

  // Browsers block autoplay with sound until the user interacts; fall back to muted playback.
  function startPlayback() {
    el.video.play().catch((err) => {
      if (err && err.name === 'NotAllowedError' && !el.video.muted) {
        el.video.muted = true; syncMute();
        el.video.play().then(() => toast('Started muted. Press M or the speaker for sound'), () => {});
      }
    });
  }

  function explain(d, c, viaProxy) {
    const details = String(d.details || '');
    const code = d.response && d.response.code;
    if (viaProxy && code >= 452 && code <= 454) return { 452: 'The proxy refused this website (origin not allowed).', 453: 'The proxy could not read this stream address.', 454: 'The stream points to a private network address, so the proxy will not fetch it.' }[code];
    if (viaProxy && code >= 400 && code < 500 && code !== 403) return 'The TV server rejected the request (HTTP ' + code + '). The stream link has probably expired, changed, or only works in certain apps. Try “Copy URL for VLC”.';
    if (viaProxy && (!code || code >= 500)) return 'Even through the proxy the server did not answer' + (code ? ' (HTTP ' + code + ')' : '') + '. The stream is probably offline.';
    if (details.includes('manifestLoad') && (!code || code === 0)) {
      if (!proxyBase()) return 'The server refused the request from a web page (no CORS permission), or it is offline. Set up the free stream proxy (Settings → Stream proxy) to play channels like this, or use “Copy URL for VLC”.';
      return 'The server refused the request, or it is offline. Try “Copy URL for VLC”.';
    }
    if (code === 403 || c.tags.some(t => /geo/i.test(t))) return 'Access was denied (HTTP ' + (code || 403) + '). The channel is probably geo-blocked for your region.';
    if (code) return 'The server answered HTTP ' + code + ' (' + details + ').';
    return 'Playback failed (' + details + ').';
  }

  function fail(c, token, title, text) {
    if (token !== playToken) return;
    clearTimeout(startTimer);
    destroyHls();
    el.spinner.hidden = true;
    bad.add(c.key); saveBad();
    renderList(true);
    showError(title, text, true);
    // When zapping through the list, keep going in the same direction automatically.
    if (zapping) {
      let n = AUTO_SKIP_SECONDS;
      const tick = () => {
        if (token !== playToken) return;
        if (n <= 0) { el.skipCountdown.textContent = ''; step(zapDir, true); return; }
        el.skipCountdown.textContent = `Skipping to the ${zapDir > 0 ? 'next' : 'previous'} channel in ${n}s…`;
        n--; skipTimer = setTimeout(tick, 1000);
      };
      tick();
    }
  }

  function showError(title, text, actions) {
    el.errorTitle.textContent = title; el.errorText.textContent = text;
    el.errorBox.querySelector('.error-actions').hidden = !actions;
    el.skipCountdown.textContent = '';
    el.errorBox.hidden = false; el.splash.hidden = true; el.spinner.hidden = true;
  }
  function hideError() { el.errorBox.hidden = true; clearTimeout(skipTimer); }

  el.video.addEventListener('playing', () => {
    clearTimeout(startTimer);
    el.spinner.hidden = true; hideError();
    zapping = false;
    if (current && bad.delete(current.key)) { saveBad(); renderList(true); }
    el.livePill.hidden = false;
    refreshTracks();
    prefetchNeighbours();
  });
  el.video.addEventListener('waiting', () => { if (!el.errorBox.hidden) return; el.spinner.hidden = false; });
  el.video.addEventListener('play', syncPlayBtn);
  el.video.addEventListener('pause', syncPlayBtn);
  el.video.addEventListener('error', () => { if (!hls && current) fail(current, playToken, 'Stream unavailable', 'The browser could not play this stream format.'); });

  // Warm up the connection and manifest of the channels next to this one, so zapping is quicker.
  const warmed = new Set();
  function prefetchNeighbours() {
    const i = view.indexOf(current); if (i < 0) return;
    for (const c of [view[i + 1], view[i - 1]]) {
      if (!c || warmed.has(c.key) || blocked(c) || needsProxy.has(c.key) || c.http || c.needsHeaders) continue;
      warmed.add(c.key);
      fetch(c.url, { mode: 'cors', cache: 'default' }).catch(() => {});
    }
  }

  function step(dir, auto) {
    if (!view.length) return;
    zapping = true; zapDir = dir;
    let i = view.indexOf(current);
    for (let tries = 0; tries < view.length; tries++) {
      i = (i + dir + view.length) % view.length;
      const c = view[i];
      if (!blocked(c) || !el.fHideBad.checked) { play(c, { zap: !auto }); return; }
    }
  }

  function jumpToNumber(n) {
    const c = channels[n - 1];
    if (!c) return toast('No channel ' + n);
    if (!view.includes(c)) { tab = 'all'; for (const t of el.tabs.children) t.classList.toggle('active', t.dataset.tab === 'all'); el.search.value = ''; el.fCategory.value = el.fCountry.value = el.fLanguage.value = ''; applyFilters(); }
    play(c);
  }

  /* ---------------- Tracks: audio, subtitles, quality ---------------- */
  function audioTracks() {
    if (hls) return hls.audioTracks.map((t, i) => ({ id: i, label: trackLabel(t), lang: t.lang || '', active: i === hls.audioTrack }));
    const at = el.video.audioTracks;
    if (at) return [...at].map((t, i) => ({ id: i, label: t.label || langName(t.language) || 'Track ' + (i + 1), lang: t.language || '', active: t.enabled }));
    return [];
  }
  function subtitleTracks() {
    if (hls) return hls.subtitleTracks.map((t, i) => ({ id: i, label: trackLabel(t), active: i === hls.subtitleTrack && hls.subtitleDisplay }));
    return [...el.video.textTracks].filter(t => t.kind === 'subtitles' || t.kind === 'captions').map((t, i) => ({ id: i, label: t.label || langName(t.language) || 'Track ' + (i + 1), active: t.mode === 'showing' }));
  }
  function qualityLevels() {
    if (!hls) return [];
    return hls.levels.map((l, i) => ({ id: i, label: (l.height ? l.height + 'p' : 'Level ' + (i + 1)) + (l.bitrate ? ` · ${(l.bitrate / 1e6).toFixed(1)} Mbps` : '') }));
  }
  function trackLabel(t) {
    const ln = langName(t.lang);
    if (t.name && ln && !t.name.toLowerCase().includes(ln.toLowerCase())) return `${t.name} (${ln})`;
    return t.name || ln || 'Track ' + (t.id + 1);
  }
  const langNames = typeof Intl !== 'undefined' && Intl.DisplayNames ? new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }) : null;
  function langName(code) {
    if (!code) return '';
    try { return (langNames && langNames.of(code)) || meta.languages.get(code) || code; } catch { return meta.languages.get(code) || code; }
  }

  function setAudio(id) {
    const tracks = audioTracks(); const t = tracks[id]; if (!t) return;
    if (hls) hls.audioTrack = id;
    else if (el.video.audioTracks) [...el.video.audioTracks].forEach((x, i) => { x.enabled = i === id; });
    if (t.lang) { prefs.audioLang = t.lang; savePrefs(); }
    toast('Audio: ' + t.label);
    setTimeout(refreshTracks, 50);
  }
  // Remember the chosen audio language and use it on every channel that offers it (like VLC's preferred language).
  function applyPreferredAudio() {
    if (!prefs.audioLang) return;
    const tracks = audioTracks();
    const want = prefs.audioLang.toLowerCase().slice(0, 2);
    const t = tracks.find(t => t.lang && t.lang.toLowerCase().slice(0, 2) === want);
    if (t && !t.active) { if (hls) hls.audioTrack = t.id; else if (el.video.audioTracks) [...el.video.audioTracks].forEach((x, i) => { x.enabled = i === t.id; }); }
  }
  function setSubs(id) {
    if (hls) { if (id < 0) { hls.subtitleDisplay = false; hls.subtitleTrack = -1; } else { hls.subtitleTrack = id; hls.subtitleDisplay = true; } }
    else { const tt = [...el.video.textTracks].filter(t => t.kind === 'subtitles' || t.kind === 'captions'); tt.forEach((t, i) => { t.mode = i === id ? 'showing' : 'disabled'; }); }
    toast(id < 0 ? 'Subtitles off' : 'Subtitles: ' + (subtitleTracks()[id] || {}).label);
    setTimeout(refreshTracks, 50);
  }
  function setQuality(id) {
    if (!hls) return;
    hls.currentLevel = id; // -1 = auto
    toast('Quality: ' + (id < 0 ? 'Auto' : qualityLevels()[id].label));
    setTimeout(refreshTracks, 50);
  }
  const aspects = [['fit', 'Fit (original)'], ['fill', 'Fill / crop'], ['stretch', 'Stretch'], ['16x9', '16:9'], ['4x3', '4:3']];
  function setAspect(a) {
    prefs.aspect = a; savePrefs();
    el.player.className = el.player.className.replace(/\baspect-\S+/g, '').trim();
    if (a !== 'fit') el.player.classList.add('aspect-' + a);
    toast('Aspect ratio: ' + aspects.find(x => x[0] === a)[1]);
  }

  function resetTracksUi() { el.audioBadge.hidden = true; el.btnSubs.classList.remove('on'); el.livePill.hidden = true; if (!el.menu.hidden) renderMenu(); }
  function refreshTracks() {
    const a = audioTracks();
    el.audioBadge.hidden = a.length < 2;
    el.audioBadge.textContent = a.length;
    el.btnSubs.classList.toggle('on', subtitleTracks().some(t => t.active));
    if (!el.menu.hidden) renderMenu();
  }

  /* ---------------- Menu (VLC-style audio / subtitles / video) ---------------- */
  let menuKind = '';
  function openMenu(kind) {
    if (!el.menu.hidden && menuKind === kind) return closeMenu();
    menuKind = kind; el.menu.hidden = false; renderMenu();
  }
  function closeMenu() { el.menu.hidden = true; menuKind = ''; }
  function renderMenu() {
    const item = (label, active, action, hint = '') => `<button data-act="${action}"><span class="chk">${active ? '✓' : ''}</span>${esc(label)}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</button>`;
    let h = '';
    if (menuKind === 'audio') {
      const a = audioTracks();
      h += '<h4>Audio track</h4>';
      h += a.length ? a.map(t => item(t.label, t.active, 'audio:' + t.id, t.lang && t.lang.toUpperCase())).join('') : '<div class="none">This stream has a single audio track.</div>';
      if (prefs.audioLang) h += `<div class="info">Preferred language: <b>${esc(langName(prefs.audioLang))}</b> (picked automatically when a channel offers it)</div>` + item('Clear preferred language', false, 'audiopref:clear');
    } else if (menuKind === 'subs') {
      const s = subtitleTracks();
      h += '<h4>Subtitles</h4>' + item('Off', !s.some(t => t.active), 'subs:-1');
      h += s.length ? s.map(t => item(t.label, t.active, 'subs:' + t.id)).join('') : '<div class="none">No subtitle tracks in this stream.</div>';
    } else if (menuKind === 'settings') {
      const q = qualityLevels();
      h += '<h4>Quality</h4>';
      if (q.length > 1) {
        const auto = hls.autoLevelEnabled;
        const cur = hls.currentLevel >= 0 ? q[hls.currentLevel] : null;
        h += item('Auto', auto, 'quality:-1', auto && cur ? cur.label.split(' ·')[0] : '');
        h += q.map((l, i) => item(l.label, !auto && hls.currentLevel === i, 'quality:' + i)).join('');
      } else h += '<div class="none">Single quality.</div>';
      h += '<h4>Aspect ratio</h4>' + aspects.map(([k, l]) => item(l, prefs.aspect === k, 'aspect:' + k)).join('');
      if (current) {
        const v = el.video;
        h += '<h4>Stream info</h4><div class="info">';
        h += `<b>${esc(current.name)}</b> #${current.num}<br>`;
        if (v.videoWidth) h += `Video: ${v.videoWidth}×${v.videoHeight}<br>`;
        if (hls && hls.levels[hls.currentLevel]) { const l = hls.levels[hls.currentLevel]; h += `Codecs: ${esc([l.videoCodec, l.audioCodec].filter(Boolean).join(', ') || 'n/a')}<br>`; }
        if (hls && hls.bandwidthEstimate) h += `Bandwidth: ${(hls.bandwidthEstimate / 1e6).toFixed(1)} Mbps<br>`;
        if (current.languages.length) h += `Languages: ${esc(current.languages.map(langName).join(', '))}<br>`;
        h += `URL: ${esc(current.url)}</div>`;
        h += item('Copy stream URL', false, 'copy');
        h += item('Download .m3u for VLC', false, 'm3u');
      }
      h += '<h4>Stream proxy</h4>';
      h += proxyBase()
        ? `<div class="info">On: <b>${esc(proxyBase())}</b><br>Blocked and http:// channels play through it.</div>` + item('Change proxy URL', false, 'proxy:set') + (prefs.proxy ? item('Turn proxy off', false, 'proxy:off') : '')
        : '<div class="info">Off. Add your free Cloudflare Worker to play channels that say “no CORS permission” and http:// channels.</div>' + item('Set proxy URL', false, 'proxy:set');
    }
    el.menu.innerHTML = h;
  }
  el.menu.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const [k, v] = b.dataset.act.split(':');
    if (k === 'audio') setAudio(+v);
    else if (k === 'audiopref') { prefs.audioLang = ''; savePrefs(); renderMenu(); }
    else if (k === 'subs') setSubs(+v);
    else if (k === 'quality') setQuality(+v);
    else if (k === 'aspect') { setAspect(v); renderMenu(); }
    else if (k === 'copy') copyUrl();
    else if (k === 'm3u') downloadM3u();
    else if (k === 'proxy') setProxy(v);
  });

  function cycle(kind) {
    if (kind === 'audio') { const a = audioTracks(); if (a.length < 2) return toast('Only one audio track'); const i = a.findIndex(t => t.active); setAudio((i + 1) % a.length); }
    if (kind === 'subs') { const s = subtitleTracks(); if (!s.length) return toast('No subtitles'); const i = s.findIndex(t => t.active); setSubs(i + 1 >= s.length ? -1 : i + 1); }
    if (kind === 'quality') { const q = qualityLevels(); if (q.length < 2) return toast('Single quality'); const i = hls.autoLevelEnabled ? -1 : hls.currentLevel; setQuality(i + 1 >= q.length ? -1 : i + 1); }
    if (kind === 'aspect') { const i = aspects.findIndex(a => a[0] === prefs.aspect); setAspect(aspects[(i + 1) % aspects.length][0]); }
  }

  function setProxy(action) {
    if (action === 'off') prefs.proxy = '';
    else {
      const v = window.prompt('Paste your Cloudflare Worker URL (for example https://channelme-proxy.yourname.workers.dev)', prefs.proxy || DEFAULT_PROXY);
      if (v == null) return;
      const t = v.trim();
      if (t && !/^https:\/\/[^\s]+$/i.test(t)) { toast('The proxy URL must start with https://'); return; }
      prefs.proxy = t;
    }
    savePrefs();
    // channels that failed only because of CORS / http deserve another try now
    if (proxyBase()) { bad.clear(); saveBad(); }
    toast(proxyBase() ? 'Proxy on' : 'Proxy off');
    applyFilters(); renderMenu();
    if (proxyBase()) fetch(proxyBase() + '/').then(r => r.ok ? null : Promise.reject()).catch(() => toast('Could not reach the proxy. Check the URL.'));
  }

  function copyUrl() {
    if (!current) return;
    navigator.clipboard.writeText(current.url).then(() => toast('Stream URL copied. In VLC: Media → Open Network Stream'), () => toast(current.url));
  }
  function downloadM3u() {
    if (!current) return;
    const blob = new Blob([`#EXTM3U\n#EXTINF:-1,${current.name}\n${current.url}\n`], { type: 'audio/x-mpegurl' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = current.name.replace(/[^\w.-]+/g, '_') + '.m3u'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /* ---------------- UI helpers ---------------- */
  function updateNowPlaying() {
    const c = current; if (!c) return;
    el.nowTitle.textContent = `${c.num}  ·  ${c.name}`;
    document.title = c.name + ' · ChannelMe';
    el.btnFav.classList.toggle('on', favs.has(c.key));
    el.btnLast.disabled = !previous;
  }
  let osdTimer;
  function showOsd(c) {
    el.osdNum.textContent = c.num;
    el.osdName.textContent = c.name;
    el.osdMeta.textContent = [c.quality, c.country && countryName(c.country), c.categories.join(', ')].filter(Boolean).join(' · ');
    if (c.logo) el.osdLogo.src = c.logo; else el.osdLogo.removeAttribute('src');
    el.osd.hidden = false;
    clearTimeout(osdTimer); osdTimer = setTimeout(() => { el.osd.hidden = true; }, 3500);
    wake();
  }
  let toastTimer;
  function toast(t) { el.toast.textContent = t; el.toast.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2200); }

  let numBuf = '', numTimer;
  function numberKey(d) {
    numBuf = (numBuf + d).slice(-5);
    el.numEntry.textContent = numBuf; el.numEntry.hidden = false;
    clearTimeout(numTimer);
    numTimer = setTimeout(() => { el.numEntry.hidden = true; const n = +numBuf; numBuf = ''; if (n) jumpToNumber(n); }, NUM_ENTRY_MS);
  }

  function syncPlayBtn() { el.btnPlay.classList.toggle('paused', el.video.paused); }
  function togglePlay() {
    if (!current) { const c = view.find(c => !blocked(c)); if (c) play(c); return; }
    if (el.video.paused) el.video.play().catch(() => {}); else el.video.pause();
  }
  function setVolume(v) {
    v = Math.max(0, Math.min(1, v));
    el.video.volume = v; el.volume.value = v; prefs.volume = v;
    if (v > 0 && el.video.muted) el.video.muted = false;
    prefs.muted = el.video.muted; savePrefs(); syncMute();
  }
  function syncMute() { el.btnMute.classList.toggle('muted', el.video.muted || el.video.volume === 0); }
  function toggleMute() { el.video.muted = !el.video.muted; prefs.muted = el.video.muted; savePrefs(); syncMute(); toast(el.video.muted ? 'Muted' : 'Sound on'); }
  function toggleFav() {
    if (!current) return;
    if (favs.has(current.key)) favs.delete(current.key); else favs.add(current.key);
    store.set('favs', [...favs]);
    toast(favs.has(current.key) ? 'Added to favorites' : 'Removed from favorites');
    updateNowPlaying(); if (tab === 'fav') applyFilters(); else renderList(true);
  }
  function toggleFull() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
    const req = el.player.requestFullscreen || el.player.webkitRequestFullscreen;
    if (req) {
      const r = req.call(el.player);
      // On phones, turn to landscape for a proper TV view.
      const lock = () => { try { const p = screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape'); if (p && p.catch) p.catch(() => {}); } catch {} };
      if (r && r.then) r.then(lock, () => {}); else lock();
    } else if (el.video.webkitEnterFullscreen) {
      el.video.webkitEnterFullscreen(); // iPhone Safari only allows the video itself to go full screen
    } else toast('Full screen is not available in this browser');
  }
  const syncFull = () => { const on = !!(document.fullscreenElement || document.webkitFullscreenElement); el.btnFull.classList.toggle('on', on); el.btnFull.title = on ? 'Exit full screen (F)' : 'Full screen (F)'; };
  document.addEventListener('fullscreenchange', syncFull);
  document.addEventListener('webkitfullscreenchange', syncFull);
  async function togglePip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (el.video.requestPictureInPicture) await el.video.requestPictureInPicture();
      else if (el.video.webkitSetPresentationMode) el.video.webkitSetPresentationMode('picture-in-picture');
    } catch { toast('Picture in picture is not available yet'); }
  }
  function toggleSidebar() {
    if (matchMedia('(max-width: 820px)').matches) el.app.classList.toggle('show-list');
    else el.app.classList.toggle('collapsed');
    setTimeout(() => renderList(true), 50);
  }

  // auto-hide controls
  let idleTimer;
  function wake() {
    el.player.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!el.video.paused && el.menu.hidden) el.player.classList.add('idle'); }, 3000);
  }
  el.player.addEventListener('mousemove', wake);
  el.player.addEventListener('touchstart', wake, { passive: true });
  el.video.addEventListener('click', () => { if (!el.menu.hidden) closeMenu(); else togglePlay(); });
  el.video.addEventListener('dblclick', toggleFull);

  /* ---------------- Wiring ---------------- */
  el.btnPlay.onclick = togglePlay;
  el.btnPrev.onclick = () => step(-1);
  el.btnNext.onclick = () => step(1);
  el.btnLast.onclick = () => previous && play(previous);
  el.btnMute.onclick = toggleMute;
  el.volume.oninput = () => setVolume(+el.volume.value);
  el.btnFav.onclick = toggleFav;
  el.btnAudio.onclick = () => openMenu('audio');
  el.btnSubs.onclick = () => openMenu('subs');
  el.btnSettings.onclick = () => openMenu('settings');
  el.btnPip.onclick = togglePip;
  el.btnFull.onclick = toggleFull;
  $('openSidebar').onclick = toggleSidebar;
  $('closeSidebar').onclick = toggleSidebar;
  $('btnRetry').onclick = () => { if (current) { bad.delete(current.key); saveBad(); zapping = false; hideError(); load(current); } };
  $('btnSkip').onclick = () => step(zapDir || 1, true);
  $('btnCopyUrl').onclick = copyUrl;
  $('btnHelpClose').onclick = () => { el.help.hidden = true; };
  document.addEventListener('click', (e) => { if (!el.menu.hidden && !el.menu.contains(e.target) && !e.target.closest('#btnAudio,#btnSubs,#btnSettings')) closeMenu(); });

  document.addEventListener('keydown', (e) => {
    const inField = e.target.matches('input[type=search], input[type=text], select');
    if (e.key === 'Escape') {
      if (!el.help.hidden) el.help.hidden = true;
      else if (!el.menu.hidden) closeMenu();
      else if (inField) e.target.blur();
      return;
    }
    if (inField) {
      if (e.target === el.search && (e.key === 'ArrowDown' || e.key === 'Enter')) {
        e.preventDefault(); const c = view.find(c => !blocked(c)) || view[0]; if (c) play(c); el.search.blur();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (/^[0-9]$/.test(k)) { numberKey(k); return; }
    const map = {
      ArrowUp: () => step(-1), PageUp: () => step(-1), ArrowDown: () => step(1), PageDown: () => step(1),
      ArrowLeft: () => { setVolume(el.video.volume - 0.05); toast('Volume ' + Math.round(el.video.volume * 100) + '%'); },
      ArrowRight: () => { setVolume(el.video.volume + 0.05); toast('Volume ' + Math.round(el.video.volume * 100) + '%'); },
      ' ': togglePlay, k: togglePlay, m: toggleMute, f: toggleFull, p: togglePip, s: toggleFav,
      a: () => cycle('audio'), v: () => cycle('subs'), q: () => cycle('quality'), r: () => cycle('aspect'),
      i: () => openMenu('settings'), l: toggleSidebar, '/': () => { if (el.app.classList.contains('collapsed')) toggleSidebar(); el.search.focus(); el.search.select(); },
      '?': () => { el.help.hidden = !el.help.hidden; },
      Backspace: () => previous && play(previous),
      Enter: () => { if (numBuf) { clearTimeout(numTimer); el.numEntry.hidden = true; const n = +numBuf; numBuf = ''; jumpToNumber(n); } },
    };
    const fn = map[k] || map[k.toLowerCase()];
    if (fn) { e.preventDefault(); fn(); wake(); }
  });

  // Media session: hardware media keys / headset buttons zap channels
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('nexttrack', () => step(1));
      navigator.mediaSession.setActionHandler('previoustrack', () => step(-1));
    } catch {}
  }

  function esc(s) { return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

  // initial state
  el.video.volume = prefs.volume; el.volume.value = prefs.volume; el.video.muted = prefs.muted; syncMute();
  if (prefs.aspect !== 'fit') el.player.classList.add('aspect-' + prefs.aspect);
  if (!document.pictureInPictureEnabled && !el.video.webkitSetPresentationMode) el.btnPip.hidden = true;
  el.osdLogo.onerror = () => el.osdLogo.removeAttribute('src');
  syncPlayBtn();
  loadPlaylist();
})();
