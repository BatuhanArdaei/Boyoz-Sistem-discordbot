// Ses efektleri: ffmpeg filtre zinciri + çalma hızına etkisi (şarkının neresinde olduğumuzu doğru hesaplamak için).
const FILTERS = {
  kapali: { label: 'Kapalı', af: null, speed: 1 },
  bassboost: { label: 'Bass Boost', af: 'bass=g=10:f=110:w=0.6', speed: 1 },
  nightcore: { label: 'Nightcore', af: 'aresample=48000,asetrate=60000,aresample=48000', speed: 1.25 },
  slowed: { label: 'Slowed + Reverb', af: 'aresample=48000,asetrate=38400,aresample=48000,aecho=0.8:0.88:60:0.4', speed: 0.8 },
  '8d': { label: '8D Ses', af: 'apulsator=hz=0.08', speed: 1 },
  hizli: { label: 'Hızlı (1.25x)', af: 'atempo=1.25', speed: 1.25 },
  karaoke: { label: 'Karaoke', af: 'pan=stereo|c0=c0-c1|c1=c1-c0', speed: 1 },
};

// Ses seviyesi %100'ü geçerse veya bass boost açıksa patlamayı önlemek için sınırlayıcı eklenir.
function filterChain(filter, volume) {
  const parts = [FILTERS[filter]?.af, `volume=${(volume / 100).toFixed(2)}`];
  if (volume > 100 || filter === 'bassboost') parts.push('alimiter=limit=0.95');
  return parts.filter(Boolean).join(',');
}

module.exports = { FILTERS, filterChain };
