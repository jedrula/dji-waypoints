// The controller view: push the planned KMZ straight into DJI Fly's mission folder on
// a connected controller, without the copy-rename-overwrite dance in a file
// manager. Deliberately not one-click -- installing overwrites a mission that is
// already on the controller, so the panel shows what is going where, and what
// is about to be lost, before the button does anything.
//
// Two ways to reach the controller, behind one small interface (`backend`):
//
// - server: the API in tools/serve.mjs, which only exists when the page is
//   served by `npm start` (or the desktop app) -- a Mac with mtptool.
// - usb: the page itself speaking MTP over WebUSB (js/webusb.js, js/flymtp.js),
//   which is how a phone does it -- Chrome on Android with the RC on a USB-C
//   cable, no server at all, straight from GitHub Pages.
//
// With neither (Safari, Firefox, an iPhone), the automatic half of the view
// hides itself and what is left is the by-hand recipe.

import { readKmz } from './kmzread.js';
import { groupPlans, groupOf } from './plans.js';
import { DJI_FLY_MAX_WAYPOINTS } from './planner.js';
import { webUsbAvailable, knownController, pickController, connect } from './webusb.js';
import { listSlots as usbSlots, pullSlot as usbPull, installSlot as usbInstall } from './flymtp.js';

const $ = (id) => document.getElementById(id);

const state = {
  transports: [],
  transport: null,
  slots: [],
  selected: null,
  planId: null,    // the saved plan being installed
  viewing: null,   // key of the row currently drawn on the map, if any
  viewBusy: null,  // key of the row whose route is being fetched or planned
  busy: false,
  file: null,      // a KMZ picked from disk, which wins over the saved plan
};

// Where each plan was last installed, so that saving an edited plan can go
// straight back to the same mission instead of asking you to find it again.
//
// Deliberately not on the plan record, which syncs: a mission UUID is a fact
// about the controller plugged into THIS machine, and shipping it to the phone
// would only offer to overwrite a slot the phone has never seen. Local, keyed
// by plan id, and it costs nothing when it turns out to be stale -- the slot
// simply is not on the controller any more, and Save says so.
const SLOT_KEY = 'dji.planSlots';

