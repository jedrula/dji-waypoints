// The place search on the map: Photon, with a pasted lat, lon answered
// offline first. Leaflet and leaflet-control-geocoder are page globals (CDN).
//
// A mission usually starts from an address, so the search box is always on the
// map rather than behind an icon -- behind an icon, it was not found.
//
// The ranking is someone else's, on purpose. This was a hand-rolled Nominatim
// call taking the top hit, and "Kadzielnia, Kielce" landed on Kielce Główne
// station, 1.4 km off: Nominatim ranks by importance, and the station's
// ADDRESS matches. Patching that with our own name-matching rule is how a
// geocoder gets reinvented badly. Photon (komoot, OSM data) is built for
// search-as-you-type and biases results to the map's centre and zoom -- it
// put the Kadzielnia peak first, and over Kielce, Kielce's Kadzielnia before
// Pabianice's -- and leaflet-control-geocoder shows the list, so a wrong first
// guess is one click from the right one instead of a wrong place.
//
// A pasted pair is still answered offline, before anything goes to Photon:
// "50.8612, 20.6167" is not a question for a geocoder.
//
// `onFound(name)` when a place is picked; `onPaste(text)` for anything pasted
// into the box, returning true when it was something else's to handle (a plan
// link) so the box stays empty.
export function addSearch(map, { onFound, onPaste }) {
  const coords = L.Control.Geocoder.latLng();
  // Native names ("Świętokrzyskie", not "Holy Cross Voivodeship") and a list
  // short enough to read: it was fifteen long.
  const photon = L.Control.Geocoder.photon({ geocodingQueryParams: { lang: 'default', limit: 6 } });
  // Both paths go through geocode(), because the plugin's Photon suggest() drops
  // the map context -- so the list shown while typing had no location bias, and
  // "Kadzielnia" typed over Kielce opened with a village in Mazovia.
  //
  // Each row also says WHAT it is: "Kadzielnia, Kielce" came back three times --
  // the peak, the district and a street -- and three identical rows is a guess.
  //
  // And the label is ours, because the plugin's leaves out the house number:
  // "Emilii Plater 17, Kielce" was found exactly -- the building, to the metre --
  // and listed as "Emilii Plater, Kielce, ..." tagged "yes", which read as not
  // found. "yes" is OpenStreetMap for building=yes; the key says what it is.
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const kindOf = (r) => {
    const p = r.properties ?? {};
    const v = p.osm_value === 'yes' ? p.osm_key : p.osm_value;
    return (v ?? '').replace(/_/g, ' ');
  };
  const nameOf = (r) => {
    const p = r.properties;
    if (!p) return r.name;
    const street = [p.street, p.housenumber].filter(Boolean).join(' ');
    const head = p.name ?? street;
    const rest = [p.name && street, p.city ?? p.town ?? p.village, p.state]
      .filter((x) => x && x !== head);
    return [head, ...rest].filter(Boolean).join(', ') || r.name;
  };
  const labelled = (rs) => rs.map((r) => {
    const name = nameOf(r);
    return {
      ...r,
      name,
      html: kindOf(r)
        ? `${esc(name)} <span class="leaflet-control-geocoder-address-detail">${esc(kindOf(r))}</span>`
        : esc(name),
    };
  });
  // The zoom handed to Photon is rounded: the plugin passes map.getZoom() as is,
  // Photon answers a fractional one ("zoom=19.3") with 400 TYPE_CONVERSION_FAILED,
  // and since the map zooms in fractional steps every search read "Nothing found."
  const lookup = async (q, ctx) => {
    const here = await coords.geocode(q, ctx);
    if (here.length) return here;
    const m = ctx?.map;
    const at = m && { getCenter: () => m.getCenter(), getZoom: () => Math.round(m.getZoom()) };
    return labelled(await photon.geocode(q, { ...ctx, map: at }));
  };
  const either = { geocode: lookup, suggest: lookup };
  const search = L.Control.geocoder({
    geocoder: either,
    position: 'topleft',
    collapsed: false,
    defaultMarkGeocode: false,
    placeholder: 'Search a place, or paste lat, lon',
    errorMessage: 'Nothing found.',
  }).on('markgeocode', ({ geocode: g }) => {
    // Zoom to the thing rather than to a fixed level: a box is a street or a
    // city depending on what was found, and 19 over a city is a rooftop
    // somewhere near the middle of it. A point (a pasted pair) gets 19.
    const b = g.bbox;
    if (b && !b.getNorthEast().equals(b.getSouthWest())) {
      map.fitBounds(b, { animate: false, maxZoom: 19 });
    } else {
      map.setView(g.center, Math.max(map.getZoom(), 19), { animate: false });
    }
    onFound(g.name.split(',').slice(0, 3).join(',').trim());
  }).addTo(map);
  // The list goes when you press anywhere else. It stayed open after a search
  // you walked away from -- over the map and the height chips, until Escape,
  // which nobody presses. Not on blur: pressing a result blurs the input
  // first, and the list would be gone before the click landed.
  const box = search.getContainer();
  document.addEventListener('pointerdown', (e) => {
    if (!box.contains(e.target)) search._clearResults?.();
  }, true);
  // A plan from somewhere else arrives here too, as its link -- see app.js.
  box.querySelector('input').addEventListener('paste', (e) => {
    if (!onPaste(e.clipboardData?.getData('text') ?? '')) return;
    e.preventDefault();
    e.target.value = '';
  });
}
