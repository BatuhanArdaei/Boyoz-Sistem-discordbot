// Müzik oturumu: sunucu başına kuyruk, oynatıcı, ses bağlantısı ve "Şimdi çalıyor" paneli.
// Şarkılar önce data/muzik-cache klasörüne indirilir (sıradaki şarkı arka planda hazırlanır), sonra ffmpeg ile çalınır.
// Böylece şarkılar arasında boşluk olmaz; sarma, ses seviyesi ve efektler anında uygulanır.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const {
  createAudioPlayer, createAudioResource, getVoiceConnection, AudioPlayerStatus, NoSubscriberBehavior, StreamType, VoiceConnectionStatus,
} = require('@discordjs/voice');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const config = require('../../config');
const db = require('../db');
const voice = require('../voice');
const tools = require('./tools');
const sources = require('./sources');
const ui = require('./ui');
const { FILTERS, filterChain } = require('./effects');
const { base, fail } = require('../embeds');
const { isOwner } = require('../util');

const CACHE_DIR = path.join(config.root, 'data', 'muzik-cache');
const MAX_QUEUE = 500;
const sessions = new Map();
const logErr = (err) => console.error('[müzik]', err);

// ---------- İndirme önbelleği ----------
const files = new Map(); // anahtar -> dosya yolu
const pending = new Map(); // anahtar -> Promise<dosya yolu>

function cacheKey(track) {
  if (track.ytId) return `yt-${track.ytId}`;
  return `u-${crypto.createHash('sha1').update(track.playUrl || track.url).digest('hex').slice(0, 16)}`;
}

async function fetchFile(track, key) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  try {
    return await tools.download(track.playUrl || track.url, path.join(CACHE_DIR, key));
  } catch (err) {
    if (err.code !== 'BOT') throw err;
    // YouTube sunucuyu engelledi: aynı şarkıyı SoundCloud'da dene
    const file = await tools.download(`scsearch1:${sources.cleanTitle(track.title)}`, path.join(CACHE_DIR, `${key}-sc`))
      .catch(() => { throw err; });
    track.via = 'SoundCloud';
    return file;
  }
}