function slotMemory() {
  try {
    const raw = JSON.parse(localStorage.getItem(SLOT_KEY) ?? '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function rememberSlot(planId, transport, slot, { name = null, waypoints = null } = {}) {
  if (!planId) return;
  const all = slotMemory();
  // The name and the moment are for the OTHER direction: a mission on the
  // controller cannot be named from here -- DJI Fly keeps its titles in its own
  // database, and a slot folder holds nothing but the KMZ and Fly's own
  // thumbnails (checked over MTP) -- so the slot list borrows the name of
  // whatever we last wrote into it. The waypoint count comes too, because it
  // is what tells a good alias from a stale one: if the slot no longer holds
  // that many, somebody has edited it in DJI Fly and the name is a guess.
  all[planId] = { transport, slot, name, waypoints, at: new Date().toISOString() };
  try { localStorage.setItem(SLOT_KEY, JSON.stringify(all)); } catch { /* full or private */ }
}

// What we last wrote into this slot, if anything: the live plan's name where
// the plan still exists, the remembered one where it has been deleted.
function slotAlias(transport, slotId) {
  const all = slotMemory();
  const planId = Object.keys(all).find((id) => all[id]?.transport === transport && all[id]?.slot === slotId);
  if (!planId) return null;
  const mem = all[planId];
  const live = savedPlans().find((p) => p.id === planId);
  return {
    planId,
    name: live?.name ?? mem.name ?? null,
    at: mem.at ?? null,
    waypoints: mem.waypoints ?? null,
    gone: !live,
  };
}

let savedPlans = () => [];
let partsForPlan = () => null;
let planRoute = () => null;
let showRoute = () => {};
let badge = () => {};
let hasApi = false;

function shortId(id) {
  return id.length > 17 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

// Round to whole seconds first, or 959.7 s renders as "15:60".
function mmss(sec) {
  const t = Math.round(sec);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

function when(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(+d)) return '—';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('json')) throw new Error(`${res.status} ${res.statusText}`);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `${res.status}`);
  return body;
}

/* ---------- backends ---------- */

const server = {
  kind: 'server',
  backupWhere: 'copied to <code>backups/</code>',
  controller: () => api('/api/controller'),
  async slots(t) { return (await api(`/api/slots?transport=${encodeURIComponent(t)}`)).slots; },
  async slot(t, id) {
    const res = await fetch(`/api/slot?transport=${encodeURIComponent(t)}&slot=${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`could not read that slot (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  },
  async install(t, items) {
    const { installed } = await api('/api/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transport: t, items: items.map((it) => ({ slot: it.slot, b64: b64(it.bytes) })) }),
    });
    return installed;
  },
};

// The replaced mission goes to the phone's Downloads before anything on the
// controller changes. To put it back: pick that file with "…or a KMZ file"
// and install it over the same mission.
function downloadBackup(id, bytes) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `dji-backup-${id}-${stamp}.kmz`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.google-earth.kmz' }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return `Downloads/${name}`;
}

let usbLink = null;     // { device, session, label, detail, close }
let usbQueue = Promise.resolve();
// One MTP transaction at a time: a View tapped while the list is loading would
// otherwise interleave two operations on the same pipes.
const serial = (fn) => {
  const run = usbQueue.then(fn, fn);
  usbQueue = run.catch(() => {});
  return run;
};

const usb = {
  kind: 'usb',
  backupWhere: 'downloaded to this phone',
  // ask: show the browser's device chooser (only allowed from a tap). Without
  // it, only a controller this browser was already allowed to use is opened.
  controller: ({ ask = false } = {}) => serial(async () => {
    if (!usbLink) {
      const dev = ask ? await pickController() : await knownController();
      if (!dev) {
        return { transports: [], notes: ['plug the controller into this phone with a USB-C data cable, then tap Connect controller'] };
      }
      usbLink = await connect(dev);
      navigator.usb.addEventListener('disconnect', (e) => {
        if (usbLink && e.device === usbLink.device) { usbLink = null; scan(); }
      });
    }
    return { transports: [{ id: 'usb:rc', kind: 'usb', label: usbLink.label, detail: usbLink.detail }], notes: [] };
  }),
  slots: () => serial(() => usbSlots(usbLink.session)),
  slot: (t, id) => serial(() => usbPull(usbLink.session, id)),
  install: (t, items) => serial(async () => {
    const out = [];
    for (const it of items) out.push(await usbInstall(usbLink.session, it.slot, it.bytes, { backup: async (id, old) => downloadBackup(id, old) }));
    return out;
  }),
};

let backend = server;

/* ---------- rendering ---------- */

function setStatus(text, kind = '') {
  const el = $('instStatus');
  el.textContent = text;
  el.className = `hint ${kind}`;
}

function renderAll() {
  renderPlans();
  renderSlots();
  renderTransfer();
}

// Putting a route on the map is the same act whether it came off the controller
// or out of a saved plan, so it is one button: View, … while it loads, Hide
// while it is up, and only ever one route at a time.
function viewButton(key, load) {
  const b = document.createElement('button');
  const showing = state.viewing === key;
  const busy = state.viewBusy === key;
  b.type = 'button';
  b.className = `slotview${showing ? ' on' : ''}`;
  b.title = 'Show this on the map and in 3D';
  b.textContent = busy ? '…' : (showing ? 'Hide' : 'View');
  b.disabled = Boolean(state.viewBusy);
  b.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (showing) {          // second click puts your own plan back
      state.viewing = null;
      showRoute(null);
      setStatus('Back to your plan.');
      renderAll();
      return;
    }
    state.viewBusy = key;
    renderAll();
    // Let the "…" paint before work that can block for a second on a big plan.
    await new Promise((r) => setTimeout(r, 0));
    try {
      setStatus(await load(), 'ok');
      state.viewing = key;
    } catch (err) {
      setStatus(err.message, 'bad');
    }
    state.viewBusy = null;
    renderAll();
  });
  return b;
}

