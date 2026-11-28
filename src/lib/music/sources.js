// Müzik kaynakları: YouTube araması, link çözme (YouTube, Spotify, SoundCloud ve yt-dlp'nin desteklediği diğer siteler),
// otomatik oynatma için benzer şarkılar ve şarkı sözleri.
// Hız için YouTube araması/video bilgisi sayfadan okunur; okunamazsa yt-dlp yedek olarak kullanılır.
const tools = require('./tools');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const YT_HEADERS = { 'accept-language': 'tr-TR,tr;q=0.9,en;q=0.8', cookie: 'SOCS=CAI; CONSENT=YES+' };
const MAX_DURATION = 2 * 3600; // saniye
const PLAYLIST_LIMIT = 100;

// Aramalarda görülen videolar: seçilince tekrar sayfa açmaya gerek kalmasın
const known = new Map();
function remember(track) {
  known.delete(track.id);
  known.set(track.id, track);
  if (known.size > 500) known.delete(known.keys().next().value);
}

async function getText(url, { headers = {}, timeout = 8000 } = {}) {
  const res = await fetch(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// HTML içindeki "isim = {...}" JSON'unu süslü parantezleri sayarak çıkarır
function extractJson(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i);
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(start, j + 1)); } catch { return null; }
    }
  }
  return null;
}

// Nesne ağacında belirli anahtarın tüm değerlerini toplar (YouTube sayfa düzeni değişse de çalışsın diye)
function collect(obj, key, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const v of obj) collect(v, key, out);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === key) out.push(v);
    else collect(v, key, out);
  }
  return out;
}

const clock = (text) => {
  const parts = String(text || '').split(':').map(Number);
  return parts.length && parts.every((n) => Number.isFinite(n)) ? parts.reduce((a, b) => a * 60 + b, 0) : null;
};

function ytTrack({ id, title, duration, author, live = false }) {
  return {
    source: 'youtube', id, ytId: id, title: title || 'Bilinmeyen video', url: `https://www.youtube.com/watch?v=${id}`,
    duration: duration || null, author: author || null, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, live,
  };
}

// yt-dlp çıktısındaki bir kaydı şarkıya çevirir
function fromInfo(e) {
  const ie = `${e.ie_key || e.extractor_key || e.extractor || ''}`;
  if (/youtube/i.test(ie) && /^[\w-]{11}$/.test(e.id || '')) {
    return ytTrack({ id: e.id, title: e.title, duration: e.duration, author: e.channel || e.uploader, live: !!e.is_live });
  }
  const url = e.webpage_url || e.original_url || e.url;
  return {
    source: /soundcloud/i.test(ie) ? 'soundcloud' : 'diger', id: e.id || url, title: e.title || e.fulltitle || 'Bilinmeyen parça', url,
    duration: e.duration || null, author: e.uploader || e.artist || e.channel || null,
    thumbnail: e.thumbnail || e.thumbnails?.at(-1)?.url || null, live: !!e.is_live,
  };
}

// ---------- YouTube ----------
async function searchYouTube(query, { limit = 5, timeout = 8000, fallback = true } = {}) {
  const started = Date.now();
  // YouTube arada bir sonuçsuz sayfa döndürüyor: boş gelirse (vakit varsa) bir kez daha denenir
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const html = await getText(`https://www.youtube.com/results?hl=tr&gl=TR&sp=EgIQAQ%253D%253D&search_query=${encodeURIComponent(query)}`, { headers: YT_HEADERS, timeout });
      const list = collect(extractJson(html, 'var ytInitialData'), 'videoRenderer')
        .filter((v) => v.videoId && v.lengthText) // süresi olmayanlar canlı yayın
        .map((v) => ytTrack({
          id: v.videoId,
          title: v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText,
          duration: clock(v.lengthText.simpleText),
          author: v.ownerText?.runs?.[0]?.text,
        }));
      if (list.length) {
        list.forEach(remember);
        return list.slice(0, limit);
      }
    } catch (err) {
      if (attempt === 2 && fallback) console.warn('[müzik] YouTube araması sayfadan okunamadı, yt-dlp deneniyor:', err.message);
    }
    if (Date.now() - started > timeout / 2) break;
  }
  if (!fallback) return [];
  const data = await tools.info(`ytsearch${limit}:${query}`, { flat: true, limit });
  return (data.entries || []).filter((e) => e.id).map(fromInfo);
}

