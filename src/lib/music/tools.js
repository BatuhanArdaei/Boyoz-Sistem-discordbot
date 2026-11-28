// Müzik için dış araçlar:
// - yt-dlp: YouTube / SoundCloud ve yüzlerce siteden ses indirir. İlk kullanımda resmi sürüm GitHub'dan bin/ klasörüne
//   indirilir (checksum doğrulanır) ve günde bir kez kendini günceller. YouTube sık değiştiği için güncel kalması şart.
// - ffmpeg: sesi Discord'un istediği Opus formatına çevirir, efekt ve ses seviyesini uygular (ffmpeg-static paketi).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const config = require('../../config');

const BIN_DIR = path.join(config.root, 'bin');
const LOCAL = path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
const ASSETS = {
  'win32-x64': 'yt-dlp.exe', 'win32-ia32': 'yt-dlp_x86.exe', 'win32-arm64': 'yt-dlp_arm64.exe',
  'linux-x64': 'yt-dlp_linux', 'linux-arm64': 'yt-dlp_linux_aarch64', 'linux-arm': 'yt-dlp_linux_armv7l',
  'darwin-x64': 'yt-dlp_macos', 'darwin-arm64': 'yt-dlp_macos',
};
// YouTube sunucunun IP'sini "bot" sanarsa: tarayıcıdan alınan cookies.txt buraya konur (README > Müzik)
const COOKIES = process.env.YTDLP_COOKIES || path.join(config.root, 'data', 'cookies.txt');
const FORMAT = 'bestaudio[acodec=opus]/bestaudio/best[height<=480]/best';

// ---------- ffmpeg ----------
let ffmpegReady = false;

function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const p = require('ffmpeg-static');
    if (p && fs.existsSync(p)) return p;
  } catch { /* paket yoksa sistemdeki ffmpeg denenir */ }
  return 'ffmpeg';
}

function ffmpegOk() {
  if (!ffmpegReady) {
    const r = spawnSync(ffmpegPath(), ['-version'], { windowsHide: true, timeout: 15000 });
    ffmpegReady = !r.error && r.status === 0;
  }
  return ffmpegReady;
}

// Dosyanın süresini (sn) ffmpeg'in çıktısındaki "Duration: 00:03:12.34" satırından okur
function probeDuration(file) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', '-i', file], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let out = '';
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const m = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      resolve(m ? Math.round(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) : null);
    });
  });
}

// ---------- yt-dlp kurulumu ----------
let installing = null;

