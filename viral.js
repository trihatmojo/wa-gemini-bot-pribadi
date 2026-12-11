import fs from 'node:fs';
import sharp from 'sharp';

const SVG_XMLNS = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8').match(/xmlns="[^"]+"/)?.[0] || '';
const svgWrap = (inner) => `<svg width="512" height="512" ${SVG_XMLNS}>${inner}</svg>`;
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function estWidth(str, fsPx) {
  let u = 0;
  for (const ch of String(str || '')) {
    if ('WM@%mw'.includes(ch)) u += 0.86;
    else if ("ilI1tfr.,!'`:;| ".includes(ch)) u += 0.36;
    else if (ch >= 'A' && ch <= 'Z') u += 0.72;
    else u += 0.63;
  }
  return u * fsPx;
}

function wrapPx(text, fsPx, maxW, maxLines = 8) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return ['...'];
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (estWidth(w, fsPx) > maxW) return null;
    const cand = cur ? `${cur} ${w}` : w;
    if (estWidth(cand, fsPx) <= maxW) cur = cand;
    else { if (cur) lines.push(cur); cur = w; if (lines.length >= maxLines) return null; }
  }
  if (cur) lines.push(cur);
  return lines.length <= maxLines ? lines : null;
}

export function fitTextLayout(text, { maxWidth = 420, maxHeight = 420, maxFontSize = 82, minFontSize = 24, lineHeightRatio = 1.15, maxLines = 8 } = {}) {
  const clean = String(text || '...').trim();
  for (let fsPx = maxFontSize; fsPx >= minFontSize; fsPx -= 2) {
    const lines = wrapPx(clean, fsPx, maxWidth, maxLines);
    if (!lines) continue;
    const lh = Math.round(fsPx * lineHeightRatio);
    if (lines.length * lh <= maxHeight) return { fontSize: fsPx, lineHeight: lh, lines };
  }
  const maxC = Math.max(8, Math.floor(maxWidth / (minFontSize * 0.65)));
  const lines = [];
  let buf = clean;
  while (buf.length && lines.length < maxLines) { lines.push(buf.slice(0, maxC)); buf = buf.slice(maxC).trim(); }
  return { fontSize: minFontSize, lineHeight: Math.round(minFontSize * lineHeightRatio), lines: lines.length ? lines : ['...'] };
}

function bratSvg(lines, fsPx, lh, bg = '#ffffff', fg = '#09090b') {
  const sy = Math.round((512 - lines.length * lh) / 2 + fsPx * 0.82);
  const t = lines.map((l, i) => `<text x="256" y="${sy + i * lh}" text-anchor="middle" fill="${fg}" font-size="${fsPx}" font-weight="500" letter-spacing="-1" font-family="Arial, Helvetica, DejaVu Sans, sans-serif">${esc(l)}</text>`).join('');
  return svgWrap(`<rect width="512" height="512" rx="26" fill="${bg}"/>${t}`);
}

export async function makeStyledTextStickerV53(text, style = 'brat', senderName = 'User') {
  const clean = String(text || 'Halo').trim().slice(0, 160);
  let svg = '';
  if (style === 'quote') {
    const lay = fitTextLayout(clean, { maxWidth: 376, maxHeight: 280, maxFontSize: 32, minFontSize: 20, lineHeightRatio: 1.3, maxLines: 7 });
    const bh = Math.min(440, Math.max(168, 92 + lay.lines.length * lay.lineHeight + 24));
    const by = Math.floor((512 - bh) / 2);
    const t = lay.lines.map((l, i) => `<text x="68" y="${by + 92 + i * lay.lineHeight}" fill="#f8fafc" font-size="${lay.fontSize}" font-family="DejaVu Sans, Arial, sans-serif">${esc(l)}</text>`).join('');
    svg = svgWrap(`<rect width="512" height="512" fill="rgba(0,0,0,0)"/><rect x="36" y="${by}" width="440" height="${bh}" rx="28" fill="#182229" stroke="#25d366" stroke-width="3.5"/><text x="68" y="${by + 46}" fill="#25d366" font-size="24" font-weight="bold" font-family="DejaVu Sans, Arial, sans-serif">${esc(String(senderName || 'User').slice(0, 22))}</text>${t}`);
  } else if (style === 'neon') {
    const lay = fitTextLayout(clean, { maxWidth: 400, maxHeight: 380, maxFontSize: 66, minFontSize: 24, lineHeightRatio: 1.22, maxLines: 7 });
    const sy = Math.round((512 - lay.lines.length * lay.lineHeight) / 2 + lay.fontSize * 0.8);
    const t = lay.lines.map((l, i) => `<text x="256" y="${sy + i * lay.lineHeight}" text-anchor="middle" fill="#38bdf8" stroke="#0ea5e9" stroke-width="1" font-size="${lay.fontSize}" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">${esc(l)}</text>`).join('');
    svg = svgWrap(`<rect x="16" y="16" width="480" height="480" rx="48" fill="#0b1120" stroke="#a855f7" stroke-width="10"/>${t}`);
  } else {
    const lay = fitTextLayout(clean.toLowerCase());
    svg = bratSvg(lay.lines, lay.fontSize, lay.lineHeight, style === 'bratgreen' ? '#8ACE00' : '#ffffff');
  }
  let p = sharp(Buffer.from(svg)).resize(512, 512);
  if (style === 'brat' || style === 'bratgreen') p = p.blur(0.55);
  return p.webp({ quality: 86 }).toBuffer();
}