// Both lists here are the same thing -- pick one of these, and look at it before
// you commit -- so they are built once and cannot drift apart.
function pickRow({ key, group, title, sub, meta, selected, disabled, onPick, view }) {
  const row = document.createElement('label');
  row.className = `slot${selected ? ' on' : ''}${disabled ? ' unusable' : ''}`;

  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = group;
  radio.checked = selected;
  radio.disabled = disabled;
  radio.addEventListener('change', onPick);
  row.append(radio);

  const main = document.createElement('span');
  main.className = 'slotmain';
  main.innerHTML = '<b></b><em></em>';
  main.querySelector('b').textContent = title;
  main.querySelector('em').textContent = sub;
  row.append(main);

  if (meta) {
    const el = document.createElement('span');
    el.className = `slotmeta${meta.bad ? ' bad' : ''}`;
    el.textContent = meta.text;
    row.append(el);
  }
  if (view) row.append(viewButton(key, view));
  return row;
}

// What gets installed is a saved plan, the same thing Saved plans exports as a
// file. Not "whatever is on the map": a flight worth putting on the aircraft is
// a flight worth being able to find again, and one that cannot be picked by
// accident from another view.
// What a saved plan comes to, for the list. Building the mission costs well
// under a millisecond, but the panel re-renders on every pick and every scan,
// so it is remembered against the code -- and a code IS the plan, so an edited
// plan gets a new entry rather than a stale answer.
const planMeta = new Map();

function metaFor(saved) {
  if (!planMeta.has(saved.code)) {
    const route = planRoute(saved);
    planMeta.set(saved.code, route
      ? {
        waypoints: route.stats.waypoints,
        altitude: route.params.altitude,
        minutes: route.stats.minutes,
        parts: Math.ceil(route.stats.waypoints / DJI_FLY_MAX_WAYPOINTS),
      }
      : null);
  }
  return planMeta.get(saved.code);
}

function renderPlans() {
  const box = $('instPlans');
  const plans = savedPlans();
  box.innerHTML = '';
  if (!plans.length) {
    box.innerHTML = '<p class="hint">No saved plans yet. Draw one in New plan and save it, '
      + 'or pick a KMZ file below.</p>';
    return;
  }
  if (!plans.some((p) => p.id === state.planId)) state.planId = null;
  // Grouped exactly as the library groups them, from the same function in
  // js/plans.js -- two panes listing the same plans in two different shapes is
  // how "which of these eight am I about to install" stops having an answer.
  for (const { head, members } of groupPlans(plans)) {
    if (head) box.append(captureHeader(head, members));
    for (const p of members) box.append(planRow(p, head));
  }
}

// A whole capture, installable from the row that names it. This is what
// "install all" ought to mean: not "whatever is switched on in some other
// pane", but these, the ones listed underneath.
function captureHeader(head, members) {
  const bar = document.createElement('div');
  bar.className = 'plangroup';
  const title = document.createElement('b');
  title.textContent = head;
  const meta = document.createElement('em');
  let minutes = 0;
  let missions = 0;
  for (const p of members) {
    const info = metaFor(p);
    if (info) { minutes += info.minutes; missions += info.parts; }
  }
  meta.textContent = `${missions} mission${missions === 1 ? '' : 's'} · ${mmss(minutes * 60)}`;
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'planshow';
  go.textContent = `Install all ${missions}`;
  go.title = `Write every mission in “${head}” to the controller in flight order`;
  go.disabled = state.busy || !state.transport;
  go.addEventListener('click', () => onInstallGroup(head, members));
  bar.append(title, meta, go);
  return bar;
}