async function youtubeVideo(id) {
  if (known.has(id)) return { ...known.get(id) };
  try {
    const html = await getText(`https://www.youtube.com/watch?v=${id}&hl=tr&gl=TR`, { headers: YT_HEADERS });
    const d = extractJson(html, 'var ytInitialPlayerResponse')?.videoDetails;
    if (d?.videoId === id) {
      const duration = Number(d.lengthSeconds) || null;
      return ytTrack({ id, title: d.title, duration, author: d.author, live: !!d.isLive || (d.isLiveContent && !duration) });
    }
  } catch { /* aşağıdaki yollarla denenecek */ }
  // Bulut sunucularında izleme sayfası video bilgisini vermiyor: kimliğiyle aramak aynı videoyu süresiyle getirir
  const hit = (await searchYouTube(id, { limit: 20, fallback: false })).find((t) => t.id === id);
  if (hit) return { ...hit };
  try {
    const o = JSON.parse(await getText(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`));
    if (o.title) return ytTrack({ id, title: o.title, author: o.author_name });
  } catch { /* yt-dlp ile denenecek */ }
  return fromInfo(await tools.info(`https://www.youtube.com/watch?v=${id}`));
}

async function youtubePlaylist(list) {
  const url = `https://www.youtube.com/playlist?list=${list}`;
  const data = await tools.info(url, { flat: true, limit: PLAYLIST_LIMIT });
  const tracks = (data.entries || [])
    .filter((e) => e.id && !/^\[(private|deleted)/i.test(e.title || ''))
    .map((e) => fromInfo({ ...e, ie_key: 'Youtube' }));
  return { tracks, playlist: { title: data.title || 'YouTube listesi', url, total: data.playlist_count || tracks.length } };
}

// Linkten video kimliği / liste kimliği çıkarır. "watch?v=...&list=..." tek video sayılır, liste için /playlist linki gerekir.
function parseYouTube(input) {
  let u;
  try { u = new URL(input); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1, 12);
    return /^[\w-]{11}$/.test(id) ? { id } : null;
  }
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  const list = u.searchParams.get('list');
  if (u.pathname === '/playlist' && list) return { list };
  const id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/)?.[1];
  return id && /^[\w-]{11}$/.test(id) ? { id } : null;
}

// ---------- Spotify (ses Spotify'dan çalınamaz: şarkı adı alınır, çalma sırası gelince YouTube'da bulunur) ----------
const SPOTIFY_RE = /^(?:https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)(track|album|playlist)[/:]([A-Za-z0-9]+)/i;

function spotifyTrack(id, name, artists, ms) {
  const title = artists ? `${artists} - ${name}` : name;
  return {
    source: 'spotify', id, title, query: title, url: `https://open.spotify.com/track/${id}`,
    duration: ms ? Math.round(ms / 1000) : null, author: artists || null, thumbnail: null,
  };
}

async function spotify(type, id) {
  const html = await getText(`https://open.spotify.com/embed/${type}/${id}`);
  const raw = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s)?.[1];
  let entity = null;
  try { entity = raw && JSON.parse(raw)?.props?.pageProps?.state?.data?.entity; } catch { /* aşağıda hata verilir */ }
  if (!entity) throw new Error('Spotify linki okunamadı (gizli liste olabilir).');
  if (type === 'track') {
    return { tracks: [spotifyTrack(id, entity.name || entity.title, entity.artists?.map((a) => a.name).join(', '), entity.duration)], playlist: null };
  }
  const all = (entity.trackList || []).filter((t) => t.isPlayable !== false);
  const tracks = all.slice(0, PLAYLIST_LIMIT).map((t) => spotifyTrack(t.uri?.split(':').pop() || t.uid, t.title, t.subtitle, t.duration));
  return { tracks, playlist: { title: entity.name || entity.title || 'Spotify listesi', url: `https://open.spotify.com/${type}/${id}`, total: all.length } };
}

// Spotify şarkısını çalınabilir YouTube videosuna bağlar (süresi en yakın sonuç seçilir)
async function playable(track) {
  if (track.ytId || track.source !== 'spotify') return track;
  const results = await searchYouTube(track.query, { limit: 5 });
  if (!results.length) throw new Error('YouTube\'da karşılığı bulunamadı.');
  const best = track.duration
    ? results.reduce((a, b) => (Math.abs((b.duration || 0) - track.duration) < Math.abs((a.duration || 0) - track.duration) ? b : a))
    : results[0];
  Object.assign(track, { ytId: best.id, playUrl: best.url, thumbnail: track.thumbnail || best.thumbnail, duration: track.duration || best.duration });
  return track;
}

// ---------- Genel ----------
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s);

function usable(result) {
  const before = result.tracks.length;
  result.tracks = result.tracks.filter((t) => !t.live && !(t.duration > MAX_DURATION));
  if (!result.tracks.length) {
    throw new Error(before ? 'Canlı yayınlar ve 2 saatten uzun videolar çalınamıyor.' : 'Çalınabilecek bir şey bulunamadı.');
  }
  return result;
}