export async function makeAnimatedBratSticker(text, bg = '#ffffff') {
  const words = String(text || 'halo').trim().toLowerCase().slice(0, 140).split(/\s+/).filter(Boolean).slice(0, 12);
  if (!words.length) words.push('halo');
  const fullLay = fitTextLayout(words.join(' '));
  const steps = words.length === 1
    ? Array.from({ length: Math.min(6, words[0].length) }, (_, i) => words[0].slice(0, Math.ceil(((i + 1) * words[0].length) / Math.min(6, words[0].length))))
    : words.map((_, i) => words.slice(0, i + 1).join(' '));
  const frames = [];
  const delays = [];
  for (let i = 0; i < steps.length; i++) {
    const lines = wrapPx(steps[i], fullLay.fontSize, 420, 8) || [steps[i]];
    frames.push(await sharp(Buffer.from(bratSvg(lines, fullLay.fontSize, fullLay.lineHeight, bg))).resize(512, 512).blur(0.55).ensureAlpha().raw().toBuffer());
    delays.push(i === steps.length - 1 ? 1800 : 420);
  }
  return sharp(Buffer.concat(frames), { raw: { width: 512, height: 512 * frames.length, channels: 4, pages: frames.length, pageHeight: 512 } }).webp({ quality: 76, effort: 4, loop: 0, delay: delays }).toBuffer();
}

export async function makeAnimatedAttpSticker(text) {
  const lay = fitTextLayout(String(text || 'HALO').trim().slice(0, 90), { maxWidth: 420, maxHeight: 400, maxFontSize: 78, minFontSize: 26, lineHeightRatio: 1.18, maxLines: 6 });
  const sy = Math.round((512 - lay.lines.length * lay.lineHeight) / 2 + lay.fontSize * 0.8);
  const colors = ['#ff2a6d', '#ff9f1c', '#ffe600', '#00f5d4', '#38bdf8', '#c084fc'];
  const frames = [];
  for (const c of colors) {
    const t = lay.lines.map((l, i) => `<text x="256" y="${sy + i * lay.lineHeight}" text-anchor="middle" fill="${c}" stroke="#000" stroke-width="10" paint-order="stroke" stroke-linejoin="round" font-size="${lay.fontSize}" font-weight="900" font-family="DejaVu Sans, Arial, sans-serif">${esc(l)}</text>`).join('');
    frames.push(await sharp(Buffer.from(svgWrap(`<rect width="512" height="512" fill="rgba(0,0,0,0)"/>${t}`))).resize(512, 512).ensureAlpha().raw().toBuffer());
  }
  return sharp(Buffer.concat(frames), { raw: { width: 512, height: 512 * frames.length, channels: 4, pages: frames.length, pageHeight: 512 } }).webp({ quality: 78, effort: 4, loop: 0, delay: colors.map(() => 140) }).toBuffer();
}

const hashStr = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return Math.abs(h >>> 0); };
const bar = (p) => '🟩'.repeat(Math.round(p / 10)) + '⬜'.repeat(10 - Math.round(p / 10));