function planRow(p, head) {
  {
    const info = metaFor(p);
    // The waypoint count is the number that matters in THIS panel: DJI Fly caps
    // a mission at 200, so a plan past that needs a mission folder per part and
    // you have to know before you go looking for slots.
    const meta = info
      ? {
        text: info.parts > 1 ? `${info.waypoints} wp · ${info.parts} parts` : `${info.waypoints} wp`,
        bad: info.parts > 1,
      }
      : { text: 'will not decode', bad: true };
    return pickRow({
      key: `plan:${p.id}`,
      group: 'instPlanPick',
      // Inside a capture the head is on the row above, so this wears the half
      // of the name that differs -- the same split the library makes.
      title: head ? (groupOf(p.name)?.rest ?? p.name) : p.name,
      sub: info ? `${when(p.updatedAt)} · ${info.altitude} m · ${mmss(info.minutes * 60)}` : when(p.updatedAt),
      meta,
      selected: state.planId === p.id,
      disabled: Boolean(state.file),   // a file from disk wins
      onPick: () => { state.planId = p.id; renderAll(); },
      view: () => {
        const route = planRoute(p);
        if (!route) throw new Error(`“${p.name}” will not decode — it may be from an older format.`);
        showRoute({ kind: 'plan', mission: route });
        return `${p.name}: ${route.stats.waypoints} waypoints, ${route.params.altitude} m, `
          + `${route.passes.length} passes — on the map, and in the 3D view`;
      },
    });
  }
}

function renderSlots() {
  const box = $('instSlots');
  box.innerHTML = '';
  if (!state.transport) {
    box.innerHTML = '<p class="hint">Nothing connected yet.</p>';
    return;
  }
  if (!state.slots.length) {
    box.innerHTML = '<p class="hint">No mission folders on this controller. Create a throwaway '
      + 'waypoint mission in DJI Fly — that is what makes a folder we can write into.</p>';
    return;
  }
  const usable = state.slots.filter((s) => s.exists);
  for (const s of state.slots) {
    const meta = { text: s.exists ? `${s.waypoints ?? '?'} wp` : 'empty', bad: !s.exists };
    if (s.exists && s.valid === false) { meta.text += ' · invalid'; meta.bad = true; }
    // A UUID is not a name. This is the closest thing to one that exists on
    // this side of the cable: what we put in that slot last time.
    const mine = s.exists ? slotAlias(state.transport, s.id) : null;
    const stale = mine && s.exists && mine.waypoints !== null && s.waypoints !== mine.waypoints;
    box.append(pickRow({
      key: `slot:${s.id}`,
      group: 'instSlotPick',
      title: mine?.name ? `${mine.name}${mine.gone ? ' (plan deleted)' : ''}` : shortId(s.id),
      sub: mine
        ? `${shortId(s.id)} · installed ${when(mine.at)}${stale ? ' · changed since' : ''}`
        : when(s.mtime),
      meta,
      selected: state.selected === s.id,
      disabled: !s.exists,
      onPick: () => { state.selected = s.id; renderAll(); },
      // Looking before overwriting: draw what is in this slot on the map, so
      // "replaces 134 wp" is a route you can see rather than a number.
      view: s.exists ? async () => {
        const read = await readKmz(await backend.slot(state.transport, s.id));
        showRoute({ kind: 'device', read });
        // A distance-interval mission has one takePhoto for the whole route,
        // so "1 photo" there means a trigger, not a single frame.
        const shots = read.meta.photos === 1 && read.meta.waypoints > 2
          ? '1 photo action (interval trigger)'
          : `${read.meta.photos} photo${read.meta.photos === 1 ? '' : 's'}`;
        return `${shortId(s.id)}: ${read.meta.waypoints} waypoints, `
          + `${read.meta.heights.join('/')} m, ${shots}, drone ${read.meta.drone}`
          + ' — dashed on the map, and in the 3D view';
      } : null,
    }));
  }
  if (!usable.length) {
    box.insertAdjacentHTML('beforeend',
      '<p class="hint">A folder with no KMZ inside is not something DJI Fly lists, so it cannot be used as a slot.</p>');
  }
}

