// Rythm tarzı ön ekli müzik komutları: !play, !p, !skip, !q, !np, !loop... (Discord'un 100 slash komut sınırı dolu olduğu için).
// Mesaj, slash komut etkileşimi gibi davranan küçük bir sarmalayıcıya çevrilir; /cal ve /muzik işleyicileri aynen kullanılır.
const { escapeMarkdown } = require('discord.js');
const db = require('../db');
const { isOwner } = require('../util');
const { base } = require('../embeds');
const { FILTERS } = require('./effects');
const music = require('./session');

const PREFIX = '!';
const int = (s) => (/^\d+$/.test(s || '') ? Number(s) : null);

// run: 'cal' ya da /muzik alt komutu. args: yazılan metinden seçenekler. need: zorunlu seçenek ve kullanım örneği.
const COMMANDS = [
  { names: ['play', 'p', 'cal', 'çal'], run: 'cal', args: (r) => ({ sarki: r }), need: ['sarki', '!play şarkı adı veya link'] },
  { names: ['playtop', 'pt'], run: 'cal', args: (r) => ({ sarki: r, sira: 'basa' }), need: ['sarki', '!playtop şarkı adı'] },
  { names: ['playskip', 'ps', 'playnow', 'pn'], run: 'cal', args: (r) => ({ sarki: r, sira: 'hemen' }), need: ['sarki', '!playskip şarkı adı'] },
  { names: ['skip', 's', 'next', 'gec', 'geç'], run: 'gec' },
  { names: ['skipto', 'st', 'atla'], run: 'atla', args: (r) => ({ sira: int(r) }), need: ['sira', '!skipto 3'] },
  { names: ['pause', 'dur'], run: 'dur' },
  { names: ['resume', 'devam'], run: 'dur', only: (s) => s?.isPaused(), otherwise: 'Müzik zaten çalıyor.' },
  { names: ['stop', 'leave', 'dc', 'disconnect', 'ayril'], run: 'ayril' },
  { names: ['join', 'summon', 'katil'], run: 'katil' },
  { names: ['queue', 'q', 'kuyruk'], run: 'kuyruk', args: (r) => ({ sayfa: int(r) }) },
  { names: ['nowplaying', 'np', 'simdi'], run: 'simdi' },
  { names: ['loop', 'repeat'], run: 'dongu', args: (r, s) => ({ mod: s?.loop === 'sarki' ? 'kapali' : 'sarki' }) },
  { names: ['queueloop', 'qloop', 'loopqueue'], run: 'dongu', args: (r, s) => ({ mod: s?.loop === 'kuyruk' ? 'kapali' : 'kuyruk' }) },
  { names: ['shuffle', 'karistir'], run: 'karistir' },
  { names: ['volume', 'vol', 'ses'], run: 'ses', args: (r) => ({ seviye: int(r) }), check: (v) => v.seviye == null || (v.seviye >= 1 && v.seviye <= 200) },
  { names: ['seek', 'sar'], run: 'sar', args: (r) => ({ zaman: r }), need: ['zaman', '!seek 1:30'] },
  { names: ['forward', 'fwd'], run: 'sar', args: (r) => ({ zaman: `+${r || '10'}` }) },
  { names: ['rewind', 'rwd'], run: 'sar', args: (r) => ({ zaman: `-${r || '10'}` }) },
  { names: ['replay', 'bastan'], run: 'bastan' },
  { names: ['remove', 'rm', 'cikar'], run: 'cikar', args: (r) => ({ sira: int(r) }), need: ['sira', '!remove 3'] },
  {
    names: ['move', 'm', 'tasi'], run: 'tasi', args: (r) => { const [a, b] = r.split(/\s+/); return { nereden: int(a), nereye: int(b) }; }, need: ['nereden', '!move 5 1'],
  },
  { names: ['clear', 'temizle'], run: 'temizle' },
  { names: ['removedupes', 'rmd'], run: 'tekrarlari-sil' },
  { names: ['leavecleanup', 'lc'], run: 'ayrilanlari-temizle' },
  { names: ['lyrics', 'ly', 'sozler'], run: 'sozler', args: (r) => ({ sarki: r || null }) },
  { names: ['search', 'ara'], run: 'ara', args: (r) => ({ sorgu: r }), need: ['sorgu', '!search şarkı adı'] },
  { names: ['autoplay', 'otomatik', 'kesfet', 'keşfet'], run: 'otomatik' },
  { names: ['like', 'grab', 'favori'], run: 'favori' },
  { names: ['liked', 'likes', 'favoriler'], run: 'favoriler', args: (r, s, m) => ({ kullanici: m.mentions.users.first() || null }) },
  { names: ['history', 'gecmis'], run: 'gecmis' },
  {
    names: ['effect', 'filter', 'efekt'], run: 'efekt', args: (r) => ({ efekt: r.toLowerCase().replace(/\s+/g, '') || null }),
    need: ['efekt', `!efekt ${Object.keys(FILTERS).join(' | ')}`], check: (v) => v.efekt in FILTERS,
  },
];
const BY_NAME = new Map(COMMANDS.flatMap((c) => c.names.map((n) => [n, c])));