async function install() {
  const asset = ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`yt-dlp bu sisteme otomatik kurulamıyor (${process.platform}/${process.arch}). Elle kurup .env.local içine YTDLP_PATH yaz.`);
  console.log(`[müzik] yt-dlp indiriliyor (${asset})...`);
  const [bin, sums] = await Promise.all([
    fetch(RELEASE + asset, { signal: AbortSignal.timeout(180000) }),
    fetch(`${RELEASE}SHA2-256SUMS`, { signal: AbortSignal.timeout(30000) }),
  ]);
  if (!bin.ok || !sums.ok) throw new Error(`yt-dlp indirilemedi (HTTP ${bin.status}/${sums.status}).`);
  const buf = Buffer.from(await bin.arrayBuffer());
  const expected = (await sums.text()).split('\n').map((l) => l.trim().split(/\s+/)).find(([, name]) => name === asset)?.[0];
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (!expected || expected.toLowerCase() !== actual) throw new Error('İndirilen yt-dlp doğrulanamadı (checksum uyuşmuyor).');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmp = `${LOCAL}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o755 });
  fs.renameSync(tmp, LOCAL);
  console.log('[müzik] yt-dlp hazır.');
  return LOCAL;
}

function binary() {
  if (process.env.YTDLP_PATH) return Promise.resolve(process.env.YTDLP_PATH);
  if (fs.existsSync(LOCAL)) return Promise.resolve(LOCAL);
  installing ??= install().finally(() => { installing = null; });
  return installing;
}

// ---------- yt-dlp çalıştırma ----------
function baseArgs() {
  const args = ['--ignore-config', '--no-warnings', '--no-progress', '--socket-timeout', '15'];
  // YouTube'un şifre çözme betikleri için JavaScript çalıştırıcı gerekir: botun kendi Node.js'i kullanılır.
  args.push('--js-runtimes', process.platform === 'win32' ? 'node' : `node:${process.execPath}`);
  const ff = ffmpegPath();
  if (path.isAbsolute(ff)) args.push('--ffmpeg-location', ff);
  if (fs.existsSync(COOKIES)) args.push('--cookies', COOKIES);
  return args;
}

function run(args, { timeout = 60000 } = {}) {
  return binary().then((bin) => new Promise((resolve, reject) => {
    const proc = spawn(bin, [...baseArgs(), ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { if (stderr.length < 20000) stderr += d; });
    const timer = setTimeout(() => { stderr += '\nERROR: zaman aşımı'; proc.kill(); }, timeout);
    proc.on('error', (err) => { clearTimeout(timer); reject(new Error(`yt-dlp çalıştırılamadı: ${err.message}`)); });
    proc.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  }));
}

// yt-dlp hata çıktısını kullanıcıya anlaşılır bir mesaja çevirir
function explain(stderr) {
  const err = (message, code) => Object.assign(new Error(message), { code });
  if (/confirm you.?re not a bot|sign in to confirm(?! your age)/i.test(stderr)) return err('YouTube bu sunucuyu bot sandı ve indirmeyi engelledi.', 'BOT');
  if (/confirm your age|age.restricted|inappropriate for some users/i.test(stderr)) return err('Yaş kısıtlamalı video, çalamıyorum.');
  if (/private video/i.test(stderr)) return err('Bu video gizli.');
  if (/HTTP Error 429|too many requests/i.test(stderr)) return err('YouTube çok fazla istek yüzünden geçici olarak engelledi, biraz sonra tekrar dene.');
  if (/unsupported url/i.test(stderr)) return err('Bu linki desteklemiyorum.');
  if (/video unavailable|not available|has been removed|account .* terminated/i.test(stderr)) return err('Video kullanılamıyor (silinmiş ya da bölge kısıtlı olabilir).');
  if (/zaman aşımı/.test(stderr)) return err('İşlem çok uzun sürdü (zaman aşımı).');
  const line = stderr.split('\n').find((l) => l.startsWith('ERROR:')) || stderr.trim().split('\n').pop() || 'bilinmeyen hata';
  return err(line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').slice(0, 200));
}

// Link / arama hakkında bilgi (indirmeden). flat: liste içindeki videoları tek tek açmadan hızlıca listeler.
async function info(target, { flat = false, limit = 0, timeout = 90000 } = {}) {
  const args = ['-J'];
  if (flat) args.push('--flat-playlist');
  args.push(...(limit ? ['--playlist-end', String(limit)] : ['--no-playlist']), target);
  const r = await run(args, { timeout });
  if (r.code !== 0) throw explain(r.stderr);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error('yt-dlp beklenmeyen bir yanıt verdi.');
  }
}

// Sesi <outBase>.<uzantı> olarak indirir, dosya yolunu döner.
async function download(target, outBase, { timeout = 5 * 60000 } = {}) {
  const r = await run([
    '-f', FORMAT, '--no-playlist', '--max-filesize', '300M', '--no-mtime',
    '-o', `${outBase.replace(/%/g, '%%')}.%(ext)s`, '--print', 'after_move:filepath', target,
  ], { timeout });
  if (r.code !== 0) throw explain(r.stderr);
  const printed = r.stdout.trim().split('\n').pop()?.trim();
  if (printed && fs.existsSync(printed)) return printed;
  // Yazdırılan yol okunamadıysa klasörde ara
  const dir = path.dirname(outBase);
  const name = path.basename(outBase);
  const found = fs.readdirSync(dir).find((f) => f.startsWith(`${name}.`) && !/\.(part|ytdl|tmp)$/.test(f));
  if (found) return path.join(dir, found);
  throw new Error('İndirme tamamlanamadı (dosya çok büyük ya da bozuk olabilir).');
}

// Açılışta yt-dlp'yi hazırla, sonra günde bir güncelle
async function update() {
  if (process.env.YTDLP_PATH || !fs.existsSync(LOCAL)) return;
  const r = await run(['-U'], { timeout: 180000 }).catch((err) => ({ stdout: '', stderr: err.message }));
  const out = `${r.stdout}\n${r.stderr}`;
  if (/Updated yt-dlp to|Updating to/i.test(out)) console.log('[müzik] yt-dlp güncellendi.');
  else if (/ERROR/i.test(out)) console.warn('[müzik] yt-dlp güncellenemedi:', out.trim().split('\n').pop());
}

function start() {
  setTimeout(() => {
    binary().then(update).catch((err) => console.warn('[müzik] yt-dlp hazırlanamadı:', err.message));
  }, 15000).unref();
  setInterval(() => update().catch(() => {}), 24 * 36e5).unref();
}

module.exports = { ffmpegPath, ffmpegOk, probeDuration, info, download, start };