// A KMZ that arrived some other way -- AirDropped from the phone, exported
// earlier, handed over by someone else -- installs through the same review.
function sourceParts() {
  if (state.file) {
    return [{
      name: state.file.name,
      waypoints: '?',
      detail: `${(state.file.bytes.length / 1024).toFixed(0)} kB from disk`,
      bytes: state.file.bytes,
    }];
  }
  const plan = savedPlans().find((p) => p.id === state.planId);
  return plan ? partsForPlan(plan) : null;
}

// The heart of the panel: exactly what is about to be written, and over what.
function renderTransfer() {
  const box = $('instXfer');
  const btn = $('instGo');
  const parts = sourceParts();
  box.innerHTML = '';

  if (!state.transport) {
    box.innerHTML = '<p class="hint">Connect a controller first.</p>';
    btn.disabled = true;
    return;
  }
  if (!parts) {
    box.innerHTML = '<p class="hint">Pick a plan to install, or a KMZ file.</p>';
    btn.disabled = true;
    return;
  }
  const usable = state.slots.filter((s) => s.exists);
  const start = usable.findIndex((s) => s.id === state.selected);
  if (start < 0) {
    box.innerHTML = '<p class="hint">Pick the mission to overwrite.</p>';
    btn.disabled = true;
    return;
  }
  const targets = usable.slice(start, start + parts.length);
  if (targets.length < parts.length) {
    box.innerHTML = `<p class="hint bad">${parts.length} parts but only ${targets.length} slot(s) from there. `
      + 'Make more throwaway missions in DJI Fly, or start higher up the list.</p>';
    btn.disabled = true;
    return;
  }

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const t = targets[i];
    const row = document.createElement('div');
    row.className = 'xfer';
    row.innerHTML = `
      <div class="xsrc"><b>${p.name}</b><em>${p.waypoints} wp · ${p.detail}</em></div>
      <div class="xarrow">→</div>
      <div class="xdst"><b>${shortId(t.id)}</b><em>replaces ${t.waypoints ?? '?'} wp from ${when(t.mtime)}</em></div>`;
    box.append(row);
  }
  box.insertAdjacentHTML('beforeend',
    `<p class="hint">The ${targets.length === 1 ? 'mission' : 'missions'} being replaced ${targets.length === 1 ? 'is' : 'are'} ${backend.backupWhere} first.</p>`);
  btn.disabled = state.busy;
  btn.textContent = parts.length > 1 ? `Overwrite ${parts.length} missions` : 'Overwrite this mission';
}

/* ---------- actions ---------- */

// quiet: keep whatever the caller just put in the status line -- after an
// install the result is the thing worth reading, not the slot count.
async function loadSlots({ quiet = false } = {}) {
  if (!state.transport) return;
  if (!quiet) setStatus('reading missions off the controller…');
  try {
    const slots = await backend.slots(state.transport);
    state.slots = slots;
    if (!slots.some((s) => s.id === state.selected)) {
      state.selected = slots.find((s) => s.exists)?.id ?? null;
    }
    const t = state.transports.find((x) => x.id === state.transport);
    if (!quiet) setStatus(`${t?.label ?? 'device'} · ${slots.length} mission folder${slots.length === 1 ? '' : 's'}`, 'ok');
  } catch (e) {
    state.slots = [];
    setStatus(e.message, 'bad');
  }
  // The plan list too, not just the slots: a capture's Install button is only
  // live once there is a controller to install onto, and this is the moment
  // that becomes true. Without it the button rendered before the cable was
  // found stayed disabled for ever, which reads exactly like a broken button.
  renderAll();
}

