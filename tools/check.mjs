#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readZip } from './unzip.mjs';
import { parseXml, find, first, textOf, walk, tagOf } from './xml.mjs';

// The CLI around js/check.js: read a KMZ from disk, print what is in it, and
// optionally diff its element vocabulary against a mission DJI Fly wrote itself.
import { checkFiles } from '../js/check.js';

export function checkKmz(buf, label = 'kmz') {
  let files;
  try { files = readZip(buf); } catch (e) { return { errors: [`${e.message}`], warnings: [], info: {} }; }
  return checkFiles(new Map([...files].map(([name, f]) => [name, new Uint8Array(f.data)])));
}

// Structural fingerprint: which wpml elements appear, and how often.
export function shape(buf) {
  const files = readZip(buf);
  const out = {};
  for (const name of ['wpmz/template.kml', 'wpmz/waylines.wpml']) {
    if (!files.has(name)) continue;
    const counts = new Map();
    for (const n of walk(parseXml(files.get(name).data.toString('utf8')))) {
      const t = tagOf(n.tag);
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    out[name] = counts;
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log('usage: node tools/check.mjs <mission.kmz> [reference-from-dji.kmz]');
    process.exit(2);
  }
  const [target, reference] = args;
  const { errors, warnings, info } = checkKmz(readFileSync(target), target);

  console.log(`\n${target}`);
  console.log(`  flavour     ${info.flavour ?? '?'}  (${info.namespace ?? '?'})`);
  console.log(`  author      ${info.author ?? '?'}`);
  console.log(`  drone       ${info.drone ?? '?'}   payload ${info.payload ?? '?'}`);
  console.log(`  waypoints   ${info.waypoints ?? '?'} in ${info.folders ?? '?'} folder(s)`);
  console.log(`  photos      ${info.photos ?? '?'}   triggers: ${(info.triggers ?? []).join(', ')}`);
  console.log(`  heights     ${(info.heights ?? []).join(', ')}`);
  console.log(`  gimbal      ${(info.pitches ?? []).join(', ')}`);
  console.log(`  entries     ${(info.entries ?? []).join(', ')}`);

  for (const w of warnings) console.log(`  WARN  ${w}`);
  for (const e of errors) console.log(`  ERROR ${e}`);

  if (reference) {
    console.log(`\ndiff against ${reference}`);
    const a = shape(readFileSync(target));
    const b = shape(readFileSync(reference));
    for (const file of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const ca = a[file] ?? new Map();
      const cb = b[file] ?? new Map();
      const onlyRef = [...cb.keys()].filter((k) => !ca.has(k));
      const onlyOurs = [...ca.keys()].filter((k) => !cb.has(k));
      console.log(`  ${file}`);
      if (onlyRef.length) console.log(`    only in reference (consider adding): ${onlyRef.join(', ')}`);
      if (onlyOurs.length) console.log(`    only in ours (consider removing):   ${onlyOurs.join(', ')}`);
      if (!onlyRef.length && !onlyOurs.length) console.log('    same element vocabulary');
    }
  }

  const ok = errors.length === 0;
  console.log(`\n${ok ? 'PASS' : `FAIL — ${errors.length} error(s)`}${warnings.length ? ` (${warnings.length} warning(s))` : ''}\n`);
  process.exit(ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
