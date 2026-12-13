#!/usr/bin/env node
/**
 * Fetches all snowmobile trails in Sweden from OpenStreetMap (Overpass API)
 * and saves them as small 1° x 1° tiles that SkoterTracker loads from this site.
 *
 * Run by .github/workflows/skoterleder.yml once a week, so the app itself never
 * has to call Overpass from the browser (public Overpass servers block or
 * rate-limit browser traffic).
 *
 * Usage: node scripts/fetch-skoterleder.mjs [outputDir]
 */
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const OUT_DIR = process.argv[2] ?? 'skotertracker/data/trails';
const SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
// Overpass asks clients to identify themselves.
const USER_AGENT = 'SkoterTracker/1.0 (+https://elinthim.github.io/elinthim-portfolio/skotertracker/)';

// Sweden in 10 parts: five 3° bands of latitude, each split into a west and an east half.
// Fewer, larger queries are kinder to Overpass – snowmobile data is small.
export const CHUNKS = [55, 58, 61, 64, 67].flatMap((south) => [
  { south, west: 10, north: south + 3, east: 17.5 },
  { south, west: 17.5, north: south + 3, east: 25 },
]);
const PAUSE_MS = Number(process.env.SKOTER_PAUSE_MS ?? 5000);
// ~10 m. Plenty for drawing trails at zoom 9–15, and keeps the files small.
const SIMPLIFY_TOLERANCE = 0.0001;
const DECIMALS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function chunkQuery(b) {
  const box = `${b.south},${b.west},${b.north},${b.east}`;
  return `[out:json][timeout:300];
(
  way["snowmobile"~"^(yes|designated)$"](${box});
  relation["route"="snowmobile"](${box});
);
out geom;`;
}

