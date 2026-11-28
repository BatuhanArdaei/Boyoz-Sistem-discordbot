// /cal: Şarkı açar. İsim yazılırsa YouTube'da arar (yazarken öneri çıkar), link olarak YouTube video/liste,
// Spotify şarkı/albüm/liste, SoundCloud ve yt-dlp'nin desteklediği diğer siteler çalışır.
const { SlashCommandBuilder, InteractionContextType } = require('discord.js');
const music = require('../../lib/music/session');
const sources = require('../../lib/music/sources');
const ui = require('../../lib/music/ui');
const { reply, replyFail, fail } = require('../../lib/embeds');
const { truncate } = require('../../lib/util');

// /cal ve /play aynı komuttur (Rythm alışkanlığı için /play de var)
const build = (name, description) => new SlashCommandBuilder()
  .setName(name)
  .setDescription(description)
  .setContexts(InteractionContextType.Guild)
  .addStringOption((o) => o.setName('sarki').setDescription('Şarkı adı veya link (liste linki de olur)').setRequired(true).setAutocomplete(true).setMaxLength(500))
  .addStringOption((o) => o.setName('sira').setDescription('Kuyrukta nereye eklensin? (varsayılan: sona)').addChoices(
    { name: 'Sona ekle', value: 'sona' },
    { name: 'Sıradaki olsun', value: 'basa' },
    { name: 'Hemen çal (çalanı geçer)', value: 'hemen' },
  ));

const cal = {
  data: build('cal', '🎵 Şarkı çalar: adını yaz ya da YouTube / Spotify / SoundCloud linki yapıştır.'),

  async autocomplete(interaction) {
    const q = interaction.options.getFocused().trim();
    if (q.length < 2 || /^https?:\/\//i.test(q)) return interaction.respond([]);
    const list = (await sources.suggest(q)).filter((t) => !music.banned(interaction.guildId, t));
    return interaction.respond(list.slice(0, 10).map((t) => ({
      name: truncate(`${t.title} — ${t.author || 'YouTube'} (${ui.clock(t.duration)})`, 100),
      value: t.url,
    })));
  },

  async execute(interaction) {
    const query = interaction.options.getString('sarki', true).trim();
    const mode = interaction.options.getString('sira') || 'sona';
    const blocked = music.joinCheck(interaction.member);
    if (blocked) return replyFail(interaction, blocked);
    if (mode === 'hemen' && music.get(interaction.guild.id)?.current && !music.isDJ(interaction.member)) {
      return replyFail(interaction, music.djError(interaction.guild));
    }

    await interaction.deferReply();
    const publicFail = (text) => reply(interaction, fail(text), { ephemeral: false });
    let result;
    try {
      result = await sources.resolve(query);
    } catch (err) {
      return publicFail(err.message);
    }
    const tracks = result.tracks.map((t) => ({ ...t, requester: interaction.user.id }));
    try {
      const r = await music.enqueue(interaction.member, interaction.channelId, tracks, mode);
      if (!r.count) return publicFail(`Kuyruk dolu (en fazla ${music.MAX_QUEUE} şarkı).`);
      return reply(interaction, ui.added(r.s, r.tracks, result.playlist, r), { ephemeral: false });
    } catch (err) {
      return publicFail(err.message);
    }
  },
};

const play = { ...cal, data: build('play', '🎵 Şarkı çalar (/cal ile aynı): adını yaz ya da YouTube / Spotify / SoundCloud linki yapıştır.') };

module.exports = [cal, play];
