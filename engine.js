// SMC tarama motoru — hem site (index.html) hem Telegram botu (bot.js) bunu kullanır.
const SCAN = { k: 3, waitBars: 24, holdBars: 100, rr: 2, minSamples: 6, maxDistAtr: 3, cryptoCount: 40 };
const TD_SYMBOLS = ['XAU/USD', 'EUR/USD', 'GBP/USD', 'USD/JPY', 'QQQ', 'SPY', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AMD', 'NFLX', 'AVGO'];
const CRYPTO_EXCLUDE = /^(USDC|FDUSD|TUSD|USDP|DAI|EUR|AEUR|BUSD|USD1|XUSD|PAXG|USDE|EURI)USDT$|(UP|DOWN|BULL|BEAR)USDT$/;
const TF_HOURS = { '15m': 0.25, '1h': 1, '4h': 4 };

function atrArr(C) {
  const n = C.c.length, a = new Array(n).fill(NaN); let s = 0;
  for (let i = 1; i < n; i++) {
    const tr = Math.max(C.h[i] - C.l[i], Math.abs(C.h[i] - C.c[i - 1]), Math.abs(C.l[i] - C.c[i - 1]));
    if (i <= 14) { s += tr; if (i === 14) a[i] = s / 14; } else a[i] = (a[i - 1] * 13 + tr) / 14;
  }
  return a;
}
function pivots(C, k) {
  const n = C.c.length, ph = [], pl = [];
  for (let i = k; i < n - k; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= k; j++) {
      if (!(C.h[i] > C.h[i - j] && C.h[i] >= C.h[i + j])) isH = false;
      if (!(C.l[i] < C.l[i - j] && C.l[i] <= C.l[i + j])) isL = false;
    }
    if (isH) ph.push(i); if (isL) pl.push(i);
  }
  return { ph, pl };
}
// Kural: likidite süpürme (önceki 20 mumun dibinin/tepesinin ötesine fitil) → yapı kırılımı (son swing'in kapanışla kırılması) → bu hareketteki son FVG'nin ortasına limit, stop süpürülen dibin/tepenin ötesine, hedef 2R.
function detectSetups(C, atr) {
  const n = C.c.length, k = SCAN.k, { ph, pl } = pivots(C, k), ev = [];
  for (const dir of [1, -1]) {
    const piv = dir === 1 ? ph : pl; let ptr = -1;
    for (let j = 60; j < n; j++) {
      while (ptr + 1 < piv.length && piv[ptr + 1] + k < j) ptr++;
      if (ptr < 0) continue;
      const p = piv[ptr], lvl = dir === 1 ? C.h[p] : C.l[p];
      const brk = dir === 1 ? (C.c[j] > lvl && C.c[j - 1] <= lvl) : (C.c[j] < lvl && C.c[j - 1] >= lvl);
      if (!brk) continue;
      let m = p; for (let i = p; i <= j; i++) if (dir === 1 ? C.l[i] < C.l[m] : C.h[i] > C.h[m]) m = i;
      let ref = dir === 1 ? Infinity : -Infinity;
      for (let i = Math.max(0, p - 20); i < p; i++) ref = dir === 1 ? Math.min(ref, C.l[i]) : Math.max(ref, C.h[i]);
      const ext = dir === 1 ? C.l[m] : C.h[m];
      if (!(dir === 1 ? ext < ref : ext > ref)) continue;
      let fv = null;
      for (let x = j; x >= m + 2; x--) {
        if (dir === 1 && C.l[x] > C.h[x - 2]) { fv = [C.h[x - 2], C.l[x]]; break; }
        if (dir === -1 && C.h[x] < C.l[x - 2]) { fv = [C.h[x], C.l[x - 2]]; break; }
      }
      if (!fv) continue;
      const A = atr[j]; if (!isFinite(A) || A <= 0) continue;
      const entry = (fv[0] + fv[1]) / 2;
      if (dir === 1 ? entry >= C.c[j] : entry <= C.c[j]) continue;
      const sl = ext - dir * 0.1 * A, R = Math.abs(entry - sl);
      if (R < 0.5 * A || R > 4 * A) continue;
      ev.push({ dir, j, entry, sl, tp: entry + dir * SCAN.rr * R, R, atr: A });
    }
  }
  return ev;
}
function simulateSetup(C, e, fee) {
  const n = C.c.length; let fill = -1;
  for (let i = e.j + 1; i < n && i <= e.j + SCAN.waitBars; i++) {
    const filled = e.dir === 1 ? C.l[i] <= e.entry : C.h[i] >= e.entry;
    if (filled) { fill = i; break; }
    if (e.dir === 1 ? C.h[i] >= e.tp : C.l[i] <= e.tp) return { status: 'MISSED' };
  }
  if (fill < 0) return { status: e.j + SCAN.waitBars < n ? 'EXPIRED' : 'PENDING' };
  const cost = fee * 2 * e.entry / e.R;
  for (let i = fill; i < n && i <= fill + SCAN.holdBars; i++) {
    if (e.dir === 1 ? C.l[i] <= e.sl : C.h[i] >= e.sl) return { status: 'DONE', r: -1 - cost }; // aynı mumda ikisi de olursa stop sayılır (temkinli)
    if (i > fill && (e.dir === 1 ? C.h[i] >= e.tp : C.l[i] <= e.tp)) return { status: 'DONE', r: SCAN.rr - cost };
  }
  if (fill + SCAN.holdBars < n) return { status: 'DONE', r: (C.c[fill + SCAN.holdBars] - e.entry) * e.dir / e.R - cost };
  return { status: 'OPEN' };
}
function analyzeSymbol(sym, C, fee, tf) {
  const atr = atrArr(C), ev = detectSetups(C, atr), n = C.c.length;
  const done = [], pending = [];
  ev.forEach(e => { const r = simulateSetup(C, e, fee); if (r.status === 'DONE') done.push(r.r); else if (r.status === 'PENDING') pending.push(e); });
  const wins = done.filter(x => x > 0).length;
  const stats = { n: done.length, winRate: done.length ? Math.round(wins / done.length * 100) : 0, exp: done.length ? done.reduce((a, b) => a + b, 0) / done.length : 0, days: Math.round(n * TF_HOURS[tf] / 24) };
  const cur = C.last;
  const cand = pending.filter(e => (e.dir === 1 ? cur > e.entry : cur < e.entry) && Math.abs(cur - e.entry) <= SCAN.maxDistAtr * e.atr).sort((a, b) => b.j - a.j)[0] || null;
  return { sym, stats, cand, price: cur };
}

function newsReasons(news, long) {
  const out = [];
  if (!news || news.error) return out;
  if (news.highImpactSoon === true || (isFinite(news.nextEventHours) && news.nextEventHours !== null && news.nextEventHours <= 6))
    out.push(`Yakında yüksek etkili haber var${news.nextEvent ? ': ' + news.nextEvent : ''}. Haber öncesi fiyat sert sıçrar, stop ve hedef rastgele vurulabilir.`);
  if (news.strength === 'STRONG' && ((long && news.newsBias === 'BEARISH') || (!long && news.newsBias === 'BULLISH')))
    out.push(`Haberler güçlü şekilde ters yönde (${news.newsBias === 'BULLISH' ? 'yükseliş' : 'düşüş'}). Grafikle haber çelişiyor.`);
  return out;
}

if (typeof module !== 'undefined') module.exports = { SCAN, TD_SYMBOLS, CRYPTO_EXCLUDE, TF_HOURS, atrArr, pivots, detectSetups, simulateSetup, analyzeSymbol, newsReasons };