// Kullanıcının yazdığını (isim ya da link) şarkı listesine çevirir: { tracks, playlist }
async function resolve(input) {
  const q = input.trim();
  let sp = q.match(SPOTIFY_RE);
  if (!sp && /^https?:\/\/(spotify\.link|spoti\.fi)\//i.test(q)) {
    const res = await fetch(q, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    sp = res?.url.match(SPOTIFY_RE);
    if (!sp) throw new Error('Spotify kısa linki çözülemedi, tam linki yapıştır.');
  }
  if (sp) return usable(await spotify(sp[1].toLowerCase(), sp[2]));

  if (isUrl(q)) {
    const yt = parseYouTube(q);
    if (yt?.list) return usable(await youtubePlaylist(yt.list));
    if (yt?.id) return usable({ tracks: [await youtubeVideo(yt.id)], playlist: null });
    // SoundCloud ve diğer siteler
    const data = await tools.info(q, { limit: 50 });
    if (data.entries) {
      const tracks = data.entries.filter(Boolean).map(fromInfo);
      return usable({ tracks, playlist: { title: data.title || 'Liste', url: q, total: data.playlist_count || tracks.length } });
    }
    return usable({ tracks: [fromInfo(data)], playlist: null });
  }

  const results = await searchYouTube(q, { limit: 1 });
  if (!results.length) throw new Error(`"${q.slice(0, 80)}" için sonuç bulunamadı.`);
  return usable({ tracks: results, playlist: null });
}

// /cal yazarken çıkan öneriler (Discord 3 sn bekler, o yüzden hızlı vazgeçer)
const suggestCache = new Map();
async function suggest(query) {
  const key = query.toLowerCase();
  const hit = suggestCache.get(key);
  if (hit && Date.now() - hit.at < 120000) return hit.list;
  const list = await searchYouTube(query, { limit: 10, timeout: 2200, fallback: false });
  suggestCache.set(key, { at: Date.now(), list });
  if (suggestCache.size > 200) suggestCache.delete(suggestCache.keys().next().value);
  return list;
}

// Otomatik keşfet: YouTube'un o şarkı için hazırladığı "mix" listesinden benzer şarkılar (önce sayfadan, olmazsa yt-dlp)
async function related(track) {
  let id = track.ytId;
  if (!id) {
    await playable(track).catch(() => {});
    id = track.ytId || (await searchYouTube(cleanTitle(track.title), { limit: 1 }))[0]?.id;
  }
  if (!id) return [];
  const ok = (t) => t.id !== id && !(t.duration > MAX_DURATION);
  try {
    const html = await getText(`https://www.youtube.com/watch?v=${id}&list=RD${id}&hl=tr&gl=TR`, { headers: YT_HEADERS });
    const list = collect(extractJson(html, 'var ytInitialData'), 'playlistPanelVideoRenderer')
      .filter((v) => v.videoId && v.lengthText)
      .map((v) => ytTrack({
        id: v.videoId,
        title: v.title?.simpleText || v.title?.runs?.map((r) => r.text).join(''),
        duration: clock(v.lengthText.simpleText),
        author: v.shortBylineText?.runs?.[0]?.text,
      }));
    if (list.length) {
      list.forEach(remember);
      return list.filter(ok);
    }
  } catch (err) {
    console.warn('[müzik] Benzer şarkılar sayfadan okunamadı, yt-dlp deneniyor:', err.message);
  }
  const data = await tools.info(`https://www.youtube.com/watch?v=${id}&list=RD${id}`, { flat: true, limit: 15 });
  return (data.entries || []).filter((e) => e.id).map((e) => fromInfo({ ...e, ie_key: 'Youtube' })).filter(ok);
}

// ---------- Şarkı sözleri (lrclib.net, ücretsiz ve anahtarsız) ----------
function cleanTitle(title) {
  return String(title || '')
    .replace(/[([【「].*?[)\]】」]/g, ' ')
    .replace(/\b(official|music|video|audio|lyrics?|clip|klip|hd|hq|4k|mv|visualizer)\b/gi, ' ')
    .replace(/(şarkı\s+)?sözleri?/gi, ' ')
    .replace(/\s(ft|feat|featuring)\.?\s.*$/i, ' ')
    .replace(/\|.*$/, ' ')
    .replace(/["“”]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function lyrics({ title, author, duration }) {
  const name = cleanTitle(title);
  const artist = String(author || '').replace(/\s*-\s*topic$/i, '').replace(/vevo$/i, '').trim();
  const q = name.includes(' - ') || !artist ? name : `${artist} ${name}`;
  const list = JSON.parse(await getText(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, { timeout: 8000 }));
  const found = list.slice(0, 6).filter((x) => x.plainLyrics && !x.instrumental);
  if (!found.length) return null;
  // İlk sonuçlar genelde doğrudur; süresi şarkıya uyan ilk sonuç tercih edilir
  const best = (duration && found.find((x) => Math.abs(x.duration - duration) <= 10)) || found[0];
  return { title: `${best.artistName} - ${best.trackName}`, text: best.plainLyrics };
}

module.exports = { resolve, searchYouTube, suggest, playable, related, lyrics, cleanTitle, MAX_DURATION };