// Mesajı etkileşim gibi gösterir: reply/deferReply/editReply/followUp ve options.get*() karşılıkları
function adapt(message, sub, values) {
  let sent = null;
  const clean = (p) => {
    const { flags, withResponse, ...rest } = typeof p === 'string' ? { content: p } : p;
    return rest;
  };
  const get = (name) => values[name] ?? null;
  return {
    member: message.member,
    user: message.author,
    guild: message.guild,
    channelId: message.channelId,
    channel: message.channel,
    client: message.client,
    deferred: false,
    replied: false,
    options: { getSubcommand: () => sub, getString: get, getInteger: get, getBoolean: get, getUser: get, getRole: get },
    async deferReply() {
      this.deferred = true;
      await message.channel.sendTyping().catch(() => {});
    },
    async reply(p) {
      this.replied = true;
      sent = await message.reply({ ...clean(p), allowedMentions: { repliedUser: false } });
      return p?.withResponse ? { resource: { message: sent } } : sent;
    },
    async editReply(p) {
      return sent ? sent.edit(clean(p)) : this.reply(p);
    },
    async followUp(p) {
      return message.channel.send(clean(p));
    },
  };
}

function blocked(userId, commandName) {
  if (isOwner(userId)) return null;
  const meta = db.data.meta;
  if (meta.blacklist.includes(userId)) return 'Botu kullanman yetkililer tarafından engellendi. 🚫';
  if (meta.maintenance) return '🛠️ Bot şu an **bakımda**. Biraz sonra tekrar dene!';
  if (meta.disabledCommands.includes(commandName)) return `\`/${commandName}\` komutu şu an kapalı.`;
  return null;
}

// Mesaj bir müzik komutuysa çalıştırır ve true döner
async function handle(message) {
  if (!message.content.startsWith(PREFIX)) return false;
  const [word, ...rest] = message.content.slice(PREFIX.length).trim().split(/\s+/);
  let cmd = BY_NAME.get((word || '').toLowerCase());
  if (!cmd) return false;
  const s = music.get(message.guild.id);
  const argText = rest.join(' ').trim();
  if (cmd.run === 'cal' && !argText && s?.isPaused()) cmd = BY_NAME.get('resume'); // Rythm gibi: boş !play devam ettirir

  const commandName = cmd.run === 'cal' ? 'cal' : 'muzik';
  const slash = message.client.commands.get(commandName);
  if (!slash) return false;
  const say = (text) => message.reply({ embeds: [base(0xed4245).setDescription(`❌ ${text}`)], allowedMentions: { repliedUser: false } }).catch(() => {});
  const stop = blocked(message.author.id, commandName);
  if (stop) return say(stop).then(() => true);
  if (cmd.only && s?.current && !cmd.only(s)) return say(cmd.otherwise).then(() => true);

  const values = cmd.args ? cmd.args(argText, s, message) : {};
  if (cmd.need && (values[cmd.need[0]] ?? '') === '') return say(`Kullanım: \`${escapeMarkdown(cmd.need[1])}\``).then(() => true);
  if (cmd.check && !cmd.check(values)) return say(`Geçersiz değer. Kullanım: \`${cmd.need?.[1] || `${PREFIX}${word} 1-200`}\``).then(() => true);

  const i = adapt(message, cmd.run, values);
  try {
    if (cmd.run === 'cal') await slash.execute(i, message.client);
    else await slash.handlers[cmd.run](i);
  } catch (err) {
    console.error(`[müzik] ${PREFIX}${word} hatası:`, err);
    await say('Komut çalışırken bir hata oluştu. 🥲');
  }
  return true;
}

module.exports = { handle, PREFIX, COMMANDS };
