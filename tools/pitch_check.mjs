#!/usr/bin/env node
// pitch_check.mjs <photo folder> <mission.kmz>
//
// Did the photos come out at the pitch the mission planned? Each photo is matched
// to its nearest waypoint by GPS (XMP drone-dji:GpsLatitude / GpsLongitude /
// RelativeAltitude), and its real gimbal pitch (drone-dji:GimbalPitchDegree) is
// compared with two things: the pitch the waypoint's gimbalRotate asked for, and
// the angle that aims straight at the waypoint's POI (lat, lon, height).
//
// 2026-12-10 on the 11 Sep flights (POI written at height 0): 3.5 deg median off
// the plan, 0.2 deg off the POI aim - DJI Fly aims at the POI in towardPOI. The
// planner now writes the POI at the planned aim height, so after the next flight
// both numbers should be small; if "vs plan" stays large, DJI ignores the POI
// height and the orbit needs explicit yaw instead (docs/2026-12-10-gimbal-aims-at-poi.md).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { unzip } from '../js/kmzread.js';

const [dir, kmz] = process.argv.slice(2);
if (!dir || !kmz) {
  console.error('usage: node tools/pitch_check.mjs <photo folder> <mission.kmz>');
  process.exit(2);
}

const RAD = Math.PI / 180;
const flat = (a, b) => Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * 111320 * Math.cos(a.lat * RAD));

// Waypoints in file order, each with the pitch in force there (a gimbalRotate
// holds until the next one) and its POI when the heading is towardPOI.
const files = await unzip(readFileSync(kmz));
const wpml = new TextDecoder().decode(files.get('wpmz/waylines.wpml'));
const wps = [];
let pitch = null;
for (const [, pm] of wpml.matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)) {
  const [lon, lat] = pm.match(/<coordinates>\s*([^<]+)<\/coordinates>/)[1].trim().split(',').map(Number);
  const alt = Number((pm.match(/<wpml:executeHeight>([^<]+)</) || [])[1]);
  const rot = [...pm.matchAll(/<wpml:gimbalPitchRotateAngle>([^<]+)</g)].map((x) => Number(x[1]));
  if (rot.length) pitch = rot[rot.length - 1];
  let poi = null;
  if (/<wpml:waypointHeadingMode>towardPOI</.test(pm)) {
    const [plat, plon, pz] = pm.match(/<wpml:waypointPoiPoint>([^<]+)</)[1].split(',').map(Number);
    poi = { lat: plat, lon: plon, alt: pz };
  }
  wps.push({ lat, lon, alt, pitch, poi });
}

const xmp = (s, k) => {
  const m = s.match(new RegExp(`drone-dji:${k}="([^"]+)"`));
  return m ? Number(m[1]) : NaN;
};
const photos = readdirSync(dir).filter((f) => /\.jpe?g$/i.test(f)).sort().map((f) => {
  const s = readFileSync(join(dir, f)).subarray(0, 200000).toString('latin1');
  return { f, lat: xmp(s, 'GpsLatitude'), lon: xmp(s, 'GpsLongitude'), alt: xmp(s, 'RelativeAltitude'),
           pitch: xmp(s, 'GimbalPitchDegree') };
}).filter((p) => [p.lat, p.lon, p.alt, p.pitch].every(Number.isFinite));

const vsPlan = [], vsPoi = [];
let far = 0;
for (const p of photos) {
  let best = null, bd = Infinity;
  for (const w of wps) {
    const d = Math.hypot(flat(p, w), p.alt - w.alt);
    if (d < bd) { bd = d; best = w; }
  }
  far = Math.max(far, bd);
  if (best.pitch != null) vsPlan.push(Math.abs(p.pitch - best.pitch));
  if (best.poi) {
    const aim = -Math.atan2(p.alt - best.poi.alt, flat(p, best.poi)) / RAD;
    vsPoi.push(Math.abs(p.pitch - aim));
  }
}
const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(1) : '-');
console.log(`${photos.length} photos with GPS + gimbal XMP, ${wps.length} waypoints, farthest photo ${far.toFixed(1)} m from its waypoint`);
console.log(`median |actual - planned pitch|: ${med(vsPlan)} deg  (${vsPlan.length} photos)`);
console.log(`median |actual - aim at the POI|: ${med(vsPoi)} deg  (${vsPoi.length} photos at towardPOI waypoints)`);