async function scan({ ask = false } = {}) {
  setStatus('looking for a controller…');
  let info;
  try {
    info = await backend.controller({ ask });
  } catch (e) {
    setStatus(e.message, 'bad');
    return;
  }
  state.transports = info.transports;
  const sel = $('instDevice');
  sel.innerHTML = '';
  for (const t of info.transports) {
    const o = document.createElement('option');
    o.value = t.id;
    o.textContent = `${t.label} (${t.detail})`;
    sel.append(o);
  }
  sel.hidden = info.transports.length < 2;

  if (!info.transports.length) {
    state.transport = null;
    state.slots = [];
    badge('', '');
    setStatus(info.notes[0] ?? 'no controller found', 'bad');
    renderSlots();
    renderTransfer();
    return;
  }
  state.transport = info.transports.some((t) => t.id === state.transport) ? state.transport : info.transports[0].id;
  sel.value = state.transport;
  badge('●', 'ok');
  await loadSlots();
}

async function go() {
  const parts = sourceParts();
  if (!parts || !state.selected) return;

  state.busy = true;
  $('instGo').disabled = true;
  setStatus('writing…');
  try {
    const { installed, targets } = await writeParts(parts, state.selected);
    const backups = installed.map((r) => r.backup).filter(Boolean);
    // A plan now has a home on this controller, which is what lets Save
    // overwrite it later. A KMZ from disk does not -- there is no plan behind it.
    if (state.planId && !state.file) {
      const plan = savedPlans().find((p) => p.id === state.planId);
      rememberSlot(state.planId, state.transport, targets[0].id,
        { name: plan?.name ?? null, waypoints: installed[0]?.waypoints ?? null });
    }
    state.busy = false;
    await loadSlots({ quiet: true });
    setStatus(`Installed ${installed.length} mission${installed.length === 1 ? '' : 's'}. `
      + 'Reopen DJI Fly on the controller to see it'
      + (backups.length ? ` — replaced copy saved to ${backups[backups.length - 1]}` : ''), 'ok');
    return;
  } catch (e) {
    setStatus(e.message, 'bad');
  }
  state.busy = false;
  await loadSlots({ quiet: true });
}

async function onInstallGroup(head, members) {
  if (state.busy) return;
  if (!state.transport) { setStatus('no controller connected — plug the RC in and press Find controller', 'bad'); return; }
  setStatus(`Installing “${head}” — ${members.length} missions…`);
  try {
    const { installed, targets, left } = await installCapture(members, ({ done, total, name }) => {
      setStatus(name
        ? `Installing “${head}” — ${done + 1} of ${total}: ${name}…`
        : `Installing “${head}” — ${total} of ${total}, reading the controller back…`);
    });
    // The two things worth knowing afterwards: how many of yours went on, and
    // what else is still up there. A folder this did not touch is a flight
    // somebody could still pick by mistake in the field.
    setStatus(`${installed} mission${installed === 1 ? '' : 's'} of “${head}” installed into `
      + `${targets.length} slot${targets.length === 1 ? '' : 's'}. `
      + (left.length
        ? `${left.length} other mission${left.length === 1 ? '' : 's'} left alone: `
          + `${left.map((s2) => s2.name ?? shortId(s2.id)).join(', ')}. `
        : 'Nothing else is on the controller. ')
      + 'Reopen DJI Fly to see them.', 'ok');
  } catch (e) {
    setStatus(e.message, 'bad');
  }
  renderAll();
}