const KHODAM = [
  ['Macan Putih Pemalas', 'Api', 'Suka tidur siang tapi auranya bikin segan'],
  ['Kulkas 2 Pintu', 'Es', 'Dingin di luar, nyimpen kejutan di dalam'],
  ['Tutup Tupperware Ilang', 'Angin', 'Misterius, bikin emak panik'],
  ['Naga Indosiar', 'Petir', 'Dramatis tiap masuk ruangan'],
  ['Kucing Oren Preman', 'Api', 'Nekat, pemberani, penguasa gang'],
  ['Rawa Rontek WiFi', 'Sinyal', 'Koneksi batin kuat, anti lemot'],
  ['Cireng Isi Keju', 'Tanah', 'Kenyal hadapi masalah, lumer dipuji'],
  ['Sapu Lidi Terbang', 'Angin', 'Cepat bersih-bersih drama'],
  ['Tuyul Crypto', 'Emas', 'Hobi mantau chart hijau jam 2 pagi'],
  ['Biawak Gaming', 'Petir', 'Refleks cepat, jago clutch detik akhir'],
  ['Pocong Overthinking', 'Bayangan', 'Mikirin chat yang belum dibales'],
  ['Elang Jawa Sigma', 'Langit', 'Fokus tinggi, tatapan tajam'],
  ['Tahu Bulat Dadakan', 'Api', 'Ide brilian selalu muncul mendadak'],
  ['Rice Cooker Warm', 'Api', 'Selalu bikin orang sekitar nyaman'],
  ['Singa Introvert', 'Emas', 'Diam-diam menghanyutkan, sekali gerak jadi']
];

const PANTUN = [
  'Jalan-jalan ke Kota Blitar,\nJangan lupa membeli duku.\nKalau kamu lagi pintar,\nBoleh dong ajarin aku mencintaimu.',
  'Beli bakso di pinggir jalan,\nMakannya pakai saus tomat.\nWalau tanggal tua bikin deg-degan,\nTetap senyum biar rezeki merapat!',
  'Minum kopi di pagi hari,\nDitemani gorengan hangat.\nKalau hidup terasa berat sekali,\nIstirahat bentar, kamu sudah hebat!'
];

const QUOTES = [
  '"Pelan-pelan nggak apa-apa, yang penting nggak berhenti melangkah."',
  '"Jangan bandingkan bab 1 hidupmu dengan bab 20 orang lain."',
  '"Fokus jadi lebih baik 1% setiap hari, setahun lagi kamu bakal kaget lihat hasilnya."'
];

export const isViralFriendCommand = (lower) =>
  ['/s', '/stiker', '/sticker', '/scircle', '/toimg', '/pantun', '/quotes'].includes(lower) ||
  ['/brat ', '/bratgreen ', '/bratvid ', '/bratgif ', '/bratvidgreen ', '/bratgifgreen ', '/attp ', '/qc ', '/stikerteks ', '/meme ', '/cekkhodam ', '/cekjodoh ', '/cekcantik ', '/cekganteng ', '/tr ', '/qr '].some((p) => lower.startsWith(p));

