// /muzik: Çalan müziği kontrol eder (Rythm tarzı): geç, oylamalı geç, atla, sar, döngü, karıştır, taşı, çıkar, ses, efekt,
// arama, şarkı sözleri, favoriler, geçmiş, otomatik oynatma ve ayarlar. "Şimdi çalıyor" panelinin butonları da burada.
const {
  SlashCommandBuilder, InteractionContextType, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, MessageFlags, escapeMarkdown,
} = require('discord.js');
const db = require('../../lib/db');
const music = require('../../lib/music/session');
const sources = require('../../lib/music/sources');
const ui = require('../../lib/music/ui');
const { FILTERS } = require('../../lib/music/effects');
const { base, ok, fail, reply, replyOk, replyFail } = require('../../lib/embeds');
const { truncate, parseDuration } = require('../../lib/util');

const pub = { ephemeral: false };
const say = (i, text) => reply(i, base().setDescription(text), pub);
const searches = new Map(); // kullanıcıId -> son /muzik ara sonuçları

// "1:30", "90", "+30", "-15", "2m45s", "1dk30sn" -> saniye
function parseTime(input, current) {
  const s = input.trim().toLowerCase().replace(/\s+/g, '');
  const sign = /^[+-]/.test(s) ? s[0] : null;
  const body = sign ? s.slice(1) : s;
  let sec = null;
  if (/^\d+(:\d{1,2}){1,2}$/.test(body)) sec = body.split(':').map(Number).reduce((a, b) => a * 60 + b, 0);
  else if (/^\d+$/.test(body)) sec = Number(body);
  else {
    const ms = parseDuration(body);
    if (ms) sec = ms / 1000;
  }
  if (sec == null) return null;
  if (sign === '+') return current + sec;
  if (sign === '-') return Math.max(0, current - sec);
  return sec;
}

const LOOP_TEXT = {
  kapali: '➡️ Döngü **kapatıldı**.',
  sarki: '🔂 Döngü: **Şarkı**. Bu şarkı tekrar tekrar çalacak.',
  kuyruk: '🔁 Döngü: **Kuyruk**. Kuyruk bitince baştan başlayacak.',
};

// Butona basılan mesaj panelse onu günceller, değilse sessizce onaylayıp paneli yeniler
async function panelUpdate(i, s) {
  if (s.panel?.id === i.message.id) return i.update(ui.panel(s));
  await i.deferUpdate();
  return s.refreshPanel();
}

function doSkip(member) {
  const { s, error } = music.access(member);
  if (error) return { error };
  const title = ui.linkOf(s.current);
  const r = s.voteSkip(member);
  if (!r.skipped) return { text: `🗳️ ${member} geçmek için oy verdi: **${r.votes}/${r.needed}**`, voted: true };
  const next = s.current ? `\n▶️ Sıradaki: ${ui.linkOf(s.current)}` : '';
  return { text: `⏭️ ${member} geçti: ${title}${next}` };
}

// ---------- Favoriler ----------
const favKey = (t) => t.ytId || t.url;

async function toggleFavorite(i, track) {
  const all = db.guild(i.guild.id).music.favorites;
  const list = all[i.user.id] || [];
  const idx = list.findIndex((t) => favKey(t) === favKey(track));
  if (idx >= 0) {
    list.splice(idx, 1);
    db.save();
    return replyOk(i, `💔 ${ui.linkOf(track)} favorilerinden çıkarıldı.`);
  }
  if (list.length >= 200) return replyFail(i, 'En fazla 200 favorin olabilir. `/muzik favoriler sil:` ile yer aç.');
  list.unshift(music.plain(track));
  all[i.user.id] = list;
  db.save();
  return replyOk(i, `❤️ ${ui.linkOf(track)} favorilerine eklendi. \`/muzik favoriler\` ile hepsini çalabilirsin.`);
}

