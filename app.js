/* ============================================================
 *  Viaggi di Davide — dashboard with 3D globe
 *  Vanilla JS, ES module. Uses globe.gl from CDN.
 * ============================================================ */
import { db } from './db.js?v=17';

// Data di oggi (YYYY-MM-DD) in ora LOCALE, non UTC: serve a decidere se un
// viaggio è "futuro" o "passato" rispetto al calendario di oggi.
function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const COLORS = {
  past:   '#22c55e',  // verde
  future: '#3b82f6',  // blu
  draft:  '#f59e0b',  // ambra
};

// Country code (ISO 2) → flag emoji
function flagEmoji(cc) {
  if (!cc || cc.length !== 2) return '🌍';
  const base = 0x1F1E6;
  return String.fromCodePoint(...cc.toUpperCase().split('').map(c => base + c.charCodeAt(0) - 65));
}

// "2026-09-03" → "3 Sett 2026"
const MONTH_ABBR = ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'];
function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTH_ABBR[m-1]} ${y}`;
}
function fmtRange(start, end) {
  if (!start || !end) return '—';
  const [ys, ms, ds] = start.split('-').map(Number);
  const [ye, me, de] = end.split('-').map(Number);
  if (ys === ye && ms === me) return `${ds}-${de} ${MONTH_ABBR[ms-1]} ${ys}`;
  if (ys === ye) return `${ds} ${MONTH_ABBR[ms-1]} - ${de} ${MONTH_ABBR[me-1]} ${ys}`;
  return `${ds} ${MONTH_ABBR[ms-1]} ${ys} - ${de} ${MONTH_ABBR[me-1]} ${ye}`;
}
function fmtMoney(n) {
  if (n == null || n === 0) return '€0';
  return new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(n);
}
function durationDays(start, end) {
  if (!start || !end) return null;
  const a = new Date(start), b = new Date(end);
  return Math.round((b - a) / 86400000) + 1;
}

/* ============== STATE ============== */
let state = {
  trips: [],
  filter: 'all',       // all | past | future | draft
  search: '',
  openTripId: null,
};

// id del viaggio in modifica (null = sto creando un nuovo viaggio)
let editingTripId = null;

/* ============== GLOBE ============== */
let globe = null;
function initGlobe() {
  const el = document.getElementById('globe');

  globe = Globe()(el)
    // Texture realistica della Terra (NASA Blue Marble, servita da CDN)
    .globeImageUrl('https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg')
    .bumpImageUrl('https://unpkg.com/three-globe/example/img/earth-topology.png')
    .backgroundImageUrl('https://unpkg.com/three-globe/example/img/night-sky.png')
    // I marker sono spilli (pin) HTML/SVG ancorati alle coordinate: si vedono
    // sempre della stessa dimensione e hanno l'aspetto di una puntina da mappa.
    .htmlElementsData([])
    .htmlLat(d => d.lat)
    .htmlLng(d => d.lng)
    .htmlAltitude(0)
    .htmlTransitionDuration(0)
    .htmlElement(d => d.isCountry ? buildCountryLabel(d) : buildPinElement(d))
    // Niente hover/click sugli oggetti 3D (i pin sono HTML): evita di cercare
    // l'oggetto sotto al puntatore fra tutte le linee dei confini a ogni frame.
    .enablePointerInteraction(false);

  // Atmosphere
  globe
    .showAtmosphere(true)
    .atmosphereColor('#7baaff')
    .atmosphereAltitude(0.18);

  // Vista iniziale: Europa centrata, zoom medio
  globe.pointOfView({ lat: 48, lng: 12, altitude: 1.85 }, 0);

  // Controls: damping abilitato, niente auto-rotate (l'utente vede subito l'Europa ferma)
  const controls = globe.controls();
  controls.autoRotate = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  // Nascondi l'hint dopo la prima interazione
  ['mousedown','touchstart','wheel'].forEach(ev => {
    el.addEventListener(ev, () => {
      document.getElementById('globe-hint').classList.add('hidden');
    }, { passive: true, once: true });
  });

  // Hide hint after 5s anyway
  setTimeout(() => document.getElementById('globe-hint').classList.add('hidden'), 5000);

  // Resize on window
  const resize = () => {
    const rect = el.getBoundingClientRect();
    globe.width(rect.width).height(rect.height);
  };
  window.addEventListener('resize', resize);
  resize();

  // Dimensione dei pin in funzione dello zoom (onZoom scatta a ogni movimento
  // di camera: rotazione, zoom e animazioni di flyToPlace).
  globe.onZoom(pov => {
    updatePinScale(pov);
    scheduleCountryUpdate();
  });
  updatePinScale(globe.pointOfView());
  loadCountries();
}

/* ---------- CONFINI E NOMI DEI PAESI ----------
 * Da lontano il globo resta pulito; avvicinandosi i confini diventano via via
 * più netti e compaiono i nomi, prima i paesi grandi e poi i piccoli.
 * I dati (Natural Earth) si rigenerano con tools/build-borders.mjs.
 */
let countryBorders = [];
let countryLabels = [];
let pinGroups = [];  // pin attualmente sul globo, da non coprire coi nomi

// Opacità dei confini: 0 da BORDER_FAR in su, massima da BORDER_NEAR in giù.
const BORDER_FAR = 2.5, BORDER_NEAR = 0.9, BORDER_OPACITY = 0.75;

// Altitudine sotto la quale compaiono i nomi di ciascun rango
// (1.7 = Cina, Francia… 5 = Slovenia… 7 = microstati come San Marino).
const LABEL_LEVELS = [[1.7, 1.65], [2, 1.45], [2.5, 1.25], [3, 1.05], [4, 0.8], [5, 0.55], [6, 0.35], [Infinity, 0.2]];

async function loadCountries() {
  let data;
  try {
    const res = await fetch('data/borders.json?v=1');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    console.warn('Confini dei paesi non disponibili', err);
    return;  // il globo funziona comunque, solo senza confini
  }

  countryBorders = [
    ...data.borders.map(points => ({ points })),
    ...data.disputed.map(points => ({ points, disputed: true })),
  ];
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = '600 12px system-ui, sans-serif';
  countryLabels = data.labels.map(l => ({
    ...l,
    isCountry: true,
    dy: 0,
    maxAltitude: LABEL_LEVELS.find(([rank]) => l.rank <= rank)[1],
    width: ctx.measureText(l.name).width * 1.08 + 10,
  }));

  // La libreria misura i tratti in frazioni della linea: qui li tengo a ~0,35°
  const dash = ({ points }) => {
    let deg = 0;
    for (let i = 1; i < points.length; i++) deg += distanceKm(
      { lat: points[i - 1][0], lng: points[i - 1][1] }, { lat: points[i][0], lng: points[i][1] }) / 111;
    return Math.min(0.5, 0.35 / deg);
  };

  globe
    .pathPoints('points')
    .pathPointAlt(0.002)
    .pathColor(() => 'rgba(255,255,255,0.01)')  // l'opacità vera la dà updateCountries
    .pathStroke(1.3)
    // Confini contesi o non definiti: tratteggiati
    .pathDashLength(d => d.disputed ? dash(d) : 1)
    .pathDashGap(d => d.disputed ? dash(d) : 0)
    .pathTransitionDuration(0)
    .pathsData(countryBorders);
  updateGlobePoints();
  scheduleCountryUpdate();
}

function buildCountryLabel(d) {
  const el = document.createElement('div');
  el.className = 'country-label';
  el.innerHTML = `<span>${escapeHtml(d.name)}</span>`;
  d.el = el;
  return el;
}

// Durante un movimento onZoom scatta a ogni frame: qui basta ~10 volte al secondo.
let countryTimer = null;
function scheduleCountryUpdate() {
  if (countryTimer || !countryLabels.length) return;
  countryTimer = setTimeout(() => { countryTimer = null; updateCountries(); }, 100);
}

function updateCountries() {
  const pov = globe.pointOfView();

  const t = Math.max(0, Math.min(1, (BORDER_FAR - pov.altitude) / (BORDER_FAR - BORDER_NEAR)));
  for (const b of countryBorders) {
    if (!b.__threeObj) continue;
    b.__threeObj.visible = t > 0;
    const line = b.__threeObj.children[0];
    if (line) line.material.opacity = t * BORDER_OPACITY;
  }

  // Nomi: in ordine di importanza, saltando quelli che ne coprirebbero un altro.
  const w = globe.width(), h = globe.height();
  const horizon = 1 / (1 + pov.altitude);  // coseno dell'angolo dell'orizzonte
  const rad = Math.PI / 180;
  const placed = [];
  const hits = (a, boxes) => boxes.some(b => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1);
  const pins = pinGroups.map(g => {
    const { x, y } = globe.getScreenCoords(g.lat, g.lng, 0);
    return { x1: x - 13 * pinScale, x2: x + 13 * pinScale, y1: y - 34 * pinScale, y2: y };
  });
  for (const l of countryLabels) {
    let show = false;
    if (l.el && pov.altitude <= l.maxAltitude) {
      const cos = Math.sin(l.lat * rad) * Math.sin(pov.lat * rad) +
        Math.cos(l.lat * rad) * Math.cos(pov.lat * rad) * Math.cos((l.lng - pov.lng) * rad);
      const { x, y } = globe.getScreenCoords(l.lat, l.lng, 0);
      const boxAt = dy => ({ x1: x - l.width / 2, x2: x + l.width / 2, y1: y + dy - 9, y2: y + dy + 9 });
      if (cos > horizon + (1 - horizon) * 0.3   // non schiacciati sul bordo
        && x > 0 && x < w && y > 0 && y < h && !hits(boxAt(0), placed)) {
        // Se un pin copre il nome lo sposto un po' sopra o sotto; parto dalla
        // posizione che ha già, così non saltella mentre il globo si muove.
        const free = [l.dy, 0, 14, -14, 26, -26].filter(dy => !hits(boxAt(dy), placed));
        const dy = free.find(dy => !hits(boxAt(dy), pins)) ?? 0;
        show = true;
        placed.push(boxAt(dy));
        if (dy !== l.dy) { l.dy = dy; l.el.style.setProperty('--dy', `${dy}px`); }
      }
    }
    if (l.el) l.el.classList.toggle('is-visible', show);
  }
}

/* ---------- PIN (puntine da mappa) ---------- */

// Schiarisce (amt > 0) o scurisce (amt < 0) un colore esadecimale.
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(amt > 0 ? c + (255 - c) * amt : c * (1 + amt));
  const [r, g, b] = [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)];
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

let pinUid = 0;

// Costruisce il marker: un contenitore di dimensione 0 (il suo centro cade
// esattamente sulle coordinate) con dentro l'SVG della puntina, disegnato in
// modo che la punta dell'ago tocchi quel punto.
function buildPinElement(d) {
  const uid = `p${++pinUid}`;
  const base = d.color || '#22c55e';
  const light = shade(base, 0.55);
  const dark = shade(base, -0.3);
  const darker = shade(base, -0.5);

  const el = document.createElement('div');
  el.className = 'pin-marker'
    + (d.isStop ? ' is-stop' : '')
    + (d.highlighted ? ' is-active' : '');
  el.innerHTML = `
    <div class="pin-body">
    <svg class="pin-svg" viewBox="0 0 48 64" aria-hidden="true">
      <defs>
        <radialGradient id="${uid}h" cx="34%" cy="24%" r="80%">
          <stop offset="0%" stop-color="${light}"/>
          <stop offset="45%" stop-color="${base}"/>
          <stop offset="100%" stop-color="${dark}"/>
        </radialGradient>
        <linearGradient id="${uid}n" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#59616e"/>
          <stop offset="40%" stop-color="#eef2f7"/>
          <stop offset="100%" stop-color="#4b535f"/>
        </linearGradient>
        <linearGradient id="${uid}b" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="${darker}"/>
          <stop offset="45%" stop-color="${base}"/>
          <stop offset="100%" stop-color="${darker}"/>
        </linearGradient>
      </defs>
      <ellipse cx="24" cy="60.5" rx="5" ry="1.6" fill="#000" opacity=".4"/>
      <path d="M22.3 35h3.4l-1.7 26z" fill="url(#${uid}n)"/>
      <ellipse cx="24" cy="35.5" rx="8.4" ry="3.2" fill="${darker}"/>
      <path d="M17.2 23h13.6v12a6.8 3.1 0 0 1-13.6 0z" fill="url(#${uid}b)"/>
      <ellipse cx="24" cy="22" rx="15.5" ry="6.6" fill="${darker}"/>
      <path d="M8.5 21C8.5 7 39.5 7 39.5 21a15.5 6.6 0 0 1-31 0z" fill="url(#${uid}h)"/>
      <ellipse cx="17.5" cy="13.5" rx="5.4" ry="3" fill="#fff" opacity=".45" transform="rotate(-24 17.5 13.5)"/>
      <!-- area invisibile attorno alla testa: rende il pin comodo da centrare
           col dito anche dove il disegno non arriva -->
      <ellipse class="pin-hit" cx="24" cy="19" rx="20" ry="15" fill="transparent"/>
    </svg>
    ${d.count > 1 ? `<div class="pin-badge">${d.count}</div>` : ''}
    </div>
    <div class="pin-tip">
      <div class="pin-tip-title">${flagEmoji(d.country_code)} ${escapeHtml(d.name)}</div>
      ${d.count > 1
        ? `<div class="pin-tip-sub">${d.count} viaggi</div>`
        : `<div class="pin-tip-sub">${d.isStop ? 'tappa di ' : ''}${escapeHtml(d.trips[0].title)}</div>
           <div class="pin-tip-sub">${d.trips[0].start_date ? fmtRange(d.trips[0].start_date, d.trips[0].end_date) : 'data da definire'}</div>`}
    </div>`;

  // Click sul pin → apre il viaggio (o la lista, se in quel posto sei stato
  // più volte). Il pointerdown viene inoltrato al canvas del globo così, se
  // l'utente trascina partendo da un pin, il globo ruota come prima:
  // l'apertura scatta solo se il dito/mouse non si è spostato.
  // Il listener sta sul contenitore: così valgono sia il disegno del pin sia
  // il badge col numero, che sporge oltre il bordo dell'SVG.
  el.querySelector('.pin-body').addEventListener('pointerdown', ev => {
    pinPointerDown = { x: ev.clientX, y: ev.clientY, group: d };
    forwardToGlobeCanvas(ev);
  });

  return el;
}

// Cosa succede quando si tocca un pin: un solo viaggio → si apre direttamente,
// più viaggi nello stesso posto → si apre la lista da cui sceglierlo.
function openPin(group) {
  if (group.count === 1) {
    const t = group.trips[0];
    openTripModal(t.id, t.placeIdx);
  } else {
    openPlaceModal(group);
  }
}

let pinPointerDown = null;
function forwardToGlobeCanvas(ev) {
  const canvas = document.querySelector('#globe canvas');
  if (!canvas) return;
  // Finché il puntatore è giù i pin non intercettano più nulla: così tutti i
  // movimenti arrivano al canvas e il globo ruota come se avessi trascinato
  // direttamente sulla mappa.
  document.getElementById('globe').classList.add('pins-inert');
  canvas.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, composed: true,
    pointerId: ev.pointerId, pointerType: ev.pointerType, isPrimary: ev.isPrimary,
    clientX: ev.clientX, clientY: ev.clientY, screenX: ev.screenX, screenY: ev.screenY,
    button: ev.button, buttons: ev.buttons,
  }));
}
function endPinPointer() {
  pinPointerDown = null;
  releasePins();
}
function releasePins() {
  document.getElementById('globe').classList.remove('pins-inert');
}

// Rilascio del dito/mouse sul pin. Lo gestisco sia da pointerup sia da
// touchend perché su iOS, quando inoltro il tocco al canvas per la rotazione,
// Safari considera il gesto "suo" e al posto di pointerup manda pointercancel:
// col solo pointerup il tap breve non apriva niente (mentre la pressione
// lunga, che Safari non tratta più come possibile scroll, funzionava).
function handlePinRelease(x, y) {
  const down = pinPointerDown;
  if (!down) return;
  endPinPointer();
  if (Math.hypot(x - down.x, y - down.y) > 8) return;  // era un drag: non apro nulla
  openPin(down.group);
}
window.addEventListener('pointerup', ev => handlePinRelease(ev.clientX, ev.clientY));
window.addEventListener('touchend', ev => {
  const t = ev.changedTouches && ev.changedTouches[0];
  if (t) handlePinRelease(t.clientX, t.clientY);
  else endPinPointer();
});
// pointercancel non annulla il tap (su iOS arriva anche per tap validi):
// libera solo i pin, al gesto ci pensa touchend/touchcancel.
window.addEventListener('pointercancel', releasePins);
window.addEventListener('touchcancel', endPinPointer);
window.addEventListener('blur', endPinPointer);
// Rete di sicurezza: se per qualsiasi motivo il pointerup non arriva mai,
// il primo movimento a puntatore alzato rimette i pin cliccabili.
window.addEventListener('pointermove', ev => {
  if (pinPointerDown && ev.buttons === 0 && ev.pointerType === 'mouse') endPinPointer();
});

// I pin hanno dimensione fissa in pixel: li rimpicciolisco quando il globo è
// lontano (altrimenti a mappa "aperta" si accavallano) e li ingrandisco un po'
// quando si zooma su una località.
let pinScale = 0;
function updatePinScale(pov) {
  const s = Math.max(0.62, Math.min(1.15, 1.28 - 0.22 * pov.altitude));
  if (Math.abs(s - pinScale) < 0.01) return;
  pinScale = s;
  document.getElementById('globe').style.setProperty('--pin-scale', s.toFixed(3));
}

// Ritorna le località valide (con coordinate) di un viaggio. Per i viaggi
// vecchi senza array `places` ricade sul singolo luogo legacy.
function tripPlaces(t) {
  const arr = (t.places && t.places.length)
    ? t.places
    : (t.lat != null && t.lng != null
        ? [{ name: t.location_name, lat: t.lat, lng: t.lng, country: t.country, country_code: t.country_code }]
        : []);
  return arr.filter(p => p.lat != null && p.lng != null);
}

/* ---------- RAGGRUPPAMENTO DELLE LOCALITÀ ----------
 * Viaggi rifatti nello stesso posto finiscono su un unico pin con il numero
 * di viaggi. Due località sono "lo stesso posto" se distano meno di 10 km,
 * oppure se hanno lo stesso nome nello stesso paese (tolleranza più larga:
 * serve per i casi in cui le coordinate arrivano da fonti diverse, es. il
 * centro di un paese restituito dalla ricerca vs l'isola dove sei stato).
 */
const SAME_PLACE_KM = 10;
const SAME_NAME_KM = 600;

function distanceKm(a, b) {
  const R = 6371, toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// "Sharm El Sheikh" → "sharm el sheikh" (senza accenti/punteggiatura)
function normalizeName(s) {
  return (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function isSamePlace(a, b) {
  const d = distanceKm(a, b);
  if (d <= SAME_PLACE_KM) return true;
  return !!a.nameKey && a.nameKey === b.nameKey
    && (a.country || '') === (b.country || '') && d <= SAME_NAME_KM;
}

// Priorità del colore del pin: un viaggio in programma "vince" sui passati.
function groupColor(trips) {
  if (trips.some(t => t.category === 'future')) return COLORS.future;
  if (trips.some(t => t.category === 'past')) return COLORS.past;
  return COLORS.draft;
}

const byStartDateDesc = (a, b) => (b.start_date || '').localeCompare(a.start_date || '');

// Nome del gruppo: quello usato dal maggior numero di viaggi (a parità, il più
// corto). Evita che vinca il nome grezzo del geocoder, tipo
// "الجونة, Governatorato del Mar Rosso" al posto di "El Gouna".
function groupName(trips) {
  const counts = new Map();
  for (const t of trips) {
    const n = (t.placeName || '').split(',')[0].trim();
    if (n) counts.set(n, (counts.get(n) || 0) + 1);
  }
  let best = null;
  for (const [name, c] of counts) {
    if (!best || c > best.c || (c === best.c && name.length < best.name.length)) best = { name, c };
  }
  return best && best.name;
}

// Posizione del pin: le coordinate usate dal maggior numero di viaggi del
// gruppo. A parità vince il viaggio più vecchio: le coordinate dei viaggi già
// fatti sono quelle del posto reale, mentre una ricerca recente può aver
// restituito il centro del paese (è il caso di Capo Verde, che altrimenti
// finirebbe in mezzo all'oceano invece che sull'isola).
function groupAnchor(trips) {
  const counts = new Map();
  for (const t of [...trips].reverse()) {
    const key = `${t.lat.toFixed(2)},${t.lng.toFixed(2)}`;
    const e = counts.get(key) || { lat: t.lat, lng: t.lng, c: 0 };
    e.c++;
    counts.set(key, e);
  }
  let best = null;
  for (const e of counts.values()) if (!best || e.c > best.c) best = e;
  return best;
}

function buildPlaceGroups(trips) {
  const groups = [];
  for (const t of trips) {
    tripPlaces(t).forEach((p, i) => {
      const entry = {
        id: t.id, placeIdx: i, title: t.title, category: t.category,
        start_date: t.start_date, end_date: t.end_date,
        expenses_total_eur: t.expenses_total_eur,
        placeName: p.name, country: p.country, country_code: p.country_code,
        lat: p.lat, lng: p.lng, nameKey: normalizeName(p.name),
      };
      const g = groups.find(g => g.trips.some(x => isSamePlace(x, entry)));
      if (g) {
        // Un viaggio con più tappe vicine resta un solo elemento della lista
        if (!g.trips.some(x => x.id === entry.id)) g.trips.push(entry);
      } else {
        groups.push({ trips: [entry] });
      }
    });
  }

  return groups.map(g => {
    g.trips.sort(byStartDateDesc);
    const main = g.trips[0];
    const anchor = groupAnchor(g.trips);
    return {
      lat: anchor.lat,
      lng: anchor.lng,
      name: groupName(g.trips) || main.title,
      country_code: main.country_code,
      count: g.trips.length,
      color: groupColor(g.trips),
      trips: g.trips,
      // Se qui non c'è la località principale di nessun viaggio, allora è una
      // tappa secondaria: pin più piccolo, sottomesso a quello del viaggio.
      isStop: g.trips.every(t => t.placeIdx > 0),
      highlighted: g.trips.some(t => t.id === state.openTripId),
    };
  });
}

function updateGlobePoints() {
  pinGroups = buildPlaceGroups(filteredTrips());
  globe.htmlElementsData([...countryLabels, ...pinGroups]);
  scheduleCountryUpdate();
}

function flyToPlace(p, duration = 1000) {
  if (!globe || !p || p.lat == null) return;
  // Rotazione del globo + zoom in 1 secondo: altitudine ravvicinata per
  // creare l'effetto "zoom rapido sul punto geografico"
  globe.pointOfView({ lat: p.lat, lng: p.lng, altitude: 0.7 }, duration);
}

/* ============== FILTER & RENDER ============== */
function filteredTrips() {
  let list = state.trips;
  if (state.filter !== 'all') {
    list = list.filter(t => t.category === state.filter);
  }
  if (state.search) {
    const q = state.search.toLowerCase();
    list = list.filter(t =>
      t.title.toLowerCase().includes(q) ||
      (t.country || '').toLowerCase().includes(q) ||
      (t.location_name || '').toLowerCase().includes(q) ||
      (t.places || []).some(p =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.country || '').toLowerCase().includes(q))
    );
  }
  return list;
}

function daysInYear(y) {
  return ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
}

/**
 * Giorni (estremi inclusi) passati in viaggio nell'anno `year`.
 * I viaggi a cavallo d'anno contano solo i giorni che cadono in quell'anno;
 * i giorni in cui due viaggi si sovrappongono si contano una volta sola.
 */
function travelDaysInYear(trips, year) {
  const seen = new Set();
  const yStart = Date.UTC(year, 0, 1), yEnd = Date.UTC(year, 11, 31);
  const DAY = 86400000;
  const toUTC = iso => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
  };
  for (const t of trips) {
    const a = toUTC(t.start_date);
    if (a === null) continue;
    let b = toUTC(t.end_date);
    if (b === null || b < a) b = a;
    for (let d = Math.max(a, yStart); d <= Math.min(b, yEnd); d += DAY) seen.add(d);
  }
  return seen.size;
}

function renderList() {
  const container = document.getElementById('trip-list');
  const list = filteredTrips();

  // group: future first, past by year, drafts last
  const groups = { future: [], drafts: [] };
  for (const t of list) {
    if (t.category === 'future') groups.future.push(t);
    else if (t.category === 'draft') groups.drafts.push(t);
    else {
      const y = (t.start_date || '').slice(0, 4) || 'Sconosciuto';
      groups[y] = groups[y] || [];
      groups[y].push(t);
    }
  }

  // Ordina ogni gruppo per data di inizio, dalla più avanzata alla più vecchia
  // (in cima il viaggio con la data più lontana). Stesso criterio per i prossimi
  // viaggi, per ogni anno passato e per le idee.
  const byStartDesc = (a, b) => (b.start_date || '').localeCompare(a.start_date || '');
  for (const key of Object.keys(groups)) groups[key].sort(byStartDesc);

  const yearKeys = Object.keys(groups).filter(k => /^\d{4}$/.test(k)).sort().reverse();
  const order = ['future', ...yearKeys, 'drafts'];

  let html = '';
  for (const k of order) {
    const trips = groups[k];
    if (!trips || !trips.length) continue;
    const label = k === 'future' ? 'Prossimi viaggi' : k === 'drafts' ? 'Idee / da pianificare' : k;
    let groupTotal = '';
    if (/^\d{4}$/.test(k)) {
      const tot = trips.reduce((s, t) => s + (t.expenses_total_eur || 0), 0);
      const days = travelDaysInYear(trips, Number(k));
      const yearLen = daysInYear(Number(k));
      const parts = [];
      if (days > 0) parts.push(`<span class="trip-group-days" title="Giorni passati in viaggio nel ${k}">${days}/${yearLen} giorni</span>`);
      if (tot > 0) parts.push(`<span class="trip-group-money">${fmtMoney(tot)}</span>`);
      if (parts.length) groupTotal = `<span class="trip-group-total">${parts.join('<span class="trip-group-sep">·</span>')}</span>`;
    }
    html += `<div class="trip-group">${label}${groupTotal}</div>`;
    for (const t of trips) {
      const highlighted = state.openTripId === t.id ? 'highlighted' : '';
      html += `
        <div class="trip-card cat-${t.category} ${highlighted}" data-trip-id="${t.id}">
          <div class="trip-card-flag">${flagEmoji(t.country_code)}</div>
          <div class="trip-card-body">
            <div class="trip-card-title">${escapeHtml(t.title)}</div>
            <div class="trip-card-meta">
              <span>${t.country || ''}</span>
              ${t.start_date ? `<span>•</span><span>${fmtRange(t.start_date, t.end_date)}</span>` : '<span>•</span><span>data libera</span>'}
              ${(t.places && t.places.length > 1) ? `<span>•</span><span>📍 ${t.places.length} località</span>` : ''}
            </div>
            ${t.expenses_total_eur > 0 ? `<div class="trip-card-spent">${fmtMoney(t.expenses_total_eur)} spesi</div>` : ''}
          </div>
        </div>`;
    }
  }

  if (!list.length) {
    html = `<div style="padding: 40px 20px; text-align: center; color: var(--text-muted); font-size: 14px;">Nessun viaggio trovato.</div>`;
  }

  container.innerHTML = html;

  container.querySelectorAll('.trip-card').forEach(card => {
    card.addEventListener('click', () => {
      const id = card.dataset.tripId;
      openTripModal(id);
    });
  });
}

function renderStats() {
  const trips = state.trips;
  // Conta i paesi distinti su TUTTE le località di tutti i viaggi.
  const countries = new Set();
  for (const t of trips) {
    const ps = (t.places && t.places.length) ? t.places : (t.country ? [{ country: t.country }] : []);
    for (const p of ps) if (p.country) countries.add(p.country);
  }
  const spent = trips.reduce((s, t) => s + (t.expenses_total_eur || 0), 0);
  document.getElementById('stat-trips').textContent = `${trips.length} viaggi`;
  document.getElementById('stat-countries').textContent = `${countries.size} paesi`;
  document.getElementById('stat-spent').textContent = fmtMoney(spent);
}

/* ============== TRIP MODAL ============== */
function openTripModal(id, placeIdx) {
  const t = state.trips.find(x => x.id === id);
  if (!t) return;

  const modalEl = document.getElementById('trip-modal');
  const modalAlreadyOpen = !modalEl.classList.contains('hidden');
  const sameTrip = state.openTripId === id;

  // Re-render "in place": solo se il modal è già aperto sullo stesso
  // viaggio (es. dopo aggiunta spesa/nota). Niente animazione.
  if (modalAlreadyOpen && sameTrip) {
    _renderTripModalContent(t);
    return;
  }

  // Altrimenti: nascondo il modal (anche se era aperto su un altro
  // viaggio) e avvio l'animazione del globo. Apertura solo a fine
  // animazione (1s).
  modalEl.classList.add('hidden');
  modalEl.style.display = 'none';

  state.openTripId = id;
  // Vola alla località cliccata (se il pin proviene da una località specifica),
  // altrimenti alla prima località del viaggio.
  const places = tripPlaces(t);
  const target = (placeIdx != null && places[placeIdx]) ? places[placeIdx] : places[0];
  flyToPlace(target, 1000);    // rotazione + zoom in 1 secondo
  updateGlobePoints();
  renderList();                // evidenzia subito la card nella sidepanel

  setTimeout(() => {
    // se nel frattempo l'utente ha cambiato viaggio, l'ultimo vince
    if (state.openTripId !== id) return;
    _renderTripModalContent(t);
    modalEl.style.display = '';
    modalEl.classList.remove('hidden');
  }, 1000);
}

function _renderTripModalContent(t) {
  const content = document.getElementById('modal-trip-content');
  const dur = durationDays(t.start_date, t.end_date);

  // Località del viaggio (array places, con fallback al singolo luogo legacy).
  const placesArr = (t.places && t.places.length)
    ? t.places
    : (t.lat != null
        ? [{ name: t.location_name || '', lat: t.lat, lng: t.lng, country: t.country || '', country_code: t.country_code || '' }]
        : []);
  const placeNames = placesArr.map(p => p.name).filter(Boolean);

  const placesRows = placesArr.map((p, idx) => `
    <div class="place-item" data-idx="${idx}">
      <span class="place-item-flag">${flagEmoji(p.country_code)}</span>
      <span class="place-item-name">${escapeHtml(p.name || '—')}</span>
      <span class="place-item-country">${escapeHtml(p.country || '')}</span>
      <button class="btn-delete" data-action="del-place" data-idx="${idx}" title="Rimuovi località">🗑</button>
    </div>
  `).join('');

  const placesHtml = `
    <div class="trip-section">
      <h3>
        <span>Località visitate</span>
        ${placesArr.length ? `<span class="section-total">${placesArr.length} ${placesArr.length === 1 ? 'luogo' : 'luoghi'}</span>` : ''}
      </h3>
      <div class="places-list">
        ${placesRows || '<p class="expenses-empty">Nessuna località. Aggiungine una qui sotto.</p>'}
      </div>
      <div class="add-place location-field">
        <input type="text" id="trip-place-input" placeholder="Aggiungi località (es. New York)" autocomplete="off">
        <div class="location-suggestions" id="trip-place-suggestions"></div>
      </div>
    </div>
  `;

  const expensesRows = (t.expenses || []).map((e, idx) => `
    <tr data-exp-idx="${idx}">
      <td>${escapeHtml(e.name)}</td>
      <td class="num">${e.total_eur != null ? fmtMoney(e.total_eur) : '—'}</td>
      <td class="num">${e.days ?? '—'}</td>
      <td class="num">${e.total_eur != null && e.days ? fmtMoney(e.total_eur / e.days) : '—'}</td>
      <td><button class="btn-delete" data-action="del-expense" data-idx="${idx}" title="Elimina">🗑</button></td>
    </tr>
  `).join('');

  // Editor delle note: heading + textarea per ciascuna nota, con autosave on blur
  const notesList = (t.notes && t.notes.length) ? t.notes : [];
  const notesHtml = `
    <div class="notes-editor" id="notes-editor">
      ${notesList.map((n, idx) => `
        <div class="note-edit" data-note-idx="${idx}">
          <div class="note-edit-head">
            <input type="text" class="note-heading-input" data-field="heading" data-idx="${idx}" value="${escapeHtml(n.heading || '')}" placeholder="Titolo (es. Visto)">
            <button class="btn-delete note-del-btn" data-idx="${idx}" title="Elimina nota">🗑</button>
          </div>
          <textarea class="note-body-input" data-field="body" data-idx="${idx}" rows="3" placeholder="Scrivi qui le tue note...">${escapeHtml(n.body || '')}</textarea>
        </div>
      `).join('')}
    </div>
    <button class="btn-add-doc" id="btn-add-note">+ Aggiungi nota</button>
  `;

  // Documenti: combina PDF locali (nel repo) + link esterni (salvati su Firestore)
  const localDocs = (t.pdf_filenames || []).map(fn => {
    const safe = fn.replace(/[^\w.-]/g, '_');
    return { kind: 'local', name: fn, url: `pdfs/${t.id}__${safe}` };
  });
  const externalDocs = (t.documents || []).map((d, idx) => ({
    kind: 'external', name: d.file_name || 'Documento', url: d.public_url || '#', idx,
  }));
  const allDocs = [...localDocs, ...externalDocs];

  const docsListHtml = allDocs.length
    ? `<div class="doc-list">
        ${allDocs.map(d => `
          <div class="doc-item-row">
            <a class="doc-item" href="${escapeHtml(d.url)}" target="_blank" rel="noopener">
              <div class="doc-icon">${d.kind === 'external' ? '🔗' : 'PDF'}</div>
              <div class="doc-name">${escapeHtml(d.name)}</div>
            </a>
            ${d.kind === 'external' ? `<button class="btn-delete" data-action="del-doc" data-idx="${d.idx}" title="Rimuovi link">🗑</button>` : ''}
          </div>
        `).join('')}
      </div>`
    : `<p class="expenses-empty">Nessun documento.</p>`;

  const docsHtml = `
    ${docsListHtml}
    <button class="btn-add-doc" id="btn-add-doc-link">+ Aggiungi link documento</button>
  `;

  // Cose da portare: checklist mostrata solo per i viaggi non ancora fatti
  // (futuri + idee da pianificare). Sui viaggi passati la sezione non compare.
  const showPacking = t.category !== 'past';
  let packingHtml = '';
  if (showPacking) {
    const packing = t.packing || [];
    // Ordine di visualizzazione: prima le voci attive, poi quelle spuntate in
    // fondo. sort è stabile, quindi mantiene l'ordine relativo dentro ai gruppi.
    const ordered = packing
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => (a.item.done ? 1 : 0) - (b.item.done ? 1 : 0));
    const remaining = packing.filter(p => !p.done).length;

    const packingItems = ordered.length
      ? `<div class="packing-list" id="packing-list">
          ${ordered.map(({ item, idx }) => `
            <div class="packing-item ${item.done ? 'done' : ''}" data-idx="${idx}">
              <label class="packing-check">
                <input type="checkbox" data-action="toggle-packing" data-idx="${idx}" ${item.done ? 'checked' : ''}>
                <span class="packing-text">${escapeHtml(item.text)}</span>
              </label>
              <button class="btn-delete" data-action="del-packing" data-idx="${idx}" title="Elimina">🗑</button>
            </div>
          `).join('')}
        </div>`
      : `<p class="expenses-empty">Niente in lista. Aggiungi le cose da portare.</p>`;

    packingHtml = `
      <div class="trip-section">
        <h3>
          <span>Cose da portare</span>
          ${packing.length ? `<span class="section-total">${remaining} da preparare</span>` : ''}
        </h3>
        ${packingItems}
        <div class="add-packing" id="add-packing">
          <input type="text" placeholder="Aggiungi un elemento (es. Passaporto)" id="packing-input" autocomplete="off">
          <button id="btn-add-packing">+ Aggiungi</button>
        </div>
      </div>
    `;
  }

  content.innerHTML = `
    <div class="trip-hero">
      <div class="trip-hero-cat cat-${t.category}">
        <span class="dot dot-${t.category}"></span>
        ${t.category === 'future' ? 'Prossimo viaggio' : t.category === 'past' ? 'Viaggio fatto' : 'Idea'}
      </div>
      <h1>${flagEmoji(t.country_code)} ${escapeHtml(t.title)}</h1>
      <div class="trip-hero-meta">
        ${placeNames.length ? `<span><b>Dove:</b> ${escapeHtml(placeNames.join(', '))}${(placeNames.length === 1 && t.country) ? ', ' + escapeHtml(t.country) : ''}</span>` : ''}
        ${t.start_date ? `<span><b>Quando:</b> ${fmtRange(t.start_date, t.end_date)}</span>` : ''}
        ${dur ? `<span><b>Durata:</b> ${dur} giorni</span>` : ''}
      </div>
    </div>

    ${placesHtml}

    <div class="trip-section">
      <h3>
        <span>Spese</span>
        <span class="section-total">${fmtMoney(t.expenses_total_eur || 0)} totali</span>
      </h3>
      ${t.expenses && t.expenses.length ? `
        <table class="expenses-table">
          <thead><tr><th>Voce</th><th class="num">Totale</th><th class="num">Giorni</th><th class="num">Giornaliera</th><th></th></tr></thead>
          <tbody id="expenses-tbody">${expensesRows}</tbody>
        </table>
      ` : `<p class="expenses-empty">Nessuna spesa registrata.</p>`}
      <div class="add-expense" id="add-expense">
        <input type="text" placeholder="Voce (es. Volo)" id="exp-name">
        <input type="number" step="0.01" placeholder="€ Totale" id="exp-total">
        <input type="number" placeholder="Giorni" id="exp-days" value="${dur || ''}">
        <button id="btn-add-expense">+ Aggiungi</button>
      </div>
    </div>

    <div class="trip-section">
      <h3><span>Note</span></h3>
      ${notesHtml}
    </div>

    ${packingHtml}

    <div class="trip-section">
      <h3><span>Documenti</span></h3>
      ${docsHtml}
    </div>

    <div class="trip-section trip-section-danger">
      <button class="btn-danger" id="btn-delete-trip">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6h14zM10 11v6M14 11v6"/></svg>
        Elimina viaggio
      </button>
    </div>
  `;

  // ===== Località visitate =====
  // Rimuovi una località (almeno una deve restare).
  content.querySelectorAll('[data-action="del-place"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx);
      if (!Array.isArray(t.places) || !t.places.length) t.places = placesArr.slice();
      if (t.places.length <= 1) { alert('Un viaggio deve avere almeno una località.'); return; }
      if (!confirm('Rimuovere questa località dal viaggio?')) return;
      t.places.splice(idx, 1);
      syncPrimaryLocation(t);
      try {
        await db.saveTrip(t);
        openTripModal(t.id);   // re-render in place
        updateGlobePoints();
        renderList();
        renderStats();
      } catch (e) { alert('Errore: ' + (e?.message || e)); }
    });
  });

  // Aggiungi una località: selezionando un suggerimento la salva subito.
  const tripPlaceInput = document.getElementById('trip-place-input');
  const tripPlaceBox = document.getElementById('trip-place-suggestions');
  if (tripPlaceInput && tripPlaceBox) {
    attachAutocomplete(tripPlaceInput, tripPlaceBox, async (sel) => {
      if (!Array.isArray(t.places) || !t.places.length) t.places = placesArr.slice();
      t.places.push({ name: sel.name, lat: sel.lat, lng: sel.lng, country: sel.country, country_code: sel.country_code });
      syncPrimaryLocation(t);
      try {
        await db.saveTrip(t);
        openTripModal(t.id);   // re-render in place
        updateGlobePoints();
        renderList();
        renderStats();
      } catch (e) { alert('Errore: ' + (e?.message || e)); }
    });
  }

  // Wire add-expense
  document.getElementById('btn-add-expense').addEventListener('click', async () => {
    const name = document.getElementById('exp-name').value.trim();
    const total = parseFloat(document.getElementById('exp-total').value);
    const days = parseInt(document.getElementById('exp-days').value) || dur;
    if (!name || isNaN(total)) {
      alert('Inserisci almeno voce e importo');
      return;
    }
    t.expenses = t.expenses || [];
    t.expenses.push({ name, total_eur: total, days, raw_total: `€${total.toFixed(2)}` });
    t.expenses_total_eur = +(t.expenses.reduce((s, e) => s + (e.total_eur || 0), 0)).toFixed(2);
    await db.saveTrip(t);
    openTripModal(t.id); // re-render
    renderStats();
  });

  content.querySelectorAll('[data-action="del-expense"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const idx = parseInt(btn.dataset.idx);
      t.expenses.splice(idx, 1);
      t.expenses_total_eur = +(t.expenses.reduce((s, e) => s + (e.total_eur || 0), 0)).toFixed(2);
      await db.saveTrip(t);
      openTripModal(t.id);
      renderStats();
    });
  });

  // Wire note editor: autosave on blur su heading e body
  content.querySelectorAll('#notes-editor .note-heading-input, #notes-editor .note-body-input').forEach(el => {
    el.addEventListener('blur', async () => {
      const idx = parseInt(el.dataset.idx);
      const field = el.dataset.field;
      if (!t.notes || !t.notes[idx]) return;
      const newVal = el.value;
      if (t.notes[idx][field] === newVal) return; // nessun cambio
      t.notes[idx][field] = newVal;
      try { await db.saveTrip(t); } catch (e) { alert('Errore nel salvare la nota: ' + (e?.message || e)); }
    });
  });

  // Elimina singola nota
  content.querySelectorAll('.note-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx);
      if (!confirm('Eliminare questa nota?')) return;
      t.notes.splice(idx, 1);
      try {
        await db.saveTrip(t);
        openTripModal(t.id);
      } catch (e) { alert('Errore: ' + (e?.message || e)); }
    });
  });

  // Aggiungi nota
  const addNoteBtn = document.getElementById('btn-add-note');
  if (addNoteBtn) {
    addNoteBtn.addEventListener('click', async () => {
      t.notes = t.notes || [];
      t.notes.push({ heading: 'Nota', body: '' });
      try {
        await db.saveTrip(t);
        openTripModal(t.id);
        // focus sul body della nuova nota
        setTimeout(() => {
          const all = document.querySelectorAll('#notes-editor .note-body-input');
          if (all.length) all[all.length - 1].focus();
        }, 50);
      } catch (e) { alert('Errore: ' + (e?.message || e)); }
    });
  }

  // Wire "Aggiungi link documento"
  const addDocBtn = document.getElementById('btn-add-doc-link');
  if (addDocBtn) {
    addDocBtn.addEventListener('click', async () => {
      const url = (prompt('Incolla il link al documento\n(Google Drive, iCloud, Dropbox, OneDrive, qualsiasi URL pubblico):') || '').trim();
      if (!url) return;
      if (!/^https?:\/\//i.test(url)) { alert('L\'URL deve iniziare con http:// o https://'); return; }
      const defaultName = decodeURIComponent(url.split('/').pop() || 'Documento').split('?')[0] || 'Documento';
      const name = (prompt('Nome del documento:', defaultName) || '').trim();
      if (!name) return;
      try {
        await db.addDocumentLink(t.id, name, url);
        t.documents = t.documents || [];
        t.documents.push({ file_name: name, public_url: url, external: true });
        openTripModal(t.id);
      } catch (e) {
        alert('Errore nel salvare il link: ' + (e?.message || e));
      }
    });
  }

  // Wire delete external doc link
  content.querySelectorAll('[data-action="del-doc"]').forEach(btn => {
    btn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const idx = parseInt(btn.dataset.idx);
      if (!confirm('Rimuovere questo link dal viaggio?')) return;
      t.documents.splice(idx, 1);
      try {
        await db.saveTrip(t);
        openTripModal(t.id);
      } catch (e) {
        alert('Errore: ' + (e?.message || e));
      }
    });
  });

  // ===== Cose da portare =====
  // Aggiungi una voce alla lista (bottone + invio).
  async function addPackingItem() {
    const input = document.getElementById('packing-input');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    t.packing = t.packing || [];
    // Inserisci la nuova voce in coda alle voci attive (prima delle spuntate).
    const firstDone = t.packing.findIndex(p => p.done);
    const item = { text, done: false };
    if (firstDone === -1) t.packing.push(item);
    else t.packing.splice(firstDone, 0, item);
    try {
      await db.saveTrip(t);
      openTripModal(t.id);
      setTimeout(() => document.getElementById('packing-input')?.focus(), 50);
    } catch (e) { alert('Errore: ' + (e?.message || e)); }
  }

  const addPackingBtn = document.getElementById('btn-add-packing');
  if (addPackingBtn) addPackingBtn.addEventListener('click', addPackingItem);
  const packingInput = document.getElementById('packing-input');
  if (packingInput) {
    packingInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addPackingItem(); }
    });
  }

  // Spunta/de-spunta una voce: se spuntata va in fondo, se de-spuntata torna
  // in coda alle voci attive. Resta sempre visibile (barrata se spuntata).
  content.querySelectorAll('[data-action="toggle-packing"]').forEach(cb => {
    cb.addEventListener('change', async () => {
      const idx = parseInt(cb.dataset.idx);
      if (!t.packing || !t.packing[idx]) return;
      const item = t.packing[idx];
      item.done = cb.checked;
      t.packing.splice(idx, 1);
      if (item.done) {
        t.packing.push(item);
      } else {
        const firstDone = t.packing.findIndex(p => p.done);
        if (firstDone === -1) t.packing.push(item);
        else t.packing.splice(firstDone, 0, item);
      }
      try { await db.saveTrip(t); openTripModal(t.id); }
      catch (e) { alert('Errore: ' + (e?.message || e)); }
    });
  });

  // Elimina una voce dalla lista.
  content.querySelectorAll('[data-action="del-packing"]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx);
      if (!t.packing || !t.packing[idx]) return;
      t.packing.splice(idx, 1);
      try { await db.saveTrip(t); openTripModal(t.id); }
      catch (e) { alert('Errore: ' + (e?.message || e)); }
    });
  });

  // Wire delete trip
  document.getElementById('btn-delete-trip').addEventListener('click', async () => {
    const ok = confirm(`Vuoi davvero eliminare il viaggio "${t.title}"?\n\nQuesta azione non si può annullare. Verranno persi: dati, spese, note e link ai documenti.`);
    if (!ok) return;
    try {
      await db.deleteTrip(t.id);
      state.trips = state.trips.filter(x => x.id !== t.id);
      closeTripModal();
      renderList();
      renderStats();
      updateGlobePoints();
    } catch (e) {
      alert('Errore nell\'eliminazione: ' + (e?.message || e));
    }
  });
}

/* ============== PLACE MODAL (più viaggi nello stesso posto) ============== */
// Momento di apertura: dopo un tap il browser genera un "click fantasma" nello
// stesso punto dello schermo, che cadrebbe sulla scheda appena aperta e la
// chiuderebbe all'istante (sul telefono si vedeva solo un lampo).
let placeModalOpenedAt = 0;

function openPlaceModal(group) {
  document.getElementById('place-modal-title').innerHTML =
    `${flagEmoji(group.country_code)} ${escapeHtml(group.name)}`;
  const totale = group.trips.reduce((s, t) => s + (t.expenses_total_eur || 0), 0);
  document.getElementById('place-modal-sub').textContent =
    `${group.count} viaggi${totale > 0 ? ` • ${fmtMoney(totale)} in totale` : ''}`;

  const list = document.getElementById('place-modal-list');
  list.innerHTML = group.trips.map(t => `
    <button class="place-trip cat-${t.category}" data-trip-id="${t.id}" data-place-idx="${t.placeIdx}">
      <span class="place-trip-body">
        <span class="place-trip-title">${escapeHtml(t.title)}</span>
        <span class="place-trip-meta">${t.start_date ? fmtRange(t.start_date, t.end_date) : 'data da definire'}</span>
      </span>
      ${t.expenses_total_eur > 0 ? `<span class="place-trip-spent">${fmtMoney(t.expenses_total_eur)}</span>` : ''}
    </button>`).join('');

  list.querySelectorAll('.place-trip').forEach(btn => {
    btn.addEventListener('click', () => {
      closePlaceModal();
      openTripModal(btn.dataset.tripId, Number(btn.dataset.placeIdx));
    });
  });

  document.getElementById('place-modal').classList.remove('hidden');
  placeModalOpenedAt = Date.now();
}

function closePlaceModal() {
  document.getElementById('place-modal').classList.add('hidden');
}

function closeTripModal() {
  document.getElementById('trip-modal').classList.add('hidden');
  state.openTripId = null;
  updateGlobePoints();
  renderList();
}

/* ============== NEW TRIP FORM ============== */
function openNewTripModal() {
  editingTripId = null;
  document.getElementById('new-trip-form').reset();
  formPlaces = [emptyPlace()];
  renderFormPlaces();
  document.getElementById('new-trip-heading').textContent = 'Nuovo viaggio';
  document.getElementById('submit-new-trip').textContent = 'Crea viaggio';
  document.getElementById('new-trip-notes-field').classList.remove('hidden');
  document.getElementById('new-trip-modal').classList.remove('hidden');
}

// Apre lo stesso modale del "nuovo viaggio" ma in modalità modifica:
// precompila nome, luogo e date e, al salvataggio, aggiorna il viaggio esistente.
function openEditTripModal(id) {
  const t = state.trips.find(x => x.id === id);
  if (!t) return;
  editingTripId = id;
  const form = document.getElementById('new-trip-form');
  form.reset();
  form.title.value = t.title || '';
  formPlaces = (t.places && t.places.length)
    ? t.places.map(p => ({ ...p }))
    : (t.lat != null
        ? [{ name: t.location_name || '', lat: t.lat, lng: t.lng, country: t.country || '', country_code: t.country_code || '' }]
        : [emptyPlace()]);
  renderFormPlaces();
  form.start_date.value = t.start_date || '';
  form.end_date.value = t.end_date || '';
  document.getElementById('new-trip-heading').textContent = 'Modifica viaggio';
  document.getElementById('submit-new-trip').textContent = 'Salva modifiche';
  // In modifica le note si gestiscono dalla scheda del viaggio: nascondo il campo.
  document.getElementById('new-trip-notes-field').classList.add('hidden');
  document.getElementById('new-trip-modal').classList.remove('hidden');
}

function closeNewTripModal() {
  editingTripId = null;
  document.getElementById('new-trip-notes-field').classList.remove('hidden');
  document.getElementById('new-trip-modal').classList.add('hidden');
}

/* ============== LOCATION AUTOCOMPLETE (Nominatim) ============== */
// Ricerca geografica condivisa: ritorna una lista di località normalizzate.
async function geocodeSearch(q) {
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=5&addressdetails=1`;
  const res = await fetch(url, { headers: { 'Accept-Language': 'it' } });
  const data = await res.json();
  return data.map(r => ({
    name: r.display_name.split(',').slice(0, 2).join(',').trim(),
    lat: +r.lat,
    lng: +r.lon,
    country: r.address?.country || '',
    country_code: (r.address?.country_code || '').toUpperCase(),
  }));
}

