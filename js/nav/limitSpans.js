// Premium yol hız limiti kesimleri: rota yanıtıyla gelir (route.limitSpans), sürüşte ağ isteği olmadan konuma göre okunur.
// Kaynak sırası (konum başına): 1) rota Mapbox'tan geldiyse Mapbox maxspeed ek açıklaması,
// 2) OpenStreetMap (nav/speedLimit.js'teki bugünkü tek nokta sorgusu), 3) bilinmiyor (null: kullanıcının eşiği; tahmin YAPILMAZ).
// Ücretsiz kullanıcıda bu modül hiçbir şey yüklemez ve istek atmaz (yalnızca OSM).
// Kesim biçimi: [lat1, lon1, lat2, lon2, kph] (rota yönünde). Uzun rotada binlerce kesim olur: arama son eşleşmenin çevresinde başlar.
import { premiumAccess } from '../net/proxy.js';

const NEAR_M = 40; // konum kesime en çok bu kadar uzaksa o kesim sayılır
const HEADING_DEG = 70; // gidiş yönüyle kesim yönü arasındaki en büyük fark
const WIN_BACK = 40;
const WIN_AHEAD = 400;

export const validKph = (k) => Number.isInteger(k) && k >= 5 && k <= 150;
/** Mapbox maxspeed { speed, unit: 'km/h' | 'mph' } → km/s; { unknown: true } / { none: true } / birimsiz → null. */
export function kphFromMapbox(m) {
  if (!m || typeof m !== 'object' || m.unknown || m.none) return null;
  const s = m.speed;
  if (typeof s !== 'number' || !Number.isFinite(s)) return null;
  const k = m.unit === 'km/h' ? Math.round(s) : m.unit === 'mph' ? Math.round(s * 1.609344) : null;
  return validKph(k) ? k : null;
}

const r5 = (x) => Math.round(x * 1e5) / 1e5;
const TOL_M = 10;
const MAX_RUN = 64; // sınırlı geri bakış: maliyet O(n·64), uzun rotada O(n²) yok
/** Nokta p → [a, b] doğru parçası uzaklığı (m), yerel düzlem. Noktalar [lat, lon]. */
function offM(p, a, b) {
  const kx = 111320 * Math.cos((a[0] * Math.PI) / 180);
  const ky = 110574;
  const bx = (b[1] - a[1]) * kx;
  const by = (b[0] - a[0]) * ky;
  const px = (p[1] - a[1]) * kx;
  const py = (p[0] - a[0]) * ky;
  const l2 = bx * bx + by * by;
  const t = l2 ? Math.min(1, Math.max(0, (px * bx + py * by) / l2)) : 0;
  return Math.hypot(px - bx * t, py - by * t);
}

/** Köşeler [[lat, lon]] + kesim limitleri (kph[i]: pts[i] → pts[i+1], bilinmiyorsa null) → kesim listesi; bitişik eşit limitler yol şekli korunarak birleşir. */
export function mergeSegments(pts, kph) {
  const out = [];
  let i = 0;
  while (i < pts.length - 1) {
    const k = kph[i];
    if (k == null) { i++; continue; }
    let j = i + 1;
    while (j < pts.length - 1 && kph[j] === k && j - i < MAX_RUN) {
      let fits = true;
      for (let m = i + 1; m <= j; m++) if (offM(pts[m], pts[i], pts[j + 1]) > TOL_M) { fits = false; break; }
      if (!fits) break;
      j++;
    }
    out.push([r5(pts[i][0]), r5(pts[i][1]), r5(pts[j][0]), r5(pts[j][1]), k]);
    i = j;
  }
  return out;
}

