// Müzik arayüzü: "Şimdi çalıyor" paneli, kontrol butonları, kuyruk sayfaları ve bilgi mesajları.
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } = require('discord.js');
const { base } = require('../embeds');
const { truncate } = require('../util');
const { FILTERS } = require('./effects');

const LOOP = {
  kapali: { label: 'Kapalı', emoji: '🔁' },
  sarki: { label: 'Şarkı', emoji: '🔂' },
  kuyruk: { label: 'Kuyruk', emoji: '🔁' },
};
const PER_PAGE = 10;

function clock(sec) {
  if (sec == null || !Number.isFinite(sec)) return '?:??';
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const plainTitle = (t, max = 60) => escapeMarkdown(truncate(String(t.title).replace(/[[\]]/g, ''), max));
const linkOf = (t, max = 60) => `[${plainTitle(t, max)}](${t.url})`;
const requesterOf = (t) => (t.requester === 'auto' ? '✨ Keşfet' : `<@${t.requester}>`);
const totalOf = (tracks) => (tracks.some((t) => !t.duration) ? null : tracks.reduce((a, t) => a + t.duration, 0));

function bar(pos, dur, size = 14) {
  if (!dur) return '🔴 ▬▬▬▬▬▬▬▬▬▬▬▬▬▬';
  const filled = Math.min(size - 1, Math.round((pos / dur) * (size - 1)));
  return `${'▬'.repeat(filled)}🔘${'▬'.repeat(size - 1 - filled)}`;
}

function statusLine(s) {
  const loop = LOOP[s.loop];
  const total = totalOf(s.queue);
  return [
    `${loop.emoji} Döngü: **${loop.label}**`,
    `🔊 **%${s.volume}**`,
    `🎛️ **${FILTERS[s.filter].label}**`,
    `📜 **${s.queue.length}** şarkı${total ? ` (${clock(total)})` : ''}`,
    `✨ Keşfet: **${s.autoplay ? 'Açık' : 'Kapalı'}**`,
  ].join(' · ');
}

function nowPlaying(s) {
  const t = s.current;
  const paused = s.isPaused();
  const pos = s.position();
  const e = base().setAuthor({ name: paused ? '⏸️ Duraklatıldı' : s.isLoading() ? '⏳ Hazırlanıyor...' : '🎶 Şimdi çalıyor' })
    .setTitle(truncate(t.title, 256)).setURL(t.url);
  if (t.thumbnail) e.setThumbnail(t.thumbnail);
  const lines = [`\`${clock(pos)}\` ${bar(pos, t.duration)} \`${clock(t.duration)}\``];
  const meta = [`🎤 ${escapeMarkdown(t.author || 'Bilinmiyor')}`, `🙋 ${requesterOf(t)}`];
  if (t.via) meta.push(`🔄 ${t.via} üzerinden`);
  const left = s.timeLeft();
  if (!paused && !s.isLoading() && left) meta.push(`⏳ <t:${Math.floor(Date.now() / 1000 + left)}:R> bitiyor`);
  lines.push(meta.join(' · '));
  const next = s.queue[0];
  const auto = s.autoNext?.seed === t ? s.autoNext.track : null;
  let upNext = '⏭️ **Sıradaki:** kuyruk boş';
  if (next) upNext = `⏭️ **Sıradaki:** ${linkOf(next, 70)}`;
  else if (s.autoplay && s.loop === 'kapali') upNext = auto ? `✨ **Sıradaki (keşfet):** ${linkOf(auto, 70)}` : '✨ **Sıradaki:** benzer bir şarkı bulacağım';
  lines.push('', upNext, '', statusLine(s));
  return e.setDescription(lines.join('\n'));
}

const btn = (id, emoji, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setEmoji(emoji).setStyle(style);

function controls(s) {
  const paused = s.isPaused();
  return [
    new ActionRowBuilder().addComponents(
      btn('muzik:dur', paused ? '▶️' : '⏸️', paused ? ButtonStyle.Success : ButtonStyle.Secondary),
      btn('muzik:gec', '⏭️', ButtonStyle.Primary),
      btn('muzik:bitir', '⏹️', ButtonStyle.Danger),
      btn('muzik:dongu', LOOP[s.loop].emoji, s.loop === 'kapali' ? ButtonStyle.Secondary : ButtonStyle.Success),
      btn('muzik:karistir', '🔀'),
    ),
    new ActionRowBuilder().addComponents(
      btn('muzik:ses:-10', '🔉'),
      btn('muzik:ses:10', '🔊'),
      btn('muzik:kuyruk', '📜'),
      btn('muzik:favori', '❤️'),
      btn('muzik:sozler', '📝'),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('muzik:kesfet').setEmoji('✨').setLabel(`Keşfet: ${s.autoplay ? 'Açık' : 'Kapalı'}`)
        .setStyle(s.autoplay ? ButtonStyle.Success : ButtonStyle.Secondary),
    ),
  ];
}

function idle(s) {
  const minutes = s.idleMinutes();
  return base().setAuthor({ name: '📭 Kuyruk bitti' })
    .setDescription(`Çalacak şarkı kalmadı. \`/cal\` ile yenisini ekleyebilirsin.${minutes ? `\n${minutes} dakika içinde bir şey eklenmezse kanaldan çıkacağım.` : ''}`);
}

function panel(s) {
  if (!s.current) return { embeds: [idle(s)], components: [] };
  return { embeds: [nowPlaying(s)], components: controls(s) };
}

// Kuyruk: sayfalı liste, gizli mesaj olarak gösterilir
function queuePage(s, page = 0) {
  const pages = Math.max(1, Math.ceil(s.queue.length / PER_PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const lines = [];
  if (s.current) lines.push(`**🎶 Şimdi:** ${linkOf(s.current, 70)} \`${clock(s.position())} / ${clock(s.current.duration)}\` · ${requesterOf(s.current)}`, '');
  if (s.queue.length) {
    lines.push('__**Sıradakiler**__');
    s.queue.slice(p * PER_PAGE, (p + 1) * PER_PAGE).forEach((t, i) => {
      lines.push(`\`${p * PER_PAGE + i + 1}.\` ${linkOf(t, 55)} \`${clock(t.duration)}\` · ${requesterOf(t)}`);
    });
  } else lines.push('Kuyrukta bekleyen şarkı yok. `/cal` ile ekle!');
  const left = s.timeLeft();
  const total = totalOf(s.queue);
  const embed = base().setTitle('📜 Kuyruk').setDescription(lines.join('\n'))
    .addFields({ name: 'Durum', value: statusLine(s) });
  if (total != null && left != null) embed.addFields({ name: 'Toplam kalan süre', value: clock(total + left), inline: true });
  embed.setFooter({ text: `Sayfa ${p + 1}/${pages} • Boyoz Sistem` });
  const components = pages > 1 ? [new ActionRowBuilder().addComponents(
    btn(`muzik:ksayfa:${p - 1}`, '◀️').setDisabled(p === 0),
    btn(`muzik:ksayfa:${p + 1}`, '▶️').setDisabled(p >= pages - 1),
  )] : [];
  return { embeds: [embed], components };
}

// /cal sonrası "eklendi" mesajı
function added(s, tracks, playlist, { position, started, count, blocked = 0 }) {
  const first = tracks[0];
  const e = base();
  if (playlist) {
    e.setAuthor({ name: '📃 Liste kuyruğa eklendi' })
      .setDescription([
        `[${escapeMarkdown(truncate(playlist.title, 80))}](${playlist.url}) listesinden **${count}** şarkı eklendi.`,
        playlist.total > count ? `*Listede ${playlist.total} şarkı var, ilk ${count} tanesi alındı.*` : null,
        started ? `▶️ İlk şarkı birazdan başlıyor: ${linkOf(first)}` : `📍 Sıra: **#${position}** ve sonrası`,
      ].filter(Boolean).join('\n'));
  } else {
    if (first.thumbnail) e.setThumbnail(first.thumbnail);
    const eta = s.etaFor(position);
    e.setAuthor({ name: started ? '▶️ Çalmaya başlıyor' : '✅ Kuyruğa eklendi' })
      .setDescription([
        `${linkOf(first, 90)} \`${clock(first.duration)}\``,
        started ? null : `📍 Sıra: **#${position}**${eta ? ` · ⏳ yaklaşık ${clock(eta)} sonra` : ''}`,
      ].filter(Boolean).join('\n'));
  }
  const notes = [];
  if (blocked) notes.push(`🚫 ${blocked} şarkı yasaklı sanatçı yüzünden eklenmedi`);
  if (count < tracks.length) notes.push(`Kuyruk dolu: ${tracks.length - count} şarkı eklenemedi`);
  if (notes.length) e.setFooter({ text: `${notes.join(' • ')} • Boyoz Sistem` });
  return e;
}

// Favoriler / geçmiş gibi düz listeler
function trackLines(items, offset = 0) {
  return items.map((t, i) => `\`${offset + i + 1}.\` ${linkOf(t, 60)} \`${clock(t.duration)}\``).join('\n');
}

module.exports = { panel, nowPlaying, controls, queuePage, added, trackLines, clock, linkOf, plainTitle, LOOP, PER_PAGE };