export async function handleViralCommands(sock, msg, jid, text, deps) {
  const { getQuotedMessage, downloadMediaMessage, pushActivity, callModelWithFallback } = deps;
  const lower = text.toLowerCase();

  if (lower === '/menu' || lower === '/help') {
    await sock.sendMessage(jid, { text: `⚡ *NEON MULTI-AGENT & VIRAL WA BOT v5.3*\n\n🧠 *Multi-Agent AI (5 Agen + XHIGH):*\n• */multi <tugas>* · */ai <tugas>* · */riset <topik>*\n• */belajar <materi/foto>* · */ringkas <URL/foto/PDF>*\n\n🎬 *Stiker Animasi & Anti-Kepotong TikTok:*\n• */bratvid <teks>* — Stiker Brat ANIMASI teks muncul 1-1! 🔥\n• */bratvidgreen <teks>* — Brat Hijau ANIMASI 1-1! 💚\n• */attp <teks>* — Stiker teks Rainbow animasi 🌈\n• */brat <teks>* · */bratgreen <teks>* · */qc <teks>* · */stikerteks <teks>*\n• */s* (foto->stiker) · */scircle* (bulat) · */meme atas | bawah* · */toimg*\n\n🔥 *Viral TikTok & Utilitas (0 Kuota AI):*\n• */cekkhodam <nama>* · */cekjodoh nama1 | nama2*\n• */cekcantik <nama>* · */cekganteng <nama>* · */pantun* · */quotes*\n• */tr <bahasa> <teks>* · */qr <teks>*\n\n📁 *File Studio:* */buatfile* · */editfile* · */files*\n⚙️ *Kontrol:* */off* · */on* · */status* · */re-pair*` });
    return true;
  }
  if (lower.startsWith('/bratvid ') || lower.startsWith('/bratgif ')) {
    const c = text.slice(text.indexOf(' ') + 1).trim(); if (!c) return true;
    pushActivity('STICKER:ANIM', `Brat 1-1: ${c}`);
    await sock.sendMessage(jid, { sticker: await makeAnimatedBratSticker(c, '#ffffff') }, { quoted: msg });
    return true;
  }
  if (lower.startsWith('/bratvidgreen ') || lower.startsWith('/bratgifgreen ')) {
    const c = text.slice(text.indexOf(' ') + 1).trim(); if (!c) return true;
    pushActivity('STICKER:ANIM', `Brat green 1-1: ${c}`);
    await sock.sendMessage(jid, { sticker: await makeAnimatedBratSticker(c, '#8ACE00') }, { quoted: msg });
    return true;
  }
  if (lower.startsWith('/attp ')) {
    const c = text.slice(6).trim(); if (!c) return true;
    pushActivity('STICKER:ATTP', c);
    await sock.sendMessage(jid, { sticker: await makeAnimatedAttpSticker(c) }, { quoted: msg });
    return true;
  }
  if (['/brat ', '/bratgreen ', '/qc ', '/stikerteks '].some((p) => lower.startsWith(p))) {
    const style = lower.startsWith('/qc ') ? 'quote' : lower.startsWith('/stikerteks ') ? 'neon' : lower.startsWith('/bratgreen ') ? 'bratgreen' : 'brat';
    const c = text.slice(text.indexOf(' ') + 1).trim(); if (!c) return true;
    pushActivity('STICKER', `${style}: ${c}`);
    await sock.sendMessage(jid, { sticker: await makeStyledTextStickerV53(c, style, msg.pushName || 'User') }, { quoted: msg });
    return true;
  }
  if (lower === '/scircle') {
    const t = msg.message?.imageMessage ? msg : getQuotedMessage(msg);
    if (!t?.message?.imageMessage) { await sock.sendMessage(jid, { text: '⭕ Kirim/balas foto dengan */scircle*' }, { quoted: msg }); return true; }
    const buf = await downloadMediaMessage(t, 'buffer', {});
    const mask = Buffer.from(svgWrap('<circle cx="256" cy="256" r="248" fill="#fff"/>'));
    await sock.sendMessage(jid, { sticker: await sharp(buf).resize(512, 512, { fit: 'cover' }).composite([{ input: mask, blend: 'dest-in' }]).webp({ quality: 85 }).toBuffer() }, { quoted: msg });
    return true;
  }
  if (lower.startsWith('/meme ')) {
    const t = msg.message?.imageMessage ? msg : getQuotedMessage(msg);
    if (!t?.message?.imageMessage) { await sock.sendMessage(jid, { text: '😂 Kirim/balas foto dengan */meme atas | bawah*' }, { quoted: msg }); return true; }
    const [topTxt = '', botTxt = ''] = text.slice(6).split('|').map((s) => s.trim().toUpperCase().slice(0, 50));
    const buf = await downloadMediaMessage(t, 'buffer', {});
    const tl = fitTextLayout(topTxt || ' ', { maxWidth: 460, maxHeight: 110, maxFontSize: 44, minFontSize: 22, lineHeightRatio: 1.12, maxLines: 2 });
    const bl = fitTextLayout(botTxt || ' ', { maxWidth: 460, maxHeight: 110, maxFontSize: 44, minFontSize: 22, lineHeightRatio: 1.12, maxLines: 2 });
    const tSvg = topTxt ? tl.lines.map((l, i) => `<text x="256" y="${54 + i * tl.lineHeight}" text-anchor="middle" fill="#fff" stroke="#000" stroke-width="6" paint-order="stroke" font-size="${tl.fontSize}" font-weight="900" font-family="DejaVu Sans, Arial, sans-serif">${esc(l)}</text>`).join('') : '';
    const bSy = 486 - (bl.lines.length - 1) * bl.lineHeight;
    const bSvg = botTxt ? bl.lines.map((l, i) => `<text x="256" y="${bSy + i * bl.lineHeight}" text-anchor="middle" fill="#fff" stroke="#000" stroke-width="6" paint-order="stroke" font-size="${bl.fontSize}" font-weight="900" font-family="DejaVu Sans, Arial, sans-serif">${esc(l)}</text>`).join('') : '';
    await sock.sendMessage(jid, { sticker: await sharp(buf).resize(512, 512, { fit: 'cover' }).composite([{ input: Buffer.from(svgWrap(`${tSvg}${bSvg}`)) }]).webp({ quality: 85 }).toBuffer() }, { quoted: msg });
    return true;
  }
  if (lower.startsWith('/cekkhodam ')) {
    const nama = text.slice(11).trim(); if (!nama) return true;
    const h = hashStr(`${nama.toLowerCase()}::${new Date().toISOString().slice(0, 10)}`);
    const [k, el, d] = KHODAM[h % KHODAM.length]; const pwr = 40 + (h % 61);
    await sock.sendMessage(jid, { text: `🐉 *CEK KHODAM*\n\n👤 Nama: *${nama}*\n✨ Khodam: *${k}*\n🔮 Elemen: *${el}*\n⚡ Kesaktian: *${pwr}%*\n${bar(pwr)}\n\n💬 _"${d}"_` }, { quoted: msg });
    return true;
  }
  if (lower.startsWith('/cekjodoh ')) {
    const [n1, n2] = text.slice(10).split('|').map((s) => s.trim()).filter(Boolean);
    if (!n1 || !n2) { await sock.sendMessage(jid, { text: '💘 Format: */cekjodoh Nama 1 | Nama 2*' }, { quoted: msg }); return true; }
    const pct = 15 + (hashStr([n1.toLowerCase(), n2.toLowerCase()].sort().join('::')) % 86);
    const v = pct >= 85 ? 'Jodoh banget! Tinggal sebar undangan 💍' : pct >= 65 ? 'Cocok nih, jaga komunikasi ✨' : pct >= 45 ? 'Lumayan cocok, butuh usaha ekstra ☕' : 'Cocoknya jadi bestie dulu 😅';
    await sock.sendMessage(jid, { text: `💘 *CEK JODOH*\n\n❤️ *${n1}* + *${n2}*\n📊 Kecocokan: *${pct}%*\n${bar(pct)}\n\n💬 _${v}_` }, { quoted: msg });
    return true;
  }
  if (lower.startsWith('/cekcantik ') || lower.startsWith('/cekganteng ')) {
    const isC = lower.startsWith('/cekcantik '); const nama = text.slice(isC ? 11 : 12).trim(); if (!nama) return true;
    const pct = 50 + (hashStr(`${isC ? 'c' : 'g'}::${nama.toLowerCase()}::${new Date().toISOString().slice(0, 10)}`) % 51);
    await sock.sendMessage(jid, { text: `✨ *METERAN ${isC ? 'KECANTIKAN' : 'KEGANTENGAN'}*\n\n👤 *${nama}*: *${pct}%*\n${bar(pct)}` }, { quoted: msg });
    return true;
  }
  if (lower === '/pantun') { await sock.sendMessage(jid, { text: `🎭 *Pantun:*\n\n${PANTUN[Math.floor(Math.random() * PANTUN.length)]}` }, { quoted: msg }); return true; }
  if (lower === '/quotes') { await sock.sendMessage(jid, { text: `💭 *Quotes:*\n\n_${QUOTES[Math.floor(Math.random() * QUOTES.length)]}_` }, { quoted: msg }); return true; }
  if (lower === '/re-pair' && msg.key.fromMe) {
    await sock.sendMessage(jid, { text: '🔄 Mereset sesi WhatsApp & meminta kode pairing baru...' });
    try { fs.rmSync('./auth_info', { recursive: true, force: true }); } catch {}
    setTimeout(() => process.exit(0), 1500); return true;
  }
  if (lower.startsWith('/tr ')) {
    const rest = text.slice(4).trim(); const sp = rest.indexOf(' ');
    if (sp === -1) { await sock.sendMessage(jid, { text: '🌐 Format: */tr en halo apa kabar*' }, { quoted: msg }); return true; }
    const lang = rest.slice(0, sp).trim(); const phrase = rest.slice(sp + 1).trim();
    const out = await callModelWithFallback(`Terjemahkan secara natural ke bahasa "${lang}" (hanya keluarkan hasil terjemahannya): ${phrase}`, { temperature: 0.2, maxOutputTokens: 1024 }, 'LOW');
    await sock.sendMessage(jid, { text: `🌐 *Terjemahan (${lang}):*\n${(out?.res?.text || '⚠️ Gagal menerjemahkan.').trim()}` }, { quoted: msg });
    return true;
  }
  return false;
}