// A whole capture in one go. Park Staszica is eight missions and installing it
// a plan at a time is eight rounds of pick-plan, pick-slot, press, wait -- with
// nothing at the end saying whether the eight that matter are all on there.
//
// The endpoint has always taken a list (`items`), because a plan over 200
// waypoints already installs as several parts into consecutive folders. This
// is the same call with several plans in it.
//
// What it will not do is guess. If the controller has fewer mission folders
// than the capture has missions, it says so and writes nothing: a partial
// install is the failure that looks like a success until you are standing in
// the park.
export async function installCapture(list, onProgress = null) {
  if (state.busy) throw new Error('already installing');
  if (!state.transport) throw new Error('no controller connected');
  if (!list?.length) throw new Error('nothing to install — switch a capture on in Plans first');

  const jobs = [];
  for (const saved of list) {
    const parts = partsForPlan(saved);
    if (!parts?.length) throw new Error(`“${saved.name}” will not build — it may be from an older format`);
    const blocked = parts.find((p) => p.blocked);
    if (blocked) throw new Error(`“${saved.name}” not installed: ${blocked.detail}`);
    for (const part of parts) jobs.push({ saved, part });
  }
  const usable = state.slots.filter((s) => s.exists);
  if (usable.length < jobs.length) {
    throw new Error(`${jobs.length} mission${jobs.length === 1 ? '' : 's'} to install but only `
      + `${usable.length} folder${usable.length === 1 ? '' : 's'} on the controller — `
      + `make ${jobs.length - usable.length} more in DJI Fly first`);
  }
  const targets = usable.slice(0, jobs.length);

  state.busy = true;
  renderAll();
  try {
    // One request per mission, not one for the lot.
    //
    // The endpoint takes a list and will happily write eight in a single call,
    // and that is what this did first -- but `mtp()` shells out with
    // execFileSync, so the whole server blocks for the duration and nothing can
    // say how far it has got. Eight of these takes the better part of a minute
    // (each one pulls the old mission out for the backup before pushing the new
    // one, and libusb re-initialises per call), which is long enough that a
    // silent panel is indistinguishable from a hung one.
    //
    // Same total work, and now a mission that fails says which one and how many
    // were already on the controller -- a half-installed capture you know about
    // is a different thing from one you discover in the park.
    const installed = [];
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      onProgress?.({ done: i, total: jobs.length, name: j.saved.name });
      const res = await backend.install(state.transport, [{ slot: targets[i].id, bytes: j.part.bytes }]).catch((e) => {
        throw new Error(`${installed.length} of ${jobs.length} installed, then `
          + `“${j.saved.name}” failed: ${e.message}`);
      });
      installed.push(res[0]);
      // Each plan remembers where it landed, the same as a single install does,
      // so the slot list shows its name next time instead of a bare UUID.
      rememberSlot(j.saved.id, state.transport, targets[i].id,
        { name: j.saved.name, waypoints: res[0]?.waypoints ?? null });
    }
    onProgress?.({ done: jobs.length, total: jobs.length, name: null });
    state.busy = false;
    await loadSlots({ quiet: true });
    // What else is up there matters: the folders this did not touch still show
    // in DJI Fly's list, and picking one of those in the field is a flight of
    // somebody else's plan.
    const left = state.slots.filter((s) => s.exists && !targets.some((t) => t.id === s.id));
    return { installed: installed.length, targets, left };
  } catch (e) {
    state.busy = false;
    await loadSlots({ quiet: true });
    throw e;
  }
}

// Writing a set of parts into consecutive slots from `first`. The one rule the
// panel above enforces is enforced here too: a plan in three parts needs three
// mission folders from that point on, or it is not installable at all.
async function writeParts(parts, first) {
  const blocked = parts.find((p) => p.blocked);
  if (blocked) throw new Error(`Not installed: ${blocked.detail}`);
  const usable = state.slots.filter((s) => s.exists);
  const start = usable.findIndex((s) => s.id === first);
  if (start < 0) throw new Error('that mission is no longer on the controller');
  const targets = usable.slice(start, start + parts.length);
  if (targets.length < parts.length) {
    throw new Error(`${parts.length} parts but only ${targets.length} mission folder(s) from there`);
  }
  const installed = await backend.install(state.transport, parts.map((p, i) => ({ slot: targets[i].id, bytes: p.bytes })));
  return { installed, targets };
}

/* ---------- wiring ---------- */