/** Kesim listesini aramaya hazırla: geçersizleri at, yönleri hesapla. Boşsa null. */
function prepare(list) {
  if (!Array.isArray(list)) return null;
  const segs = [];
  for (const s of list) {
    if (!Array.isArray(s) || s.length < 5) continue;
    const [a, b, c, d, k] = s;
    if (![a, b, c, d].every((x) => typeof x === 'number' && Number.isFinite(x)) || Math.abs(a) > 90 || Math.abs(c) > 90 || Math.abs(b) > 180 || Math.abs(d) > 180 || !validKph(k)) continue;
    const kx = Math.cos((a * Math.PI) / 180);
    const brg = ((Math.atan2((d - b) * kx, c - a) * 180) / Math.PI + 360) % 360; // yerel düzlemde yön (kısa kesimde yeterli)
    segs.push({ a, b, c, d, k, brg });
  }
  return segs.length ? { segs, last: 0 } : null;
}

const angDiff = (x, y) => Math.abs(((x - y + 540) % 360) - 180);

/** Bir kaynağın kesimlerinde konuma en uygun kesim: 40 m içinde, yön biliniyorsa yönle uyumlu olanların en yakını. Yoksa null. */
function lookup(src, lat, lon, heading) {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110574;
  const useH = typeof heading === 'number' && Number.isFinite(heading);
  const scan = (from, to) => {
    let best = -1;
    let bd = Infinity;
    for (let i = from; i <= to; i++) {
      const s = src.segs[i];
      const ax = (s.b - lon) * kx;
      const ay = (s.a - lat) * ky;
      const dx = (s.d - s.b) * kx;
      const dy = (s.c - s.a) * ky;
      const l2 = dx * dx + dy * dy;
      const t = l2 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / l2)) : 0;
      const dist = Math.hypot(ax + dx * t, ay + dy * t);
      if (dist > NEAR_M || dist >= bd) continue;
      if (useH && angDiff(s.brg, heading) > HEADING_DEG) continue; // karşı yön / kesişen yol: bu kesimin limiti bizim için değil
      best = i;
      bd = dist;
    }
    return best;
  };
  const n = src.segs.length;
  let i = scan(Math.max(0, src.last - WIN_BACK), Math.min(n - 1, src.last + WIN_AHEAD));
  if (i < 0) i = scan(0, n - 1); // pencerede yok: tüm rota (sıçrama, yeniden başlatma)
  if (i < 0) return null;
  src.last = i;
  return src.segs[i].k;
}

/**
 * Bağımlılıkları verilebilen örnek (denemeler için). premium() → Premium mu. Ağ isteği yok: kesimler rota yanıtından gelir.
 */
export function createLimitSpans({ premium = premiumAccess } = {}) {
  let cur = null; // { route, mapbox }

  function clear() { cur = null; }

  /** Rota için kesimleri kur (rotada hazır kesimler; ağ isteği yok). */
  function loadForRoute(route) {
    cur = { route, mapbox: prepare(route?.limitSpans) };
    return Promise.resolve();
  }

  /** Her denetimde çağrılır: navigasyon + limit açık + Premium iken rota değiştiyse kesimleri yükle. */
  function ensure({ active, limitOn, route }) {
    if (!active || !limitOn || !route?.coords?.length) return null;
    if (!premium()) { if (cur) clear(); return null; }
    if (cur && cur.route === route) return null;
    return loadForRoute(route);
  }

  /** Konumdaki limit: { kph, src: 'mapbox' } ya da null (kesim bilmiyor; çağıran OSM'e düşer). */
  function limitAt(lat, lon, heading = null) {
    if (!cur?.mapbox || typeof lat !== 'number' || typeof lon !== 'number') return null;
    const k = lookup(cur.mapbox, lat, lon, heading);
    return k != null ? { kph: k, src: 'mapbox' } : null;
  }

  return {
    loadForRoute, ensure, limitAt, clear,
    idle: () => Promise.resolve(),
    /** Durum: mapbox kesim kümesi var mı (1/0), kesim yüklü mü. */
    status: () => ({ mapbox: cur?.mapbox ? 1 : 0, active: !!cur }),
  };
}

/** Uygulamanın kullandığı örnek. */
export const limitSpans = createLimitSpans();
