// What colour a thing is, in every view.
//
// One table, because three renderers draw the same flight: the map, the flat
// 3D and the survey. It was copied into two of them with identical values and
// the third had invented its own single blue, which is how a pass ends up
// green on the left and blue on the right while both files look correct on
// their own.
//
// The colours themselves are per PASS, not per view: what tells you which pass
// a line belongs to is its colour, so the same pass has to look the same
// wherever it is drawn or the two pictures are of different flights.
export const PASS_COLOR = {
  nadir: '#4da3ff',
  oblique: '#ffb84d',
  orbit: '#5ad19a',
  transect: '#c98bff',
  surround: '#ff6fb5',
  context: '#ff9f5a',
  establish: '#7ee0a0',
  tight: '#e6ef6a',
  // A painted wall's pass had no colour and fell to the grey below: over
  // Lagos on 2026-11-14 the whole flight was a faint grey zigzag and the
  // painted outline's blue dots read as the waypoints.
  facade: '#3fd6e6',
  slope: '#a3e05a',
};

// Anything the palette has no name for. Grey, so an unnamed pass reads as
// unnamed rather than borrowing a meaning.
export const PASS_FALLBACK = '#8b98a5';

// A leg the collision check flagged, by how bad it is. A strike and a near
// miss are not the same news, so they are not the same colour.
export const LEG_COLOR = { clear: '#ffb84d', near: '#ff9f4d', strike: '#ff5d5d' };

// A point you tapped. The map draws it as a circle, the flat 3D as a disc on a
// stem and the survey as a ball on one -- one colour, because they are the same
// thing seen three ways, and the whole point of the ball is that you recognise
// it from the map.
//
// White, the colour of "what is photographed", where everything flown has a
// pass colour. It was the nadir grid's blue, and over Lagos on 2026-11-14 the
// painted outline's blue dots were the loudest thing on screen and read as the
// waypoints, which are small and the colour of their pass.
export const TAP_COLOR = '#f4f6f8';

// Collision mode: the flight painted by whether it can be flown at all, which
// replaces the pass colours while it is on. Here rather than in either
// renderer because both the flat view and the survey draw it, and a green that
// differs between them would read as two different verdicts.
//
// VERDICT_COLOR.none is the one worth explaining: it means nothing judged this
// leg -- no mesh under it, or nothing mapped to check it against -- and it is
// deliberately not green. Grey says "unknown"; green would claim a clearance
// nobody measured.
export const VERDICT_COLOR = { clear: '#2fd07a', hit: '#ff3b3b', none: '#6b7480' };

// A waypoint carries its own `pass` key, so most callers can index the table
// directly. This is for the places that only have the pass's NAME -- the list
// of passes in the readout -- where "Oblique grid -45°" has to become
// `oblique`.
export function passColour(name) {
  const lower = String(name ?? '').toLowerCase();
  const first = lower.split(/[\s-]/)[0];
  if (PASS_COLOR[first]) return PASS_COLOR[first];
  const starts = Object.keys(PASS_COLOR).find((k) => lower.startsWith(k));
  return starts ? PASS_COLOR[starts] : PASS_FALLBACK;
}

// The three-digit hex a WebGL renderer wants, from the same string the other
// two use. One table, two notations.
export const asHex = (css) => Number.parseInt(String(css).replace('#', ''), 16);