function favPage(owner, list, page) {
  const pages = Math.max(1, Math.ceil(list.length / ui.PER_PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const embed = base().setTitle(`❤️ ${owner.displayName || owner.username} - Favoriler`)
    .setDescription(ui.trackLines(list.slice(p * ui.PER_PAGE, (p + 1) * ui.PER_PAGE), p * ui.PER_PAGE))
    .setFooter({ text: `${list.length} şarkı • Sayfa ${p + 1}/${pages} • Boyoz Sistem` });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`muzik:fsayfa:${owner.id}:${p - 1}`).setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(p === 0),
    new ButtonBuilder().setCustomId(`muzik:fsayfa:${owner.id}:${p + 1}`).setEmoji('▶️').setStyle(ButtonStyle.Secondary).setDisabled(p >= pages - 1),
    new ButtonBuilder().setCustomId(`muzik:fcal:${owner.id}:0`).setLabel('Hepsini çal').setEmoji('🎶').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`muzik:fcal:${owner.id}:1`).setLabel('Karıştırıp çal').setEmoji('🔀').setStyle(ButtonStyle.Primary),
  );
  return { embeds: [embed], components: [row] };
}

// Liste mesajlarından (arama, geçmiş, favoriler) seçilen şarkıları kuyruğa ekler
async function addFromList(i, tracks) {
  const blocked = music.joinCheck(i.member);
  if (blocked) return replyFail(i, blocked);
  if (!tracks.length) return replyFail(i, 'Eklenecek şarkı bulunamadı.');
  await i.deferUpdate();
  const list = tracks.map((t) => ({ ...t, requester: i.user.id }));
  try {
    const r = await music.enqueue(i.member, i.channelId, list);
    const embed = r.tracks.length === 1
      ? ui.added(r.s, r.tracks, null, r)
      : ok(`**${r.count}** şarkı kuyruğa eklendi${r.started ? ', ilk şarkı birazdan başlıyor. 🎶' : ` (sıra #${r.position} ve sonrası).`}${r.blocked ? `\n🚫 ${r.blocked} şarkı yasaklı sanatçı yüzünden eklenmedi.` : ''}`);
    return i.editReply({ embeds: [embed], components: [] });
  } catch (err) {
    return i.editReply({ embeds: [fail(err.message)], components: [] });
  }
}

async function showLyrics(i, target) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const found = await sources.lyrics(target).catch(() => null);
  if (!found) return reply(i, fail('Şarkı sözü bulunamadı. 🥲 `/muzik sozler sarki:` ile adını yazarak deneyebilirsin.'));
  return reply(i, base().setTitle(`📝 ${truncate(found.title, 240)}`).setDescription(truncate(found.text, 4000))
    .setFooter({ text: 'Sözler: lrclib.net • Boyoz Sistem' }));
}

// ---------- Alt komutlar ----------
const handlers = {
  async katil(i) {
    const blocked = music.joinCheck(i.member);
    if (blocked) return replyFail(i, blocked);
    await i.deferReply();
    try {
      await music.enqueue(i.member, i.channelId, []);
    } catch (err) {
      return reply(i, fail(err.message), pub);
    }
    return reply(i, ok(`${i.member.voice.channel} kanalına geldim. \`/cal\` ile şarkı aç! 🎶`), pub);
  },

  async ayril(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    s.destroy();
    return say(i, `👋 ${i.user} müziği kapattı${db.guild(i.guild.id).voice.channelId ? ', 7/24 kanalıma döndüm.' : ', kanaldan ayrıldım.'}`);
  },

  async dur(i) {
    const { s, error } = music.access(i.member, { dj: true });
    if (error) return replyFail(i, error);
    const r = s.togglePause();
    if (!r) return replyFail(i, 'Şarkı hâlâ hazırlanıyor, birazdan tekrar dene.');
    return say(i, r === 'dur' ? `⏸️ ${i.user} müziği duraklattı.` : `▶️ ${i.user} müziği devam ettirdi.`);
  },

  async gec(i) {
    const r = doSkip(i.member);
    return r.error ? replyFail(i, r.error) : say(i, r.text);
  },

  async atla(i) {
    const { s, error } = music.access(i.member, { dj: true });
    if (error) return replyFail(i, error);
    const n = i.options.getInteger('sira', true);
    if (n > s.queue.length) return replyFail(i, `Kuyrukta ${s.queue.length} şarkı var.`);
    const target = s.queue[n - 1];
    s.skipTo(n);
    return say(i, `⏩ **#${n}** şarkıya atlandı: ${ui.linkOf(target)}`);
  },

  async sar(i) {
    const { s, error } = music.access(i.member, { dj: true });
    if (error) return replyFail(i, error);
    if (s.isLoading()) return replyFail(i, 'Şarkı hâlâ hazırlanıyor, birazdan tekrar dene.');
    const sec = parseTime(i.options.getString('zaman', true), s.position());
    if (sec == null) return replyFail(i, 'Zamanı anlayamadım. Örnek: `1:30`, `90`, `+30`, `-15`, `2dk10sn`');
    const dur = s.current.duration;
    if (dur && sec >= dur - 1) return replyFail(i, `Şarkı ${ui.clock(dur)} uzunluğunda.`);
    if (!s.seek(sec)) return replyFail(i, 'Şu an sarılamıyor, birazdan tekrar dene.');
    return say(i, `⏩ **${ui.clock(sec)}** noktasına sarıldı.`);
  },

  async bastan(i) {
    const { s, error } = music.access(i.member, { dj: true });
    if (error) return replyFail(i, error);
    if (!s.seek(0)) return replyFail(i, 'Şarkı hâlâ hazırlanıyor, birazdan tekrar dene.');
    return say(i, `🔄 ${ui.linkOf(s.current)} baştan başladı.`);
  },

  async kuyruk(i) {
    const { s, error } = music.access(i.member, { playing: false, sameChannel: false });
    if (error) return replyFail(i, error);
    const page = (i.options.getInteger('sayfa') || 1) - 1;
    return i.reply({ ...ui.queuePage(s, page), flags: MessageFlags.Ephemeral });
  },

  async simdi(i) {
    const { s, error } = music.access(i.member, { sameChannel: false });
    if (error) return replyFail(i, error);
    const res = await i.reply({ ...ui.panel(s), withResponse: true });
    if (res.resource?.message) s.setPanel(res.resource.message);
    return null;
  },

  async tasi(i) {
    const { s, error } = music.access(i.member, { dj: true });
    if (error) return replyFail(i, error);
    const from = i.options.getInteger('nereden', true);
    const to = i.options.getInteger('nereye') || 1;
    if (from > s.queue.length || to > s.queue.length) return replyFail(i, `Kuyrukta ${s.queue.length} şarkı var.`);
    if (from === to) return replyFail(i, 'Şarkı zaten o sırada.');
    const t = s.move(from, to);
    return say(i, `↕️ ${ui.linkOf(t)}: **#${from}** → **#${to}**`);
  },

  async cikar(i) {
    const { s, error } = music.access(i.member, { playing: false });
    if (error) return replyFail(i, error);
    const n = i.options.getInteger('sira', true);
    if (n > s.queue.length) return replyFail(i, `Kuyrukta ${s.queue.length} şarkı var.`);
    if (s.queue[n - 1].requester !== i.user.id && !music.isDJ(i.member)) return replyFail(i, `${music.djError(i.guild)} Kendi eklediğin şarkıları çıkarabilirsin.`);
    const t = s.remove(n);
    return say(i, `🗑️ ${ui.linkOf(t)} kuyruktan çıkarıldı.`);
  },

  async temizle(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    if (!s.queue.length) return replyFail(i, 'Kuyruk zaten boş.');
    return say(i, `🧹 ${i.user} kuyruğu temizledi (**${s.clear()}** şarkı). Çalan şarkı devam ediyor.`);
  },

  async karistir(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    if (s.queue.length < 2) return replyFail(i, 'Karıştırmak için kuyrukta en az 2 şarkı olmalı.');
    s.shuffle();
    return say(i, `🔀 ${i.user} kuyruğu karıştırdı (**${s.queue.length}** şarkı).`);
  },

  async 'tekrarlari-sil'(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    const n = s.removeDuplicates();
    return n ? say(i, `🧹 Kuyruktan **${n}** tekrar eden şarkı silindi.`) : replyFail(i, 'Kuyrukta tekrar eden şarkı yok.');
  },

  async 'ayrilanlari-temizle'(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    const n = s.removeAbsent();
    return n ? say(i, `🧹 Kanaldan çıkmış kişilerin eklediği **${n}** şarkı silindi.`) : replyFail(i, 'Silinecek şarkı yok, ekleyenlerin hepsi kanalda.');
  },

  async dongu(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    return say(i, LOOP_TEXT[s.setLoop(i.options.getString('mod'))]);
  },

  async ses(i) {
    const level = i.options.getInteger('seviye');
    const s = music.get(i.guild.id);
    if (level == null) return replyOk(i, `🔊 Ses seviyesi: **%${s ? s.volume : db.guild(i.guild.id).music.volume}**`);
    if (!s) {
      if (!music.isDJ(i.member)) return replyFail(i, music.djError(i.guild));
      db.guild(i.guild.id).music.volume = level;
      db.save();
      return replyOk(i, `Bir sonraki müzik **%${level}** ses seviyesiyle başlayacak.`);
    }
    const { error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    const louder = level > s.volume;
    s.setVolume(level);
    return say(i, `${louder ? '🔊' : '🔉'} Ses seviyesi **%${level}** oldu.`);
  },

  async efekt(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    const key = i.options.getString('efekt', true);
    s.setFilter(key);
    return say(i, key === 'kapali' ? '🎛️ Efektler kapatıldı.' : `🎛️ Efekt: **${FILTERS[key].label}** (bir saniye içinde uygulanır)`);
  },

  async ara(i) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const query = i.options.getString('sorgu', true);
    const results = (await sources.searchYouTube(query, { limit: 10 }).catch(() => [])).filter((t) => !music.banned(i.guild.id, t));
    if (!results.length) return reply(i, fail(`"${truncate(query, 80)}" için sonuç bulunamadı.`));
    searches.set(i.user.id, results);
    const embed = base().setTitle(`🔎 ${truncate(query, 200)}`)
      .setDescription(results.map((t, n) => `\`${n + 1}.\` ${ui.linkOf(t, 60)} \`${ui.clock(t.duration)}\` · ${t.author || ''}`).join('\n'))
      .setFooter({ text: 'Aşağıdan bir ya da birden çok şarkı seç • Boyoz Sistem' });
    const menu = new StringSelectMenuBuilder().setCustomId('muzik:ara-sec').setPlaceholder('🎵 Kuyruğa eklenecek şarkıları seç')
      .setMinValues(1).setMaxValues(results.length)
      .addOptions(results.map((t, n) => ({
        label: truncate(`${n + 1}. ${t.title}`, 100),
        description: truncate(`${t.author || 'YouTube'} · ${ui.clock(t.duration)}`, 100),
        value: String(n),
      })));
    const button = new ButtonBuilder().setCustomId('muzik:ara-hepsi').setLabel('Hepsini ekle').setEmoji('📥').setStyle(ButtonStyle.Secondary);
    return i.editReply({ embeds: [embed], components: [new ActionRowBuilder().addComponents(menu), new ActionRowBuilder().addComponents(button)] });
  },

  async sozler(i) {
    const name = i.options.getString('sarki');
    if (name) return showLyrics(i, { title: name });
    const { s, error } = music.access(i.member, { sameChannel: false });
    if (error) return replyFail(i, `${error} Ya da \`sarki:\` kısmına şarkının adını yaz.`);
    return showLyrics(i, s.current);
  },

  async favori(i) {
    const { s, error } = music.access(i.member, { sameChannel: false });
    if (error) return replyFail(i, error);
    return toggleFavorite(i, s.current);
  },

  async favoriler(i) {
    const owner = i.options.getUser('kullanici') || i.user;
    const list = db.guild(i.guild.id).music.favorites[owner.id] || [];
    const del = i.options.getInteger('sil');
    if (del) {
      if (owner.id !== i.user.id) return replyFail(i, 'Sadece kendi favorilerini silebilirsin.');
      if (del > list.length) return replyFail(i, `${list.length} favorin var.`);
      const [t] = list.splice(del - 1, 1);
      db.save();
      return replyOk(i, `💔 ${ui.linkOf(t)} favorilerinden silindi.`);
    }
    if (!list.length) {
      return replyFail(i, owner.id === i.user.id ? 'Henüz favorin yok. Şarkı çalarken panelden ❤️ butonuna bas!' : `${owner} henüz favori eklememiş.`);
    }
    return i.reply({ ...favPage(owner, list, 0), flags: MessageFlags.Ephemeral });
  },

  async gecmis(i) {
    const history = db.guild(i.guild.id).music.history;
    if (!history.length) return replyFail(i, 'Henüz hiç şarkı çalınmamış.');
    const shown = history.slice(0, 20);
    const embed = base().setTitle('🕘 Son çalınanlar')
      .setDescription(shown.map((t, n) => `\`${n + 1}.\` ${ui.linkOf(t, 55)} · <@${t.requester}> <t:${Math.floor(t.at / 1000)}:R>`).join('\n'))
      .setFooter({ text: 'Tekrar çalmak için aşağıdan seç • Boyoz Sistem' });
    const menu = new StringSelectMenuBuilder().setCustomId('muzik:gecmis-sec').setPlaceholder('🎵 Tekrar çalınacak şarkıları seç')
      .setMinValues(1).setMaxValues(Math.min(10, shown.length))
      .addOptions(shown.map((t, n) => ({
        label: truncate(`${n + 1}. ${t.title}`, 100),
        description: truncate(`${t.author || 'Bilinmiyor'} · ${ui.clock(t.duration)}`, 100),
        value: String(t.at),
      })));
    return i.reply({ embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral });
  },

  async otomatik(i) {
    const { s, error } = music.access(i.member, { dj: true, playing: false });
    if (error) return replyFail(i, error);
    s.setAutoplay(!s.autoplay);
    return say(i, s.autoplay
      ? '✨ Otomatik keşfet **açık**: kuyruk bitince çalan şarkıya benzer şarkılarla devam edeceğim.'
      : '✨ Otomatik keşfet **kapalı**: kuyruk bitince duracağım.');
  },

  async ayar(i) {
    if (!music.isPrivileged(i.member)) return replyFail(i, 'Müzik ayarlarını sadece **Sunucuyu Yönet** yetkisi olanlar değiştirebilir.');
    const m = db.guild(i.guild.id).music;
    const role = i.options.getRole('dj_rol');
    const announce = i.options.getBoolean('duyuru');
    const idle = i.options.getInteger('bosta_bekle');
    const ban = i.options.getString('yasakla')?.trim();
    const unban = i.options.getString('yasak_kaldir')?.trim();
    const notes = [];
    if (role) m.djRole = role.id;
    if (i.options.getBoolean('dj_kaldir')) m.djRole = null;
    if (announce != null) m.announce = announce;
    if (idle != null) m.idleMinutes = idle;
    if (ban) {
      if (!m.banned.some((b) => music.sameName(b, ban))) m.banned.push(ban);
      const removed = music.get(i.guild.id)?.purgeBanned() || 0;
      notes.push(`🚫 **${escapeMarkdown(ban)}** yasaklandı.${removed ? ` Kuyruktan ${removed} şarkı kaldırıldı.` : ''}`);
    }
    if (unban) {
      const idx = m.banned.findIndex((b) => music.sameName(b, unban));
      if (idx >= 0) notes.push(`✅ **${escapeMarkdown(m.banned.splice(idx, 1)[0])}** yasağı kaldırıldı.`);
      else notes.push(`⚠️ "${escapeMarkdown(unban)}" yasaklılar listesinde yok.`);
    }
    db.save();
    music.get(i.guild.id)?.checkIdle();
    const view = base().setTitle('🎵 Müzik Ayarları');
    if (notes.length) view.setDescription(notes.join('\n'));
    return reply(i, view.addFields(
      { name: '🎧 DJ rolü', value: m.djRole ? `<@&${m.djRole}>\nRolü olmayanlar şarkı ekler ve oylamayla geçer; kontroller DJ'lerde.` : 'Yok, herkes her şeyi yapabilir.' },
      { name: '📢 Şarkı duyurusu', value: m.announce ? 'Açık: her şarkıda "Şimdi çalıyor" paneli atılır.' : 'Kapalı: panel sadece `/muzik simdi` ile açılır.', inline: true },
      { name: '⏱️ Boşta bekleme', value: m.idleMinutes ? `${m.idleMinutes} dakika` : 'Hiç ayrılmaz (7/24)', inline: true },
      { name: '🔊 Varsayılan ses', value: `%${m.volume}`, inline: true },
      { name: '✨ Otomatik keşfet', value: m.autoplay ? 'Açık (kuyruk bitince benzer şarkılar)' : 'Kapalı', inline: true },
      { name: '🚫 Yasaklı sanatçılar', value: truncate(m.banned.map((b) => `\`${b}\``).join(', ') || 'Yok', 1024) },
    ));
  },
};

// ---------- Komut tanımı ----------
const FILTER_CHOICES = Object.entries(FILTERS).map(([value, f]) => ({ name: f.label, value }));

module.exports = {
  data: new SlashCommandBuilder()
    .setName('muzik')
    .setDescription('🎵 Çalan müziği kontrol eder: geç, kuyruk, döngü, ses, efekt, sözler, favoriler...')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('gec').setDescription('Şarkıyı geçer (DJ rolü varsa diğerleri için oylama)'))
    .addSubcommand((s) => s.setName('dur').setDescription('Duraklatır / devam ettirir'))
    .addSubcommand((s) => s.setName('kuyruk').setDescription('Kuyruğu gösterir')
      .addIntegerOption((o) => o.setName('sayfa').setDescription('Sayfa numarası').setMinValue(1)))
    .addSubcommand((s) => s.setName('simdi').setDescription('Çalan şarkıyı ve kontrol panelini gösterir'))
    .addSubcommand((s) => s.setName('ayril').setDescription('Müziği kapatır, kuyruğu siler ve kanaldan çıkar'))
    .addSubcommand((s) => s.setName('katil').setDescription('Bulunduğun ses kanalına gelir'))
    .addSubcommand((s) => s.setName('atla').setDescription('Kuyruktaki belirli bir şarkıya atlar')
      .addIntegerOption((o) => o.setName('sira').setDescription('Kuyruktaki sıra numarası').setRequired(true).setMinValue(1)))
    .addSubcommand((s) => s.setName('sar').setDescription('Şarkıyı istediğin saniyeye sarar')
      .addStringOption((o) => o.setName('zaman').setDescription('Örn: 1:30, 90, +30 (ileri), -15 (geri), 2dk10sn').setRequired(true).setMaxLength(20)))
    .addSubcommand((s) => s.setName('bastan').setDescription('Çalan şarkıyı baştan başlatır'))
    .addSubcommand((s) => s.setName('dongu').setDescription('Döngü: kapalı / şarkı / kuyruk (boş bırakırsan sıradakine geçer)')
      .addStringOption((o) => o.setName('mod').setDescription('Döngü modu').addChoices(
        { name: 'Kapalı', value: 'kapali' }, { name: 'Şarkı (bu şarkıyı tekrarla)', value: 'sarki' }, { name: 'Kuyruk (bitince baştan)', value: 'kuyruk' },
      )))
    .addSubcommand((s) => s.setName('karistir').setDescription('Kuyruğu karıştırır'))
    .addSubcommand((s) => s.setName('tasi').setDescription('Kuyruktaki bir şarkının sırasını değiştirir')
      .addIntegerOption((o) => o.setName('nereden').setDescription('Şarkının şu anki sırası').setRequired(true).setMinValue(1))
      .addIntegerOption((o) => o.setName('nereye').setDescription('Yeni sırası (varsayılan: 1)').setMinValue(1)))
    .addSubcommand((s) => s.setName('cikar').setDescription('Kuyruktan şarkı çıkarır')
      .addIntegerOption((o) => o.setName('sira').setDescription('Kuyruktaki sıra numarası').setRequired(true).setMinValue(1)))
    .addSubcommand((s) => s.setName('temizle').setDescription('Kuyruğu temizler (çalan şarkı devam eder)'))
    .addSubcommand((s) => s.setName('tekrarlari-sil').setDescription('Kuyrukta birden fazla olan şarkıları siler'))
    .addSubcommand((s) => s.setName('ayrilanlari-temizle').setDescription('Kanaldan çıkmış kişilerin eklediği şarkıları siler'))
    .addSubcommand((s) => s.setName('ses').setDescription('Ses seviyesini gösterir / ayarlar (1-200)')
      .addIntegerOption((o) => o.setName('seviye').setDescription('1-200 arası, normal: 100').setMinValue(1).setMaxValue(200)))
    .addSubcommand((s) => s.setName('efekt').setDescription('Ses efekti: bass boost, nightcore, slowed, 8D...')
      .addStringOption((o) => o.setName('efekt').setDescription('Efekt').setRequired(true).addChoices(...FILTER_CHOICES)))
    .addSubcommand((s) => s.setName('otomatik').setDescription('Otomatik keşfet: kuyruk bitince benzer şarkılarla devam eder (aç/kapat)'))
    .addSubcommand((s) => s.setName('ara').setDescription('YouTube\'da arar, sonuçlardan seçip kuyruğa eklersin')
      .addStringOption((o) => o.setName('sorgu').setDescription('Şarkı adı').setRequired(true).setMaxLength(200)))
    .addSubcommand((s) => s.setName('sozler').setDescription('Şarkı sözlerini gösterir')
      .addStringOption((o) => o.setName('sarki').setDescription('Boş bırakırsan çalan şarkı').setMaxLength(200)))
    .addSubcommand((s) => s.setName('favori').setDescription('Çalan şarkıyı favorilerine ekler / çıkarır'))
    .addSubcommand((s) => s.setName('favoriler').setDescription('Favori şarkılarını gösterir ve çalar')
      .addUserOption((o) => o.setName('kullanici').setDescription('Başkasının favorileri'))
      .addIntegerOption((o) => o.setName('sil').setDescription('Bu sıradaki favorini siler').setMinValue(1)))
    .addSubcommand((s) => s.setName('gecmis').setDescription('Son çalınan şarkılar (seçip tekrar çalabilirsin)'))
    .addSubcommand((s) => s.setName('ayar').setDescription('Müzik ayarları: DJ rolü, duyuru, boşta bekleme, yasaklı sanatçılar')
      .addRoleOption((o) => o.setName('dj_rol').setDescription('Müziği kontrol edebilecek rol'))
      .addBooleanOption((o) => o.setName('dj_kaldir').setDescription('DJ rolünü kaldır (herkes kontrol edebilir)'))
      .addBooleanOption((o) => o.setName('duyuru').setDescription('Her şarkıda "Şimdi çalıyor" paneli atılsın mı?'))
      .addIntegerOption((o) => o.setName('bosta_bekle').setDescription('Boşta kalınca kaç dakika sonra ayrılsın? (0 = hiç ayrılma)').setMinValue(0).setMaxValue(60))
      .addStringOption((o) => o.setName('yasakla').setDescription('Bu sanatçının şarkıları çalınmasın (örn: Ahmet Kaya)').setMaxLength(100))
      .addStringOption((o) => o.setName('yasak_kaldir').setDescription('Sanatçının yasağını kaldır').setMaxLength(100))),

  async execute(interaction) {
    return handlers[interaction.options.getSubcommand()](interaction);
  },

  handlers, // !skip, !q gibi ön ekli komutlar da aynı işleyicileri kullanır (lib/music/prefix.js)

  // Panel butonları ve liste menüleri
  components: {
    async dur(i) {
      const { s, error } = music.access(i.member, { dj: true });
      if (error) return replyFail(i, error);
      if (!s.togglePause()) return replyFail(i, 'Şarkı hâlâ hazırlanıyor, birazdan tekrar dene.');
      return panelUpdate(i, s);
    },
    async gec(i) {
      const r = doSkip(i.member);
      if (r.error) return replyFail(i, r.error);
      return r.voted ? say(i, r.text) : i.deferUpdate();
    },
    async bitir(i) {
      const { s, error } = music.access(i.member, { dj: true, playing: false });
      if (error) return replyFail(i, error);
      await i.deferUpdate();
      return s.destroy({ reason: `⏹️ ${i.user} müziği kapattı.` });
    },
    async dongu(i) {
      const { s, error } = music.access(i.member, { dj: true });
      if (error) return replyFail(i, error);
      s.setLoop();
      return panelUpdate(i, s);
    },
    async karistir(i) {
      const { s, error } = music.access(i.member, { dj: true });
      if (error) return replyFail(i, error);
      if (s.queue.length < 2) return replyFail(i, 'Karıştırmak için kuyrukta en az 2 şarkı olmalı.');
      s.shuffle();
      return panelUpdate(i, s);
    },
    async ses(i, [delta]) {
      const { s, error } = music.access(i.member, { dj: true });
      if (error) return replyFail(i, error);
      s.setVolume(Math.min(200, Math.max(10, s.volume + Number(delta))));
      return panelUpdate(i, s);
    },
    async kesfet(i) {
      const { s, error } = music.access(i.member, { dj: true, playing: false });
      if (error) return replyFail(i, error);
      s.setAutoplay(!s.autoplay);
      return panelUpdate(i, s);
    },
    async kuyruk(i) {
      const { s, error } = music.access(i.member, { playing: false, sameChannel: false });
      if (error) return replyFail(i, error);
      return i.reply({ ...ui.queuePage(s, 0), flags: MessageFlags.Ephemeral });
    },
    async ksayfa(i, [page]) {
      const s = music.get(i.guild.id);
      if (!s) return i.update({ embeds: [fail('Müzik kapandı.')], components: [] });
      return i.update(ui.queuePage(s, Number(page)));
    },
    async favori(i) {
      const { s, error } = music.access(i.member, { sameChannel: false });
      if (error) return replyFail(i, error);
      return toggleFavorite(i, s.current);
    },
    async sozler(i) {
      const { s, error } = music.access(i.member, { sameChannel: false });
      if (error) return replyFail(i, error);
      return showLyrics(i, s.current);
    },
    async 'ara-sec'(i) {
      const results = searches.get(i.user.id);
      if (!results) return replyFail(i, 'Arama süresi doldu, `/muzik ara` ile tekrar ara.');
      return addFromList(i, i.values.map((n) => results[Number(n)]).filter(Boolean));
    },
    async 'ara-hepsi'(i) {
      const results = searches.get(i.user.id);
      if (!results) return replyFail(i, 'Arama süresi doldu, `/muzik ara` ile tekrar ara.');
      return addFromList(i, results);
    },
    async 'gecmis-sec'(i) {
      const history = db.guild(i.guild.id).music.history;
      return addFromList(i, i.values.map((at) => history.find((h) => String(h.at) === at)).filter(Boolean).map(music.plain));
    },
    async fsayfa(i, [ownerId, page]) {
      const owner = await i.client.users.fetch(ownerId).catch(() => null);
      const list = db.guild(i.guild.id).music.favorites[ownerId] || [];
      if (!owner || !list.length) return i.update({ embeds: [fail('Favori listesi boş.')], components: [] });
      return i.update(favPage(owner, list, Number(page)));
    },
    async fcal(i, [ownerId, shuffle]) {
      const list = [...(db.guild(i.guild.id).music.favorites[ownerId] || [])];
      if (shuffle === '1') {
        for (let n = list.length - 1; n > 0; n--) {
          const j = Math.floor(Math.random() * (n + 1));
          [list[n], list[j]] = [list[j], list[n]];
        }
      }
      return addFromList(i, list);
    },
  },
};