// Collega un autocomplete a una coppia input + box suggerimenti.
// onSelect(place) viene chiamato quando l'utente sceglie un suggerimento;
// onType() (opzionale) quando l'utente digita (per invalidare coordinate vecchie).
function attachAutocomplete(input, box, onSelect, onType) {
  let deb = null;
  input.addEventListener('input', () => {
    if (onType) onType();
    const q = input.value.trim();
    if (deb) clearTimeout(deb);
    if (q.length < 3) { box.classList.remove('open'); box.innerHTML = ''; return; }
    deb = setTimeout(async () => {
      try {
        const results = await geocodeSearch(q);
        box.innerHTML = results.map(r => `
          <div class="location-suggestion" data-lat="${r.lat}" data-lng="${r.lng}" data-cc="${r.country_code}" data-country="${escapeHtml(r.country)}" data-name="${escapeHtml(r.name)}">
            <span class="sug-flag">${flagEmoji(r.country_code)}</span>
            <div class="sug-name">${escapeHtml(r.name)}</div>
            <div class="sug-country">${escapeHtml(r.country)}</div>
          </div>`).join('');
        box.classList.toggle('open', results.length > 0);
        box.querySelectorAll('.location-suggestion').forEach(item => {
          item.addEventListener('click', () => {
            onSelect({
              name: item.dataset.name,
              lat: +item.dataset.lat,
              lng: +item.dataset.lng,
              country: item.dataset.country,
              country_code: item.dataset.cc,
            });
            box.classList.remove('open');
            box.innerHTML = '';
          });
        });
      } catch (e) { console.warn('geocoding fail', e); }
    }, 400);
  });
}

