#!/usr/bin/env node
/**
 * Builds assets/us-map.json: a pre-projected, dependency-free US map
 * (contiguous states) plus x/y anchors for every preset region, so the
 * browser never needs d3.
 *
 * Uses the Albers-style conic conformal projection, fitted to include
 * the Canadian preset cities (Toronto, Vancouver, Montréal).
 *
 * Run: npm install && node scripts/build-map.mjs
 * (downloads us-atlas states-10m.json into scripts/.cache on first run)
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { geoConicConformal, geoPath } from 'd3-geo';
import * as topojson from 'topojson-client';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CACHE = path.join(ROOT, 'scripts', '.cache');
const OUT = path.join(ROOT, 'assets', 'us-map.json');
// FIPS -> USPS abbr for shading/clicking individual states
const FIPS_TO_ABBR = {
  '01': 'AL', '04': 'AZ', '05': 'AR', '06': 'CA', '08': 'CO', '09': 'CT', '10': 'DE', '11': 'DC',
  '12': 'FL', '13': 'GA', '16': 'ID', '17': 'IL', '18': 'IN', '19': 'IA', '20': 'KS', '21': 'KY',
  '22': 'LA', '23': 'ME', '24': 'MD', '25': 'MA', '26': 'MI', '27': 'MN', '28': 'MS', '29': 'MO',
  '30': 'MT', '31': 'NE', '32': 'NV', '33': 'NH', '34': 'NJ', '35': 'NM', '36': 'NY', '37': 'NC',
  '38': 'ND', '39': 'OH', '40': 'OK', '41': 'OR', '42': 'PA', '44': 'RI', '45': 'SC', '46': 'SD',
  '47': 'TN', '48': 'TX', '49': 'UT', '50': 'VT', '51': 'VA', '53': 'WA', '54': 'WV', '55': 'WI',
  '56': 'WY',
};
const ATLAS_URL = 'https://cdn.jsdelivr.net/npm/us-atlas@3/states-10m.json';

// Region anchors (region id -> [lat, lng]) — keep in sync with presets.js
const ANCHORS = {
  "atlanta": [33.75, -84.39],
  "charlotte": [35.23, -80.84],
  "raleigh": [35.78, -78.64],
  "dallas": [32.78, -96.80],
  "houston": [29.76, -95.37],
  "boston": [42.36, -71.06],
  "new-york": [40.85, -73.94],
  "los-angeles": [34.05, -118.24],
  "orange-county": [33.68, -117.83],
  "chicago": [41.88, -87.63],
  "philadelphia": [40.10, -75.30],
  "bay-area": [37.55, -122.10],
  "denver": [39.74, -104.99],
  "miami": [26.30, -80.90],
  "seattle": [47.61, -122.33],
  "detroit": [42.60, -83.30],
  "dc": [38.91, -77.04],
  "minnesota": [44.98, -93.27],
  "arizona": [33.45, -112.07],
  "tennessee": [35.90, -86.60],
  "kansas-city": [39.10, -94.58],
  "st-louis": [38.63, -90.20],
  "pittsburgh": [40.44, -79.99],
  "cleveland": [41.30, -81.90],
  "cincinnati": [39.10, -84.51],
  "indianapolis": [39.77, -86.16],
  "las-vegas": [36.17, -115.14],
  "tampa-bay": [27.95, -82.46],
  "new-orleans": [29.95, -90.07],
  "milwaukee": [43.30, -88.60],
  "utah": [40.76, -111.89],
  "okc": [35.47, -97.52],
  "san-diego": [32.72, -117.16],
  "portland": [45.52, -122.68],
  "sacramento": [38.58, -121.49],
  "buffalo": [42.95, -78.60],
  "orlando": [28.54, -81.38],
  "austin": [30.27, -97.74],
  "toronto": [43.65, -79.38],
  "vancouver": [49.28, -123.12],
  "montreal": [45.50, -73.57],
};

const W = 960, H = 580;
// Lower 48 + DC only; AK/HI/territories excluded
const EXCLUDE = new Set(['02', '15', '60', '66', '69', '72', '78']);

async function getAtlas() {
  await mkdir(CACHE, { recursive: true });
  const file = path.join(CACHE, 'states-10m.json');
  if (!existsSync(file)) {
    console.log('downloading us-atlas…');
    const res = await fetch(ATLAS_URL);
    if (!res.ok) throw new Error(`atlas download failed: ${res.status}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
  }
  return JSON.parse(await readFile(file, 'utf8'));
}

const round1 = (s) => s.replace(/-?\d+\.\d+/g, (m) => Number(m).toFixed(1));

async function main() {
  const us = await getAtlas();
  const kept = us.objects.states.geometries.filter((g) => !EXCLUDE.has(String(g.id).padStart(2, '0').slice(0, 2)));

  const geoFeatures = { type: 'GeometryCollection', geometries: kept };
  const fitCollection = {
    type: 'FeatureCollection',
    features: [
      ...topojson.feature(us, geoFeatures).features,
      // invisible anchor points so the fit includes the Canadian cities
      ...Object.entries(ANCHORS).filter(([id]) => ['toronto', 'vancouver', 'montreal'].includes(id))
        .map(([, [lat, lng]]) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lng, lat] } })),
    ],
  };

  const projection = geoConicConformal()
    .parallels([29.5, 45.5])
    .rotate([96, 0])
    .precision(0.4)
    .fitExtent([[15, 30], [W - 15, H - 10]], fitCollection);
  const pathGen = geoPath(projection);

  // Individual state paths (for per-state shading in state mode)
  const states = {};
  const stateDots = {};
  for (const geom of kept) {
    const fips = String(geom.id).padStart(2, '0').slice(0, 2);
    const abbr = FIPS_TO_ABBR[fips];
    if (!abbr) continue;
    const feature = topojson.feature(us, geom);
    states[abbr] = round1(pathGen(feature));
    const c = pathGen.centroid(feature);
    if (c.every(Number.isFinite)) stateDots[abbr] = [+c[0].toFixed(1), +c[1].toFixed(1)];
  }

  const dots = {};
  for (const [id, [lat, lng]] of Object.entries(ANCHORS)) {
    const p = projection([lng, lat]);
    if (p) dots[id] = [+p[0].toFixed(1), +p[1].toFixed(1)];
  }

  const out = { w: W, h: H, states, dots, stateDots };
  await mkdir(path.dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out));
  console.log(`us-map.json written: ${Math.round((await readFile(OUT)).length / 1024)}KB, ${Object.keys(dots).length} city anchors, ${Object.keys(stateDots).length} state anchors`);
}

main();