/** Short readable reason from an Overpass error page (HTML/XML) or JSON remark. */
export function errorReason(text) {
  const remark = text.match(/runtime (?:error|remark):[^<\n]*/i);
  if (remark) return remark[0].replace(/["}\s]+$/, '').trim();
  return text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

async function query(q) {
  let lastError;
  for (const server of SERVERS) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await fetch(server, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
          body: `data=${encodeURIComponent(q)}`,
        });
        const text = await res.text();
        if (res.ok) {
          const data = parseOverpass(text);
          if (data) return data;
          // Overpass sometimes answers 200 with an XML/HTML error page or a "runtime error" remark.
          lastError = new Error(`${server} sent an error instead of data: ${errorReason(text)}`);
        } else {
          lastError = new Error(`${server} answered ${res.status}: ${errorReason(text)}`);
        }
        console.warn(`attempt ${attempt}: ${lastError.message}`);
        // 4xx other than 429 won't get better by retrying this server.
        if (!res.ok && res.status >= 400 && res.status < 500 && res.status !== 429) break;
      } catch (err) {
        lastError = err;
        console.warn(`attempt ${attempt}: ${server} failed: ${err}`);
      }
      // Busy servers need real breathing room: 30 s, 60 s, 120 s.
      await sleep(PAUSE_MS * 6 * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

/** JSON with elements and no runtime error, or null. Exported for tests. */
export function parseOverpass(text) {
  try {
    const data = JSON.parse(text);
    if (!Array.isArray(data.elements)) return null;
    if (typeof data.remark === 'string' && /error/i.test(data.remark)) return null;
    return data;
  } catch {
    return null;
  }
}

/** Douglas–Peucker line simplification on [lat, lng] points. */
export function simplify(points, tolerance) {
  if (points.length <= 2) return points;
  const [a, b] = [points[0], points[points.length - 1]];
  let maxDist = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicular(points[i], a, b);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist <= tolerance) return [a, b];
  const left = simplify(points.slice(0, index + 1), tolerance);
  const right = simplify(points.slice(index), tolerance);
  return [...left.slice(0, -1), ...right];
}

function perpendicular(p, a, b) {
  const [y, x] = p;
  const [y1, x1] = a;
  const [y2, x2] = b;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(x - x1, y - y1);
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

export const tileKey = (lat, lng) => `${Math.floor(lat)}_${Math.floor(lng)}`;

/**
 * Collects unique trail lines from Overpass elements. A way that is both tagged
 * itself and part of a route relation is kept once, with the route's name as fallback.
 */
export function collectLines(elements) {
  const lines = new Map(); // key -> { id, name, kind, points }
  for (const el of elements) {
    if (el.type === 'way' && el.geometry?.length >= 2) {
      const existing = lines.get(`w${el.id}`);
      lines.set(`w${el.id}`, {
        id: `w${el.id}`,
        name: el.tags?.name ?? el.tags?.ref ?? existing?.name,
        kind: existing?.kind ?? 'w',
        points: el.geometry.map((p) => [p.lat, p.lon]),
      });
    }
    if (el.type === 'relation') {
      const routeName = el.tags?.name ?? el.tags?.ref;
      for (const m of el.members ?? []) {
        if (m.type !== 'way' || !(m.geometry?.length >= 2)) continue;
        const key = `w${m.ref}`;
        const existing = lines.get(key);
        lines.set(key, {
          id: key,
          name: existing?.name ?? routeName,
          kind: 'r',
          points: existing?.points ?? m.geometry.map((p) => [p.lat, p.lon]),
        });
      }
    }
  }
  return [...lines.values()];
}

/** Splits each line into pieces per 1° tile. Pieces share their boundary point so lines stay joined. */
export function toTiles(lines) {
  const tiles = new Map();
  const round = (n) => Math.round(n * 10 ** DECIMALS) / 10 ** DECIMALS;

  for (const line of lines) {
    const points = simplify(line.points, SIMPLIFY_TOLERANCE);
    let current = [points[0]];
    let key = tileKey(...points[0]);
    const flush = () => {
      if (current.length < 2) return;
      const list = tiles.get(key) ?? [];
      const piece = { i: line.id, k: line.kind, c: current.flatMap(([la, ln]) => [round(la), round(ln)]) };
      if (line.name) piece.n = line.name;
      list.push(piece);
      tiles.set(key, list);
    };
    for (let i = 1; i < points.length; i++) {
      const next = tileKey(...points[i]);
      current.push(points[i]);
      if (next !== key) {
        flush();
        key = next;
        current = [points[i - 1], points[i]];
      }
    }
    flush();
  }
  return tiles;
}

/* ---------- Place names for the search box ---------- */

// Short type codes keep places.json small. Order = ranking in search results.
export const PLACE_TYPES = {
  city: 'c',
  town: 't',
  village: 'v',
  peak: 'p',
  alpine_hut: 'u',
  wilderness_hut: 'u',
  hamlet: 'h',
  locality: 'l',
  shelter: 's',
};

export function placeQueries() {
  const area = 'area["ISO3166-1"="SE"][admin_level=2]->.se;';
  return [
    `[out:json][timeout:300];${area}node["place"~"^(city|town|village|hamlet|locality)$"]["name"](area.se);out;`,
    `[out:json][timeout:300];${area}node["natural"="peak"]["name"](area.se);out;`,
    `[out:json][timeout:300];${area}(nwr["tourism"~"^(alpine_hut|wilderness_hut)$"]["name"](area.se);node["amenity"="shelter"]["name"](area.se););out center;`,
  ];
}

/** Compact rows [name, lat, lng, type] from Overpass elements. Exported for tests. */
export function toPlaces(elements) {
  const seen = new Set();
  const rows = [];
  for (const el of elements) {
    const name = el.tags?.name?.trim();
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    const kind = el.tags?.place ?? (el.tags?.natural === 'peak' ? 'peak' : el.tags?.tourism ?? el.tags?.amenity);
    const type = PLACE_TYPES[kind];
    if (!name || lat == null || lon == null || !type) continue;
    const key = `${name}|${lat.toFixed(3)}|${lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push([name, Math.round(lat * 1e4) / 1e4, Math.round(lon * 1e4) / 1e4, type]);
  }
  return rows.sort((a, b) => a[0].localeCompare(b[0], 'sv'));
}

async function fetchPlaces() {
  const elements = [];
  for (const q of placeQueries()) {
    const data = await query(q);
    elements.push(...data.elements);
    console.log(`places query: ${data.elements.length} elements`);
    await sleep(PAUSE_MS);
  }
  const places = toPlaces(elements);
  if (places.length < 1000) throw new Error(`Only ${places.length} places found, keeping the old file.`);
  const out = join(OUT_DIR, '..', 'places.json');
  await writeFile(out, JSON.stringify({ source: 'OpenStreetMap contributors (ODbL)', p: places }));
  console.log(`Saved ${places.length} places to ${out}`);
}

/** Splits a box into four quarters. Exported for tests. */
export function quarters(b) {
  const midLat = (b.south + b.north) / 2;
  const midLng = (b.west + b.east) / 2;
  return [
    { south: b.south, west: b.west, north: midLat, east: midLng },
    { south: b.south, west: midLng, north: midLat, east: b.east },
    { south: midLat, west: b.west, north: b.north, east: midLng },
    { south: midLat, west: midLng, north: b.north, east: b.east },
  ];
}

/** Fetches one box; if the servers give up on it, tries its four quarters instead (twice at most). */
async function fetchChunk(box, depth = 0) {
  const label = `${box.south},${box.west}–${box.north},${box.east}`;
  try {
    const data = await query(chunkQuery(box));
    console.log(`chunk ${label}: ${data.elements.length} elements`);
    return data.elements;
  } catch (err) {
    if (depth >= 2) throw err;
    console.warn(`chunk ${label} failed, trying it in four smaller parts`);
    const parts = [];
    for (const q of quarters(box)) {
      parts.push(...(await fetchChunk(q, depth + 1)));
      await sleep(PAUSE_MS);
    }
    return parts;
  }
}

async function updateTrails() {
  const elements = new Map();
  for (const box of CHUNKS) {
    for (const el of await fetchChunk(box)) elements.set(`${el.type}${el.id}`, el);
    await sleep(PAUSE_MS);
  }

  const lines = collectLines([...elements.values()]);
  const tiles = toTiles(lines);
  if (lines.length < 100) {
    // Something is clearly wrong (Sweden has thousands of trail ways) – keep the old data.
    throw new Error(`Only ${lines.length} trail lines found, refusing to overwrite the data.`);
  }

  await mkdir(OUT_DIR, { recursive: true });
  for (const file of await readdir(OUT_DIR)) await rm(join(OUT_DIR, file));
  for (const [key, pieces] of tiles) {
    await writeFile(join(OUT_DIR, `${key}.json`), JSON.stringify({ t: pieces }));
  }
  const index = { generatedAt: new Date().toISOString(), source: 'OpenStreetMap contributors (ODbL)', tiles: [...tiles.keys()].sort() };
  await writeFile(join(OUT_DIR, 'index.json'), JSON.stringify(index));
  console.log(`Saved ${lines.length} trail lines in ${tiles.size} tiles to ${OUT_DIR}`);
}

/**
 * Trails and places are independent: if one fails, the other is still saved
 * and the old files for the failed part are kept. The job only fails if both do.
 */
async function main() {
  const results = await Promise.allSettled([updateTrails()]);
  results.push(...(await Promise.allSettled([fetchPlaces()])));
  const [trails, places] = results;
  if (trails.status === 'rejected') console.warn(`Kept the old trails: ${trails.reason}`);
  if (places.status === 'rejected') console.warn(`Kept the old places: ${places.reason}`);
  if (trails.status === 'rejected' && places.status === 'rejected') process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
