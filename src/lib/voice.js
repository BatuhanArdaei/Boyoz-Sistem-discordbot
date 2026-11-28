// Botun belirli bir ses kanalında sürekli durması. Bağlantı koparsa veya bot kanaldan atılırsa geri döner.
// Müzik de aynı bağlantıyı kullanır: müzik çalarken bekçi karışmaz, müzik bitince bot 7/24 kanalına döner.
const {
  joinVoiceChannel, getVoiceConnection, entersState, VoiceConnectionStatus,
} = require('@discordjs/voice');
const db = require('./db');

const WATCH_INTERVAL = 60 * 1000;
const music = () => require('./music/session'); // döngüsel bağımlılık olmasın diye geç yüklenir

// selfMute: 7/24 beklerken sessiz, müzik çalarken açık. music: false ise (7/24 ayarı) çalan müzik durdurulur.
async function join(guild, channelId, { selfMute = true, music: forMusic = false } = {}) {
  const channel = guild.channels.cache.get(channelId);
  if (!channel?.isVoiceBased()) throw new Error('Ses kanalı bulunamadı.');
  if (!forMusic) music().stop(guild.id);

  const existing = getVoiceConnection(guild.id);
  const alive = existing && existing.state.status !== VoiceConnectionStatus.Destroyed;
  if (alive && existing.joinConfig.channelId === channelId && existing.joinConfig.selfMute === selfMute) return existing;
  if (!channel.joinable && !(alive && existing.joinConfig.channelId === channelId)) throw new Error(`${channel.name} kanalına bağlanma iznim yok.`);

  let conn;
  if (alive) {
    // Var olan bağlantıyı taşı / ayarını değiştir (yeniden kurmaya gerek yok)
    existing.rejoin({ channelId, selfDeaf: true, selfMute });
    conn = existing;
  } else {
    conn = joinVoiceChannel({
      channelId, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: true, selfMute,
    });
    conn.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        // Kanal değişimi gibi kısa kopmalarda kendiliğinden toparlanır
        await Promise.race([
          entersState(conn, VoiceConnectionStatus.Signalling, 5000),
          entersState(conn, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy(); // gözetleyici bir sonraki turda yeniden bağlanır
      }
    });
    conn.on('error', (err) => console.warn('[ses] Bağlantı hatası:', err.message));
  }
  await entersState(conn, VoiceConnectionStatus.Ready, 20000).catch((err) => {
    if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
    throw new Error(`Ses kanalına bağlanılamadı: ${err.message}`);
  });
  return conn;
}

function leave(guildId) {
  if (music().isActive(guildId)) return; // müzik bitince zaten ayrılır (7/24 ayarı kalktığı için geri dönmez)
  getVoiceConnection(guildId)?.destroy();
}

async function check(client) {
  for (const [guildId, g] of Object.entries(db.data.guilds)) {
    const channelId = g.voice?.channelId;
    if (!channelId || music().isActive(guildId)) continue;
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    const conn = getVoiceConnection(guildId);
    const inChannel = guild.members.me?.voice.channelId === channelId;
    if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed && inChannel) continue;
    try {
      await join(guild, channelId);
    } catch (err) {
      console.warn(`[ses] ${guild.name}: ${err.message}`);
    }
  }
}

function start(client) {
  setTimeout(() => check(client), 5000);
  setInterval(() => check(client), WATCH_INTERVAL);
}

module.exports = { start, join, leave, check };