export function initInstall(opts) {
  savedPlans = opts.savedPlans ?? (() => []);
  partsForPlan = opts.partsForPlan ?? (() => null);
  planRoute = opts.planRoute ?? (() => null);
  showRoute = opts.showRoute ?? (() => {});
  badge = opts.badge ?? (() => {});

  // Probe once. No API means this is the static build: there, a browser with
  // WebUSB (Chrome on Android) still installs, by itself; any other browser
  // gets the by-hand recipe, which is exactly what is needed.
  const useUsb = () => {
    backend = usb;
    hasApi = true;
    $('instAuto').hidden = false;
    $('instNoApi').hidden = true;
    $('instScan').textContent = 'Connect controller (USB)';
    setStatus('Plug the controller into this phone with a USB-C data cable, then tap Connect controller.');
    renderPlans();
    scan();   // a controller this browser already knows opens without the chooser
  };
  fetch('/api/controller').then((res) => {
    if (!res.ok && res.status === 404) throw new Error('no api');
    if (!(res.headers.get('content-type') ?? '').includes('json')) throw new Error('no api');
    backend = server;
    hasApi = true;
    $('instAuto').hidden = false;
    $('instNoApi').hidden = true;
    renderPlans();
    return res.json();
  }).then(() => scan()).catch(() => {
    if (webUsbAvailable()) { useUsb(); return; }
    hasApi = false;
    $('instAuto').hidden = true;
    $('instNoApi').hidden = false;
    badge('', '');
  });

  $('instScan').addEventListener('click', () => scan({ ask: true }));
  $('instFile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    const label = $('instFileName');
    if (!f) { state.file = null; label.textContent = '…or install a KMZ file instead of the current plan'; }
    else {
      state.file = { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) };
      label.textContent = `${f.name} — click to choose another, or clear the field to go back to the plan`;
    }
    label.parentElement.classList.toggle('loaded', Boolean(state.file));
    renderPlans();
    renderTransfer();
  });
  $('instDevice').addEventListener('change', (e) => { state.transport = e.target.value; loadSlots(); });
  $('instGo').addEventListener('click', go);

  // The cable is usually plugged in after the page is open, so opening the view
  // is as good a moment as any to look again.
  return {
    // Saving, deleting or syncing a plan changes what step 2 can offer.
    plansChanged: () => { planMeta.clear(); if (hasApi) renderAll(); },
    refresh: () => { if (hasApi) scan(); },
    installCapture,
    ready: () => hasApi && Boolean(state.transport),

    // Has this plan been installed somewhere, and is that somewhere on the
    // cable right now? `connected` is what turns Save into an overwrite.
    slotFor(planId) {
      const known = slotMemory()[planId];
      if (!known) return null;
      const here = state.transport === known.transport
        && state.slots.find((s) => s.id === known.slot && s.exists);
      return {
        ...known,
        short: shortId(known.slot),
        connected: Boolean(hasApi && here),
        waypoints: here ? here.waypoints : null,
      };
    },

    // Save's controller half: the same bytes the panel would write, into the
    // mission this plan already lives in.
    async installPlan(planId) {
      const known = slotMemory()[planId];
      const plan = savedPlans().find((p) => p.id === planId);
      if (!known || !plan) throw new Error('this plan has no mission on the controller yet');
      const parts = partsForPlan(plan);
      if (!parts) throw new Error('this plan will not build — it may be from an older format');
      const { installed, targets } = await writeParts(parts, known.slot);
      // Same slot, but the name may have changed since -- and the waypoint
      // count almost certainly has, which is the whole point of overwriting.
      rememberSlot(planId, state.transport, targets[0]?.id ?? known.slot,
        { name: plan.name ?? null, waypoints: installed[0]?.waypoints ?? null });
      await loadSlots({ quiet: true });
      const backup = installed.map((r) => r.backup).filter(Boolean).pop();
      return `Saved, and written to ${targets.map((t) => shortId(t.id)).join(', ')}. `
        + 'Reopen DJI Fly on the controller to see it'
        + (backup ? ` — replaced copy saved to ${backup}` : '');
    },
  };
}