// Allinea i campi legacy (location_name/lat/lng/country/country_code) alla
// prima località dell'array places. Da chiamare prima di ogni salvataggio.
function syncPrimaryLocation(t) {
  const p = (t.places && t.places[0]) || null;
  if (p) {
    t.location_name = p.name;
    t.lat = p.lat;
    t.lng = p.lng;
    t.country = p.country;
    t.country_code = p.country_code;
  }
}

/* ===== Editor località nel form crea/modifica viaggio ===== */
// Stato delle località mentre si compila il form (può contenere righe vuote
// o parziali; vengono filtrate al submit).
let formPlaces = [];

function emptyPlace() { return { name: '', lat: null, lng: null, country: '', country_code: '' }; }

function renderFormPlaces() {
  const list = document.getElementById('form-places-list');
  if (!list) return;
  list.innerHTML = formPlaces.map((p, i) => `
    <div class="place-row" data-place-idx="${i}">
      <span class="place-flag">${flagEmoji(p.country_code)}</span>
      <div class="location-field place-field">
        <input type="text" class="place-input" data-place-idx="${i}" value="${escapeHtml(p.name || '')}" placeholder="Inizia a scrivere... es. New York" autocomplete="off">
        <div class="location-suggestions"></div>
      </div>
      <button type="button" class="place-remove btn-delete" data-place-idx="${i}" title="Rimuovi località">🗑</button>
    </div>
  `).join('');

  list.querySelectorAll('.place-row').forEach(row => {
    const i = parseInt(row.dataset.placeIdx);
    const input = row.querySelector('.place-input');
    const box = row.querySelector('.location-suggestions');
    const flag = row.querySelector('.place-flag');
    attachAutocomplete(
      input, box,
      (sel) => {
        formPlaces[i] = { name: sel.name, lat: sel.lat, lng: sel.lng, country: sel.country, country_code: sel.country_code };
        input.value = sel.name;
        flag.textContent = flagEmoji(sel.country_code);
      },
      () => {
        // l'utente sta digitando: aggiorna il nome ma invalida le coordinate
        formPlaces[i].name = input.value;
        formPlaces[i].lat = null;
        formPlaces[i].lng = null;
      }
    );
  });

  list.querySelectorAll('.place-remove').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.placeIdx);
      formPlaces.splice(idx, 1);
      if (formPlaces.length === 0) formPlaces.push(emptyPlace());
      renderFormPlaces();
    });
  });
}

