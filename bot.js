// SMC Fırsat Botu — GitHub Actions'ta 5 dakikada bir çalışır, yeni fırsatları Telegram'a gönderir.
// Gerekli secret: TELEGRAM_BOT_TOKEN. Opsiyonel: TELEGRAM_CHAT_ID, GEMINI_API_KEY, TWELVEDATA_API_KEY.
const fs = require('fs');
const E = require('./engine.js');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const GEMINI = process.env.GEMINI_API_KEY || '';
const TDKEY = process.env.TWELVEDATA_API_KEY || '';
const TFS = (process.env.SCAN_TFS || '15m,4h').split(',').map(s => s.trim());
const SITE = 'https://borakalkan00.github.io/smc-simulator/';
const STATE_FILE = 'state/state.json';
const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api.binance.us'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return { sent: {}, lastTd: 0 }; } }
function saveState(st) { fs.mkdirSync('state', { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(st)); }

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return r.json();
}
async function chatId(st) {
  if (process.env.TELEGRAM_CHAT_ID) return process.env.TELEGRAM_CHAT_ID;
  if (st.chatId) return st.chatId;
  const u = await tg('getUpdates', {});
  if (!u.ok) console.log('getUpdates hatası:', u.description);
  const msgs = (u.result || []).map(x => x.message || x.channel_post).filter(Boolean);
  if (msgs.length) { st.chatId = String(msgs[msgs.length - 1].chat.id); return st.chatId; }
  return null;
}

let binanceHost = null;
async function binanceGet(path) {
  const hosts = binanceHost ? [binanceHost] : BINANCE_HOSTS;
  for (const h of hosts) {
    try { const r = await fetch(h + path); if (r.ok) { binanceHost = h; return await r.json(); } console.log(h, r.status); } catch (e) { console.log(h, e.message); }
  }
  throw new Error('Binance erişilemedi');
}
async function cryptoUniverse() {
  const t = await binanceGet('/api/v3/ticker/24hr');
  return t.filter(x => x.symbol.endsWith('USDT') && !E.CRYPTO_EXCLUDE.test(x.symbol) && +x.quoteVolume > 0)
    .sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, E.SCAN.cryptoCount).map(x => x.symbol);
}
async function binanceCandles(sym, tf) {
  const k = await binanceGet(`/api/v3/klines?symbol=${sym}&interval=${tf}&limit=1000`);
  const C = { o: [], h: [], l: [], c: [] };
  k.slice(0, -1).forEach(x => { C.o.push(+x[1]); C.h.push(+x[2]); C.l.push(+x[3]); C.c.push(+x[4]); });
  C.last = +k[k.length - 1][4];
  return C;
}
async function tdCandles(sym, tf) {
  const iv = { '15m': '15min', '1h': '1h', '4h': '4h' }[tf];
  const r = await fetch(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(sym)}&interval=${iv}&outputsize=1000&apikey=${encodeURIComponent(TDKEY)}`);
  const j = await r.json();
  if (j.status !== 'ok' || !j.values) throw new Error(j.message || 'Twelve Data hatası');
  const C = { o: [], h: [], l: [], c: [] };
  j.values.slice().reverse().forEach(x => { C.o.push(+x.open); C.h.push(+x.high); C.l.push(+x.low); C.c.push(+x.close); });
  C.last = C.c[C.c.length - 1];
  return C;
}

async function askNews(asset, tf) {
  const now = new Date().toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' });
  const prompt = `Şu an ${now} (İstanbul saati). Varlık: ${asset}. Grafik zaman dilimi: ${tf}.
Google Search ile araştır: 1) bu varlığı etkileyen son 48 saatin önemli haberleri, 2) önümüzdeki 24 saatteki yüksek etkili ekonomik takvim olayları ve saatleri.
Neden-sonuç zinciriyle düşün: her haber bu varlığı neden ve hangi yöne iter, piyasa bunu fiyatladı mı. Uydurma.
Yalnızca şu JSON'u döndür: {"newsBias":"BULLISH|BEARISH|NEUTRAL","strength":"WEAK|MEDIUM|STRONG","highImpactSoon":true/false,"nextEvent":"olay ve saat ya da boş","nextEventHours":sayı veya null,"summary":"2-3 cümle sade Türkçe"}`;
  for (const model of ['gemini-3-flash-preview', 'gemini-2.5-flash']) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.3 } })
      });
      if (!r.ok) { console.log('gemini', model, r.status); continue; }
      const j = await r.json();
      const txt = (j?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
      if (a >= 0 && b > a) return JSON.parse(txt.slice(a, b + 1));
    } catch (e) { console.log('gemini', e.message); }
  }
  return null;
}

const fmt = n => Math.abs(n) >= 10 ? n.toFixed(2) : n.toFixed(Math.abs(n) >= 1 ? 4 : 6);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