async function ensureFile(track) {
  await sources.playable(track);
  const key = cacheKey(track);
  const have = files.get(key);
  if (have && fs.existsSync(have)) return have;
  if (!pending.has(key)) {
    pending.set(key, fetchFile(track, key)
      .then(async (file) => {
        files.set(key, file);
        if (!track.duration) track.duration = await tools.probeDuration(file); // süre bilinmiyorsa dosyadan oku
        return file;
      })
      .finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

// Çalan + sıradaki iki şarkı dışındaki dosyaları siler
function prune() {
  const keep = new Set();
  for (const s of sessions.values()) {
    for (const t of [s.current, s.queue[0], s.queue[1], s.autoNext?.track]) if (t) keep.add(cacheKey(t));
  }
  for (const [key, file] of files) {
    if (keep.has(key) || pending.has(key)) continue;
    files.delete(key);
    fs.rm(file, { force: true }, () => {});
  }
}

// ---------- Yetki ----------
const humansIn = (channel) => (channel ? channel.members.filter((m) => !m.user.bot).size : 0);
const isPrivileged = (member) => isOwner(member.id) || member.permissions.has(PermissionFlagsBits.ManageGuild);

// DJ rolü ayarlı değilse herkes DJ'dir. Ayarlıysa: rol sahipleri, yöneticiler ve kanalda botla yalnız olan kişi.
function isDJ(member) {
  if (isPrivileged(member)) return true;
  const role = db.guild(member.guild.id).music.djRole;
  if (!role || member.roles.cache.has(role)) return true;
  const channel = member.guild.members.me?.voice.channel;
  return !!channel && member.voice.channelId === channel.id && humansIn(channel) === 1;
}

function djError(guild) {
  const role = db.guild(guild.id).music.djRole;
  return `🎧 Bunun için ${role ? `<@&${role}>` : 'DJ'} rolü gerekiyor (ya da kanalda benimle yalnız olmalısın).`;
}

// Kontrol komutları için ortak kontrol: { s } ya da { error }
function access(member, { dj = false, playing = true, sameChannel = true } = {}) {
  const s = sessions.get(member.guild.id);
  if (!s || (playing && !s.current)) return { error: 'Şu an çalan bir şey yok. `/cal` ile başlat! 🎶' };
  const botChannel = member.guild.members.me?.voice.channelId;
  if (sameChannel && botChannel && member.voice.channelId !== botChannel && !isPrivileged(member)) {
    return { error: `Bunun için benimle aynı ses kanalında (<#${botChannel}>) olmalısın.` };
  }
  if (dj && !isDJ(member)) return { error: djError(member.guild) };
  return { s };
}

// Kişinin ses kanalına girip çalabilir miyim? Hata metni ya da null döner.
function joinCheck(member) {
  const vc = member.voice.channel;
  if (!vc) return 'Önce bir ses kanalına gir. 🎧';
  const me = member.guild.members.me;
  const botChannel = me.voice.channel;
  if (sessions.has(member.guild.id) && botChannel && botChannel.id !== vc.id && humansIn(botChannel) > 0 && !isPrivileged(member)) {
    return `Şu an ${botChannel} kanalında müzik çalıyorum. Oraya gel ya da bitmesini bekle.`;
  }
  const perms = vc.permissionsFor(me);
  if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) return `${vc} kanalına girme iznim yok.`;
  if (!perms.has(PermissionFlagsBits.Speak)) return `${vc} kanalında konuşma iznim yok.`;
  if (botChannel?.id !== vc.id && vc.full && !perms.has(PermissionFlagsBits.MoveMembers)) return `${vc} kanalı dolu.`;
  return null;
}

// ---------- Yasaklı sanatçılar ----------
const TR_CHARS = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
// "AHMET KAYA", "Ahmet Kaya - Topic", "ahmet-kaya" hepsi " ahmet kaya " olur
const norm = (s) => ` ${String(s || '').toLocaleLowerCase('tr').replace(/[çğıöşüâîû]/g, (c) => TR_CHARS[c])
  .normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;
const sameName = (a, b) => norm(a) === norm(b);

// Şarkı yasaklı bir sanatçıya aitse sanatçının adını döner (şarkı adı, kanal/sanatçı ve Spotify bilgisine bakılır)
function banned(guildId, track) {
  const list = db.guild(guildId).music.banned;
  if (!list.length || !track) return null;
  const text = norm(`${track.title} ${track.author || ''} ${track.query || ''}`);
  const channelWords = norm(track.author).trim().split(' ');
  return list.find((name) => {
    const n = norm(name);
    const c = n.replace(/ /g, '');
    if (!n.trim()) return false;
    // Tam kelime olarak geçiyorsa ("Ahmet Kayalı" sayılmaz) ya da kanal adı bitişik yazılmışsa ("AhmetKayaOfficial")
    return text.includes(n) || (c.length >= 6 && channelWords.some((w) => w.startsWith(c)));
  }) || null;
}

// Favori/geçmiş için şarkının kalıcı kopyası
function plain(t) {
  const out = {};
  for (const k of ['source', 'id', 'ytId', 'playUrl', 'title', 'url', 'duration', 'author', 'thumbnail', 'query']) if (t[k] != null) out[k] = t[k];
  return out;
}

// Müzik bitince bot 7/24 kanalına döner (ayarlıysa), yoksa sesten çıkar
function restoreVoice(guild) {
  const channelId = db.guild(guild.id).voice.channelId;
  if (channelId && guild.channels.cache.has(channelId)) {
    voice.join(guild, channelId).catch((err) => console.warn('[müzik] 7/24 kanalına dönülemedi:', err.message));
    return;
  }
  const conn = getVoiceConnection(guild.id);
  if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
}

class Session {
  constructor(guild) {
    this.guild = guild;
    this.queue = [];
    this.current = null;
    this.last = null;
    this.loop = 'kapali'; // kapali | sarki | kuyruk
    this.filter = 'kapali';
    this.autoplay = db.guild(guild.id).music.autoplay; // otomatik keşfet
    this.autoNext = null; // { seed, promise, track }: kuyruk boşken önceden seçilen benzer şarkı
    this.volume = db.guild(guild.id).music.volume;
    this.textChannelId = null;
    this.votes = new Set();
    this.token = 0; // her şarkı değişiminde artar; eski işlemler sonuçlarını bırakır
    this.failures = 0;
    this.offset = 0;
    this.resourceSpeed = 1;
    this.pendingSeek = null;
    this.resource = null;
    this.ffmpeg = null;
    this.loading = false;
    this.advancing = false;
    this.paused = false; // oynatıcı o an "yükleniyor" olsa bile kullanıcının isteği burada tutulur
    this.ended = false;
    this.panel = null;
    this.panelTrack = null;
    this.panelQueue = Promise.resolve();
    this.timers = {};
    this.conn = null;
    this.subscription = null;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.player.on('stateChange', (o, n) => this.onPlayerState(o, n));
    this.player.on('error', (err) => console.warn('[müzik] Oynatıcı hatası:', err.message));
    this.onConnState = (o, n) => {
      if (n.status === VoiceConnectionStatus.Destroyed) this.destroy({ reason: '🔌 Ses bağlantım koptu, müziği durdurdum.', connection: 'none' });
    };
  }

  get settings() { return db.guild(this.guild.id).music; }
  idleMinutes() { return this.settings.idleMinutes; }
  isPaused() { return this.paused; }
  isLoading() { return !!this.current && this.loading; }
  speed() { return FILTERS[this.filter].speed; }

  // Şarkının kaçıncı saniyesindeyiz
  position() {
    if (this.pendingSeek != null) return this.pendingSeek;
    if (!this.resource) return this.offset;
    return this.offset + (this.resource.playbackDuration / 1000) * this.resourceSpeed;
  }

  // Çalan şarkının bitmesine kalan gerçek süre (sn)
  timeLeft() {
    const d = this.current?.duration;
    return d ? Math.max(0, (d - this.position()) / this.speed()) : null;
  }

  // Kuyruktaki n. şarkının başlamasına kalan süre
  etaFor(position) {
    const left = this.timeLeft();
    const before = this.queue.slice(0, position - 1);
    if (left == null || before.some((t) => !t.duration)) return null;
    return left + before.reduce((a, t) => a + t.duration / this.speed(), 0);
  }

  async connect(channel) {
    const conn = await voice.join(this.guild, channel.id, { selfMute: false, music: true });
    if (this.ended) return;
    if (this.conn !== conn) {
      this.conn?.off('stateChange', this.onConnState);
      this.conn = conn;
      conn.on('stateChange', this.onConnState);
    }
    this.subscription = conn.subscribe(this.player);
    if (channel.type === ChannelType.GuildStageVoice) {
      const me = this.guild.members.me;
      await me.voice.setSuppressed(false).catch(() => me.voice.setRequestToSpeak(true).catch(() => {}));
    }
    this.checkIdle();
  }

  // mode: sona | basa (sıradaki olur) | hemen (çalanı geçer)
  add(tracks, mode = 'sona') {
    const list = tracks.slice(0, Math.max(0, MAX_QUEUE - this.queue.length));
    let position = 1;
    if (mode === 'sona') {
      this.queue.push(...list);
      position = this.queue.length - list.length + 1;
    } else this.queue.unshift(...list);
    const idle = !this.current && !this.advancing;
    if (list.length) {
      if (idle) this.advance().catch(logErr);
      else if (mode === 'hemen') this.skip();
      else {
        this.preload();
        this.refreshPanel();
      }
    }
    return { position, started: idle || mode === 'hemen', count: list.length };
  }

  // Sıradaki şarkıya geçer (döngü ve otomatik oynatmaya göre)
  async advance({ skipped = false, failed = false } = {}) {
    const prev = this.current;
    this.current = null;
    this.loading = false;
    this.votes.clear();
    this.pendingSeek = null;
    if (prev) this.last = prev;
    if (prev && !failed) {
      if (this.loop === 'sarki' && !skipped) return this.start(prev);
      if (this.loop === 'kuyruk') this.queue.push(prev);
    }
    let next = this.queue.shift();
    const seed = prev || this.last;
    if (!next && this.autoplay && seed) {
      const token = ++this.token;
      this.advancing = true;
      const ready = this.autoNext?.seed === seed ? this.autoNext.promise : this.related(seed);
      this.autoNext = null;
      let found = await ready.catch((err) => { console.warn('[müzik] Otomatik keşfet:', err.message); return null; });
      if (banned(this.guild.id, found)) found = null; // seçildikten sonra yasaklanmış olabilir
      this.advancing = false;
      if (token !== this.token || this.ended || this.current) return;
      next = this.queue.shift() || found;
    }
    if (!next) return this.queueEnded();
    return this.start(next);
  }

  async start(track) {
    const token = ++this.token;
    this.current = track;
    this.loading = true;
    this.paused = false; // yeni şarkı her zaman çalarak başlar
    this.resource = null;
    this.offset = 0;
    this.checkIdle();
    this.refreshPanel();
    let file;
    try {
      if (!tools.ffmpegOk()) throw new Error('ffmpeg bulunamadı. Bot klasöründe `npm install` çalıştırılmalı.');
      file = await ensureFile(track);
    } catch (err) {
      if (token !== this.token || this.ended) return;
      const hint = err.code === 'BOT' ? '\n*Yöneticiler için: README > Müzik > "YouTube engeli" adımına bakın.*' : '';
      return this.failed(track, `${err.message}${hint}`);
    }
    if (token !== this.token || this.ended) return;
    this.loading = false;
    this.spawn(file, 0);
    if (this.panelTrack !== track) {
      this.addHistory(track);
      this.postPanel();
    } else this.refreshPanel();
    this.preload();
    prune();
  }

  // ffmpeg ile dosyayı Opus'a çevirip oynatıcıya verir. Sarma/ses/efekt değişince aynı dosyayla yeniden çağrılır.
  spawn(file, offset) {
    const old = this.ffmpeg;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (offset > 0) args.push('-ss', offset.toFixed(2));
    args.push('-i', file, '-vn', '-af', filterChain(this.filter, this.volume),
      '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg', 'pipe:1');
    const proc = spawn(tools.ffmpegPath(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    proc.errText = '';
    proc.stderr.on('data', (d) => { if (proc.errText.length < 2000) proc.errText += d; });
    proc.on('error', (err) => { proc.errText += err.message; });
    proc.stdout.on('error', () => {});
    this.ffmpeg = proc;
    this.resource = createAudioResource(proc.stdout, { inputType: StreamType.OggOpus });
    this.offset = offset;
    this.resourceSpeed = this.speed();
    this.pendingSeek = null;
    this.player.play(this.resource);
    old?.kill();
  }

  onPlayerState(oldS, newS) {
    // Duraklatma, kaynak hazırlanırken istendiyse çalmaya başladığı an uygulanır
    if (newS.status === AudioPlayerStatus.Playing && this.paused) this.player.pause();
    if (newS.status !== AudioPlayerStatus.Idle || oldS.status === AudioPlayerStatus.Idle) return;
    const res = oldS.resource;
    if (!res || res !== this.resource) return; // yeniden başlatılan ya da geçilen eski kaynak
    const proc = this.ffmpeg;
    const played = res.playbackDuration;
    this.resource = null;
    this.ffmpeg = null;
    const t = this.current;
    const nearEnd = t?.duration && this.offset >= t.duration - 3;
    if (played < 1000 && !nearEnd) {
      if (proc?.errText) console.warn('[müzik] ffmpeg:', proc.errText.trim().slice(0, 300));
      this.failed(t, 'Ses dosyası oynatılamadı.');
      return;
    }
    this.failures = 0;
    this.advance().catch(logErr);
  }

  failed(track, message) {
    this.failures += 1;
    this.loading = false;
    this.notify(fail(`**${ui.plainTitle(track, 80)}** çalınamadı: ${message}`));
    if (this.failures >= 3) {
      this.destroy({ reason: '⚠️ Art arda 3 şarkı çalınamadı, müziği durdurdum. Biraz sonra tekrar dene.' });
      return;
    }
    this.advance({ failed: true }).catch(logErr);
  }

  queueEnded() {
    this.current = null;
    this.resource = null;
    this.loading = false;
    this.refreshPanel();
    this.checkIdle();
    prune();
  }

  stopOutput() {
    this.resource = null;
    this.pendingSeek = null;
    this.player.stop(true);
    this.ffmpeg?.kill();
    this.ffmpeg = null;
  }

  skip() {
    this.stopOutput();
    this.advance({ skipped: true }).catch(logErr);
  }

  // n. sıradaki şarkıya atlar (aradakiler kuyruk döngüsü açıksa sona gider, değilse silinir)
  skipTo(position) {
    const passed = this.queue.splice(0, position - 1);
    if (this.loop === 'kuyruk') this.queue.push(...passed);
    this.skip();
  }

  // Oylamalı geçme: DJ veya şarkıyı açan kişi direkt geçer, diğerleri için kanaldakilerin yarısı gerekir
  voteSkip(member) {
    if (isDJ(member) || this.current?.requester === member.id) {
      this.skip();
      return { skipped: true };
    }
    const channel = this.guild.members.me?.voice.channel;
    this.votes.add(member.id);
    const needed = Math.max(1, Math.ceil(humansIn(channel) / 2));
    const votes = [...this.votes].filter((id) => channel?.members.has(id)).length;
    if (votes >= needed) {
      this.skip();
      return { skipped: true, votes, needed };
    }
    return { skipped: false, votes, needed };
  }

  togglePause() {
    if (!this.current || this.loading) return null;
    if (this.paused) {
      this.paused = false;
      if (this.pendingSeek != null) this.restart(this.pendingSeek, true);
      else this.player.unpause();
      this.refreshPanel();
      return 'devam';
    }
    this.paused = true;
    this.player.pause(); // kaynak hâlâ yükleniyorsa onPlayerState çalmaya başlayınca duraklatır
    this.refreshPanel();
    return 'dur';
  }

  // Aynı dosyayı verilen saniyeden yeniden başlatır (duraklatılmışsa devam edince uygulanır)
  restart(at = this.position(), force = false) {
    if (!this.current || this.loading) return false;
    const file = files.get(cacheKey(this.current));
    if (!file) return false;
    if (this.isPaused() && !force) {
      this.pendingSeek = at;
      return true;
    }
    this.spawn(file, at);
    return true;
  }

  restartSoon() {
    clearTimeout(this.timers.restart);
    this.timers.restart = setTimeout(() => this.restart(), 600);
  }

  seek(sec) {
    const ok = this.restart(Math.max(0, sec));
    this.refreshPanel();
    return ok;
  }

  setVolume(volume) {
    this.volume = volume;
    this.settings.volume = volume;
    db.save();
    this.restartSoon();
    this.refreshPanel();
  }

  setFilter(filter) {
    this.filter = filter;
    this.restartSoon();
    this.refreshPanel();
  }

  setLoop(mode) {
    this.loop = mode || { kapali: 'sarki', sarki: 'kuyruk', kuyruk: 'kapali' }[this.loop];
    this.refreshPanel();
    return this.loop;
  }

  setAutoplay(on) {
    this.autoplay = on;
    this.settings.autoplay = on;
    db.save();
    if (!on) this.autoNext = null;
    else if (this.current) this.prepareAuto();
    else if (!this.advancing && this.last) this.advance().catch(logErr);
    this.refreshPanel();
  }

  // Kuyruk boşken çalan şarkıya benzer bir sonraki şarkıyı önceden seçip indirir (geçişte boşluk olmasın)
  prepareAuto() {
    const seed = this.current;
    if (!seed || !this.autoplay || this.queue.length || this.loop !== 'kapali' || this.autoNext?.seed === seed) return;
    const entry = { seed, track: null };
    entry.promise = this.related(seed).then((track) => {
      entry.track = track;
      if (track && this.autoNext === entry) {
        ensureFile(track).catch(() => {});
        this.refreshPanel();
      }
      return track;
    });
    entry.promise.catch(() => {});
    this.autoNext = entry;
  }

  queueChanged() {
    this.preload();
    this.refreshPanel();
    prune();
  }

  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    this.queueChanged();
  }

  move(from, to) {
    const [t] = this.queue.splice(from - 1, 1);
    this.queue.splice(to - 1, 0, t);
    this.queueChanged();
    return t;
  }

  remove(position) {
    const [t] = this.queue.splice(position - 1, 1);
    this.queueChanged();
    return t;
  }

  clear() {
    const n = this.queue.length;
    this.queue = [];
    this.queueChanged();
    return n;
  }

  removeDuplicates() {
    const seen = new Set();
    const before = this.queue.length;
    this.queue = this.queue.filter((t) => {
      const key = t.ytId || t.url;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    this.queueChanged();
    return before - this.queue.length;
  }

  // Kanaldan çıkmış kişilerin eklediği şarkıları siler
  removeAbsent() {
    const channel = this.guild.members.me?.voice.channel;
    const before = this.queue.length;
    this.queue = this.queue.filter((t) => t.requester === 'auto' || channel?.members.has(t.requester));
    this.queueChanged();
    return before - this.queue.length;
  }

  async related(seed) {
    const recent = new Set([
      seed.ytId, ...this.queue.map((t) => t.ytId), ...this.settings.history.slice(0, 30).map((h) => h.ytId),
    ].filter(Boolean));
    const list = (await sources.related(seed)).filter((t) => !recent.has(t.ytId) && !banned(this.guild.id, t));
    // Hep aynı sanatçıya saplanmasın diye ilk 5 benzer şarkıdan biri rastgele seçilir
    const pick = list[Math.floor(Math.random() * Math.min(5, list.length))];
    return pick ? { ...pick, requester: 'auto' } : null;
  }

  // Yeni yasak eklenince: kuyruktaki yasaklıları siler, çalan yasaklıysa geçer. Silinen şarkı sayısını döner.
  purgeBanned() {
    const before = this.queue.length;
    this.queue = this.queue.filter((t) => !banned(this.guild.id, t));
    if (banned(this.guild.id, this.autoNext?.track)) this.autoNext = null;
    const playing = banned(this.guild.id, this.current);
    if (playing) this.skip();
    else this.queueChanged();
    return before - this.queue.length + (playing ? 1 : 0);
  }

  addHistory(track) {
    const history = this.settings.history;
    if (history[0]?.url !== track.url) history.unshift({ ...plain(track), requester: track.requester, at: Date.now() });
    if (history.length > 50) history.length = 50;
    db.save();
  }

  preload() {
    const next = this.queue[0];
    if (next) ensureFile(next).catch(() => {}); // hata olursa sırası gelince tekrar denenir
    else this.prepareAuto();
  }

  // Kanalda kimse kalmadıysa ya da bir şey çalmıyorsa ayarlanan süre sonra ayrılır (0 = hiç ayrılma)
  checkIdle() {
    const minutes = this.idleMinutes();
    const busy = this.current && humansIn(this.guild.members.me?.voice.channel) > 0;
    if (!minutes || busy) {
      clearTimeout(this.timers.idle);
      this.timers.idle = null;
      return;
    }
    if (this.timers.idle) return;
    this.timers.idle = setTimeout(() => {
      this.timers.idle = null;
      const nobody = humansIn(this.guild.members.me?.voice.channel) === 0;
      if (!nobody && this.current) return;
      this.destroy({ reason: nobody ? '👋 Kanalda kimse kalmadı, ayrıldım.' : '👋 Bir süredir bir şey çalmadığı için ayrıldım.' });
    }, minutes * 60000);
  }

  notify(embed) {
    const channel = this.guild.channels.cache.get(this.textChannelId);
    if (channel?.isTextBased()) channel.send({ embeds: [embed] }).catch(() => {});
  }

  // Yeni şarkıda eski paneli silip yenisini atar (duyuru kapalıysa var olan paneli günceller)
  postPanel() {
    this.panelTrack = this.current;
    if (!this.settings.announce) {
      this.refreshPanel();
      return;
    }
    this.panelQueue = this.panelQueue.then(async () => {
      const channel = this.guild.channels.cache.get(this.textChannelId);
      if (this.ended || !channel?.isTextBased()) return;
      const old = this.panel;
      this.panel = null;
      old?.delete().catch(() => {});
      this.panel = await channel.send(ui.panel(this)).catch(() => null);
    });
  }

  refreshPanel() {
    clearTimeout(this.timers.panel);
    this.timers.panel = setTimeout(() => {
      this.panelQueue = this.panelQueue.then(() => this.panel?.edit(ui.panel(this)).catch(() => { this.panel = null; }));
    }, 500);
  }

  // /muzik simdi ile atılan mesaj yeni panel olur
  setPanel(message) {
    const old = this.panel;
    this.panel = message;
    this.panelTrack = this.current;
    if (old && old.id !== message.id) old.delete().catch(() => {});
  }

  // connection: restore (7/24 kanalına dön ya da çık) | none (bağlantıya dokunma)
  destroy({ reason = null, connection = 'restore' } = {}) {
    if (this.ended) return;
    this.ended = true;
    this.token += 1;
    sessions.delete(this.guild.id);
    for (const t of Object.values(this.timers)) clearTimeout(t);
    this.resource = null;
    this.player.stop(true);
    this.ffmpeg?.kill();
    this.ffmpeg = null;
    this.conn?.off('stateChange', this.onConnState);
    this.subscription?.unsubscribe();
    this.queue = [];
    this.current = null;
    this.panelQueue.then(() => {
      if (this.panel) return this.panel.edit({ embeds: [base().setDescription(reason || '⏹️ Müzik kapatıldı.')], components: [] }).catch(() => {});
      if (reason) this.notify(base().setDescription(reason));
      return null;
    });
    prune();
    if (connection === 'restore') restoreVoice(this.guild);
  }
}

// ---------- Dışa açık ----------
const get = (guildId) => sessions.get(guildId);
const isActive = (guildId) => sessions.has(guildId);

function create(guild) {
  let s = sessions.get(guild.id);
  if (!s) {
    s = new Session(guild);
    sessions.set(guild.id, s);
  }
  return s;
}

// Başka bir özellik (7/24 ses kanalı ayarı) bağlantıyı devralınca müziği bitirir
function stop(guildId, reason = '⏹️ Ses kanalı ayarı değişti, müziği durdurdum.') {
  sessions.get(guildId)?.destroy({ reason, connection: 'none' });
}

// Kişinin kanalına girip şarkıları kuyruğa ekler
async function enqueue(member, textChannelId, input, mode = 'sona') {
  const error = joinCheck(member);
  if (error) throw new Error(error);
  const tracks = input.filter((t) => !banned(member.guild.id, t));
  if (input.length && !tracks.length) throw new Error(`**${banned(member.guild.id, input[0])}** bu sunucuda yasaklı, çalamam. 🚫`);
  const fresh = !sessions.has(member.guild.id);
  const s = create(member.guild);
  s.textChannelId = textChannelId;
  try {
    await s.connect(member.voice.channel);
  } catch (err) {
    if (fresh && !s.current && !s.queue.length) s.destroy();
    throw err;
  }
  if (s.ended) throw new Error('Ses bağlantısı kurulamadı.');
  return { s, tracks, blocked: input.length - tracks.length, ...s.add(tracks, mode) };
}

function onVoice(oldState, newState) {
  sessions.get(newState.guild.id)?.checkIdle();
}

function start() {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true }); // önceki çalışmadan kalan dosyalar
  tools.start();
}

module.exports = {
  get, create, isActive, stop, enqueue, access, joinCheck, isDJ, djError, isPrivileged, plain, onVoice, start, banned, sameName, MAX_QUEUE,
};