async function submitNewTrip(e) {
  e.preventDefault();
  const f = e.target;
  const title = f.title.value.trim();
  const start = f.start_date.value;
  const end = f.end_date.value;
  const notes = f.notes ? f.notes.value.trim() : '';

  // Raccogli le località valide. Per le righe con nome ma senza coordinate
  // (l'utente ha digitato ma non selezionato), tenta un ultimo geocoding.
  const places = [];
  for (const p of formPlaces) {
    if (p && p.lat != null && p.lng != null && !isNaN(p.lat) && !isNaN(p.lng)) {
      places.push({ name: p.name, lat: p.lat, lng: p.lng, country: p.country, country_code: p.country_code });
    } else if (p && p.name && p.name.trim()) {
      try {
        const res = await geocodeSearch(p.name.trim());
        if (res[0]) places.push({ name: p.name.trim(), lat: res[0].lat, lng: res[0].lng, country: res[0].country, country_code: res[0].country_code });
      } catch { /* gestito sotto dal controllo places.length */ }
    }
  }

  if (!title) { alert('Inserisci il nome del viaggio'); return; }
  if (!places.length) {
    alert('Aggiungi almeno una località selezionando un suggerimento dalla lista.');
    return;
  }

  const category = start > todayISO() ? 'future' : 'past';
  const primary = places[0];

  // ===== Modalità MODIFICA: aggiorno nome, località e date del viaggio esistente =====
  if (editingTripId) {
    const t = state.trips.find(x => x.id === editingTripId);
    if (!t) { closeNewTripModal(); return; }
    t.title = title;
    t.places = places;
    syncPrimaryLocation(t);
    t.start_date = start; t.end_date = end;
    t.category = category;
    try {
      await db.saveTrip(t);
    } catch (err) {
      alert('Errore nel salvare le modifiche: ' + (err?.message || err));
      return;
    }
    const savedId = t.id;
    closeNewTripModal();
    updateGlobePoints();
    renderList();
    renderStats();
    openTripModal(savedId); // ridisegna la scheda con i dati aggiornati
    return;
  }

  // ===== Modalità CREA: nuovo viaggio =====
  const newTrip = {
    id: crypto.randomUUID().replace(/-/g, '').slice(0, 32),
    title,
    places,
    location_name: primary.name, lat: primary.lat, lng: primary.lng,
    country: primary.country, country_code: primary.country_code,
    start_date: start, end_date: end,
    category,
    expenses: [],
    expenses_total_eur: 0,
    notes: notes ? [{ heading: 'Note', body: notes }] : [],
    packing: [],
    pdf_filenames: [],
  };

  await db.saveTrip(newTrip);
  state.trips.push(newTrip);
  closeNewTripModal();
  updateGlobePoints();
  renderList();
  renderStats();
  setTimeout(() => openTripModal(newTrip.id), 200);
}