(async () => {
  const DRY = !TOKEN;
  if (DRY) console.log('TELEGRAM_BOT_TOKEN yok: deneme modu, mesaj gönderilmeyecek.');
  const st = loadState();
  const cid = DRY ? null : await chatId(st);
  if (!DRY && !cid) { console.log('Chat ID bulunamadı: Telegram\'da bota /start yaz.'); saveState(st); return; }
  if (!DRY && !st.welcomed) {
    await tg('sendMessage', { chat_id: cid, text: '✅ SMC Fırsat Botu bağlandı. Piyasayı ~5 dakikada bir tarayıp sadece kurala uyan ve geçmişte artı vermiş fırsatları buraya göndereceğim.' });
    st.welcomed = true;
  }

  const found = [];
  for (const tf of TFS) {
    try {
      const syms = await cryptoUniverse();
      for (let i = 0; i < syms.length; i += 8) {
        await Promise.all(syms.slice(i, i + 8).map(async s => {
          try { found.push(Object.assign(E.analyzeSymbol(s, await binanceCandles(s, tf), 0.001, tf), { tf, market: 'Kripto' })); } catch (e) { console.log(s, e.message); }
        }));
      }
    } catch (e) { console.log('kripto', e.message); }
  }
  // Twelve Data: ücretsiz kota için saatte bir
  if (TDKEY && Date.now() - (st.lastTd || 0) > 55 * 60 * 1000) {
    st.lastTd = Date.now();
    const tf = TFS.includes('1h') ? '1h' : TFS[TFS.length - 1];
    for (let i = 0; i < E.TD_SYMBOLS.length; i++) {
      const s = E.TD_SYMBOLS[i];
      try { found.push(Object.assign(E.analyzeSymbol(s, await tdCandles(s, tf), 0.0005, tf), { tf, market: s.includes('/') ? 'Altın/Forex' : 'Nasdaq' })); } catch (e) { console.log(s, e.message); }
      if (i < E.TD_SYMBOLS.length - 1) await sleep(8000);
    }
  }

  const now = Date.now();
  for (const k of Object.keys(st.sent)) if (now - st.sent[k] > 4 * 864e5) delete st.sent[k];
  const good = found.filter(x => x.cand && x.stats.n >= E.SCAN.minSamples && x.stats.exp > 0).sort((a, b) => b.stats.exp - a.stats.exp);
  console.log(`taranan: ${found.length}, uygun: ${good.length}, binance: ${binanceHost}`);

  if (DRY) { good.slice(0, 5).forEach(x => console.log('aday', x.sym, x.tf, x.cand.dir, x.stats)); return; }
  let sentCount = 0;
  for (const x of good) {
    const e = x.cand, key = `${x.sym}|${x.tf}|${e.dir}|${e.entry.toPrecision(6)}`;
    if (st.sent[key] || sentCount >= 3) continue;
    const long = e.dir === 1;
    let news = null, block = [];
    if (GEMINI) { news = await askNews(x.sym, x.tf); if (news) block = E.newsReasons(news, long); }
    st.sent[key] = now;
    if (block.length) { console.log('haber nedeniyle atlandı', x.sym, block); continue; }
    const q = new URLSearchParams({ sym: x.sym, tf: x.tf, dir: e.dir, e: e.entry, sl: e.sl, tp: e.tp, p: x.price, n: x.stats.n, w: x.stats.winRate, x: x.stats.exp.toFixed(3), d: x.stats.days });
    const waitH = Math.round(E.SCAN.waitBars * E.TF_HOURS[x.tf]);
    const text = `${long ? '🟢 AL LİMİT' : '🔴 SAT LİMİT'} — <b>${esc(x.sym)}</b> (${x.tf}, ${x.market})

Limit giriş: <b>${fmt(e.entry)}</b>
Stop: <b>${fmt(e.sl)}</b>
Hedef: <b>${fmt(e.tp)}</b>  (risk/ödül 1:2)
Şu anki fiyat: ${fmt(x.price)}

📊 Geçmiş test: ${x.stats.n} işlem, %${x.stats.winRate} hedef, ort. ${x.stats.exp >= 0 ? '+' : ''}${x.stats.exp.toFixed(2)}R
${news ? `📰 ${esc(news.summary)}${news.nextEvent ? `\n📅 ${esc(news.nextEvent)}` : ''}` : '📰 Haber kontrolü yapılmadı'}

⏱ ~${waitH} saat içinde dolmazsa emri sil.
<a href="${SITE}?${q}">Lot hesabı ve ayrıntı</a>

⚠️ Paper trading. Garanti yok; haftalık kilidini sitede kontrol et.`;
    const res = await tg('sendMessage', { chat_id: cid, text, parse_mode: 'HTML', disable_web_page_preview: true });
    console.log('gönderildi', x.sym, res.ok);
    sentCount++;
  }
  saveState(st);
})();
