// Genera data/borders.json (confini + nomi dei paesi in italiano) dai dati
// Natural Earth 1:50m, di pubblico dominio. Serve solo per rigenerare il file:
//   node tools/build-borders.mjs <countries.geojson> <boundary_lines.geojson>
// Sorgenti: github.com/nvkelso/natural-earth-vector, cartella geojson/
//   ne_50m_admin_0_countries.geojson, ne_50m_admin_0_boundary_lines_land.geojson
import { readFileSync, writeFileSync } from 'node:fs';

const [countriesFile, linesFile] = process.argv.slice(2);
const read = f => JSON.parse(readFileSync(f, 'utf8')).features;
const round = n => Math.round(n * 100) / 100;

/* ---- Confini: [[lat, lng], ...], unendo i tratti consecutivi ---- */
function chains(features) {
  const lines = features.flatMap(f => f.geometry.type === 'LineString'
    ? [f.geometry.coordinates] : f.geometry.coordinates)
    .map(l => l.map(([lng, lat]) => [round(lat), round(lng)])
      .filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]))
    .filter(l => l.length > 1);
  const key = p => p.join();
  const ends = new Map();
  const add = l => [l[0], l.at(-1)].forEach(p => ends.set(key(p), [...(ends.get(key(p)) || []), l]));
  const drop = l => [l[0], l.at(-1)].forEach(p => ends.set(key(p), ends.get(key(p)).filter(x => x !== l)));
  const out = new Set(lines);
  lines.forEach(add);
  for (const [k] of [...ends]) {
    const pair = ends.get(k);
    if (pair.length !== 2 || pair[0] === pair[1]) continue;
    let [a, b] = pair;
    drop(a); drop(b); out.delete(a); out.delete(b);
    if (key(a.at(-1)) !== k) a = [...a].reverse();
    if (key(b[0]) !== k) b = [...b].reverse();
    const joined = [...a, ...b.slice(1)];
    out.add(joined); add(joined);
  }
  return [...out];
}

const lines = read(linesFile);
const isAgreed = f => f.properties.FEATURECLA.startsWith('International');

/* ---- Nomi ---- */
const italian = new Intl.DisplayNames(['it'], { type: 'region' });
// Dove il nome standard è burocratico o poco usato
const NAMES = {
  CD: 'Rep. Dem. del Congo', CG: 'Congo', PS: 'Palestina', MO: 'Macao',
  HK: 'Hong Kong', MM: 'Myanmar', CF: 'Rep. Centrafricana',
  BA: 'Bosnia-Erzegovina', GS: 'Georgia del Sud', IO: 'Terr. Brit. Oceano Indiano',
};
// Microstati e isolette in mezzo ai paesi europei: solo da molto vicino
const TINY = new Set(['VA', 'SM', 'MC', 'LI', 'AD', 'JE', 'GG', 'IM']);
const rank = p => TINY.has(p.ISO_A2_EH) ? 7 : p.MIN_LABEL;
const labels = read(countriesFile).map(f => f.properties)
  .filter(p => /^[A-Z]{2}$/.test(p.ISO_A2_EH) && p.ADM0_A3 !== 'ATC' && p.ADM0_A3 !== 'IOA')
  .sort((a, b) => rank(a) - rank(b) || b.POP_EST - a.POP_EST)
  .map(p => ({
    name: NAMES[p.ISO_A2_EH] || italian.of(p.ISO_A2_EH),
    lat: round(p.LABEL_Y), lng: round(p.LABEL_X), rank: rank(p),
  }));

const data = {
  borders: chains(lines.filter(isAgreed)),
  disputed: chains(lines.filter(f => !isAgreed(f))),
  labels,
};
writeFileSync(new URL('../data/borders.json', import.meta.url), JSON.stringify(data));
console.log(`${data.borders.length} confini, ${data.disputed.length} contesi, ${labels.length} nomi`);