/* ============== ESCAPE HTML ============== */
function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

/* ============== INIT ============== */
async function init() {
  initGlobe();
  state.trips = await db.loadTrips();
  document.getElementById('loader').classList.add('gone');
  setTimeout(() => document.getElementById('loader').remove(), 500);
  updateGlobePoints();
  renderList();
  renderStats();

  // Filters
  document.querySelectorAll('#filter-pills .pill').forEach(p => {
    p.addEventListener('click', () => {
      document.querySelectorAll('#filter-pills .pill').forEach(x => x.classList.remove('active'));
      p.classList.add('active');
      state.filter = p.dataset.filter;
      updateGlobePoints();
      renderList();
    });
  });

  // Search
  document.getElementById('search').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderList();
  });

  // New trip
  document.getElementById('btn-new-trip').addEventListener('click', openNewTripModal);
  document.getElementById('new-trip-modal-close').addEventListener('click', closeNewTripModal);
  document.getElementById('cancel-new-trip').addEventListener('click', closeNewTripModal);
  document.getElementById('new-trip-form').addEventListener('submit', submitNewTrip);

  // "+ Aggiungi località" nel form: aggiunge una riga vuota e vi mette il focus
  document.getElementById('btn-add-form-place').addEventListener('click', () => {
    formPlaces.push(emptyPlace());
    renderFormPlaces();
    const inputs = document.querySelectorAll('#form-places-list .place-input');
    if (inputs.length) inputs[inputs.length - 1].focus();
  });

  // Chiudi i menu di autocomplete cliccando fuori da un campo località
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.location-field')) {
      document.querySelectorAll('.location-suggestions.open').forEach(b => b.classList.remove('open'));
    }
  });

  // Trip modal close
  document.getElementById('trip-modal-close').addEventListener('click', closeTripModal);

  // Trip modal edit (matita): apre il form precompilato sul viaggio aperto
  document.getElementById('trip-modal-edit').addEventListener('click', () => {
    if (state.openTripId) openEditTripModal(state.openTripId);
  });
  document.getElementById('trip-modal').addEventListener('click', (e) => {
    if (e.target.id === 'trip-modal') closeTripModal();
  });
  document.getElementById('new-trip-modal').addEventListener('click', (e) => {
    if (e.target.id === 'new-trip-modal') closeNewTripModal();
  });

  // Place modal (lista dei viaggi fatti nella stessa destinazione)
  const placeModal = document.getElementById('place-modal');
  // Filtro anti "click fantasma": il click che il browser genera dopo il tap
  // sul pin arriverebbe sulla scheda appena aperta e la richiuderebbe subito.
  placeModal.addEventListener('click', (e) => {
    if (Date.now() - placeModalOpenedAt < 400) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  document.getElementById('place-modal-close').addEventListener('click', closePlaceModal);
  placeModal.addEventListener('click', (e) => {
    if (e.target.id === 'place-modal') closePlaceModal();
  });

  // Esc closes modals
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeTripModal(); closeNewTripModal(); closePlaceModal(); }
  });
}

init();
