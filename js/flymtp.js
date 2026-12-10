// DJI Fly's mission folder, over an MTP session (js/mtp.js). The browser twin
// of what tools/bridge.mjs does through mtptool on a Mac, with the same rules:
//
//   waypoint/<UUID>/<UUID>.kmz      a slot: a folder DJI Fly made, one KMZ in it
//
// - Fly lists only folders it created, so there is no "add": installing is
//   overwriting the KMZ inside a folder that is already there.
// - A file the validator refuses is never written (js/check.js, the same rules
//   the Mac path uses): DJI Fly does not complain about a bad mission, it just
//   will not open it, and you find out in the field.
// - What was in the slot is handed to `backup` BEFORE anything is deleted, and
//   nothing is deleted if that fails.
// - MTP has no overwrite, so it is delete, then send -- and then the file is
//   read back and compared byte for byte. If the send or the comparison fails,
//   the old mission is put back.

import { checkKmzBytes } from './check.js';

export const FLY_DIR = 'Android/data/dji.go.v5/files/waypoint';
const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

async function flyFolder(session) {
  const dir = await session.resolve(FLY_DIR);
  if (!dir) {
    throw new Error('no DJI Fly mission folder on this device — is it a DJI RC with DJI Fly, '
      + 'and has DJI Fly ever saved a waypoint mission on it?');
  }
  return dir;
}

async function slotFile(session, dir, id) {
  const folder = (await session.list(dir.storage, dir.handle)).find((o) => o.dir && o.name === id);
  if (!folder) return { folder: null, file: null };
  const file = (await session.list(dir.storage, folder.handle)).find((o) => !o.dir && o.name === `${id}.kmz`) ?? null;
  return { folder, file };
}

export async function describeKmz(bytes) {
  const { errors, info } = await checkKmzBytes(bytes);
  return { size: bytes.length, waypoints: info.waypoints ?? null, flavour: info.flavour, drone: info.drone, valid: errors.length === 0 };
}

// Every mission folder, newest first -- the throwaway you just made in DJI Fly
// to have something to overwrite is almost always the one you want.
export async function listSlots(session) {
  const dir = await flyFolder(session);
  const slots = [];
  for (const o of await session.list(dir.storage, dir.handle)) {
    // DJI keeps its own map_preview and capability folders in here.
    if (!o.dir || !UUID.test(o.name)) continue;
    const kids = await session.list(dir.storage, o.handle);
    const file = kids.find((k) => !k.dir && k.name === `${o.name}.kmz`);
    if (!file) { slots.push({ id: o.name, exists: false, mtime: o.modified }); continue; }
    slots.push({ id: o.name, exists: true, mtime: file.modified, ...await describeKmz(await session.read(file.handle)) });
  }
  return slots.sort((a, b) => String(b.mtime ?? '').localeCompare(String(a.mtime ?? '')));
}

export async function pullSlot(session, id) {
  const dir = await flyFolder(session);
  const { file } = await slotFile(session, dir, id);
  if (!file) throw new Error(`no mission ${id} on the controller`);
  return session.read(file.handle);
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// backup(id, bytes) -> a name for where the old mission went; must resolve
// before anything on the controller changes.
export async function installSlot(session, id, bytes, { backup }) {
  const { errors, warnings, info } = await checkKmzBytes(bytes);
  if (errors.length) throw new Error(`refusing to install: ${errors[0]}`);

  const dir = await flyFolder(session);
  const { folder, file } = await slotFile(session, dir, id);
  if (!folder) throw new Error(`mission folder ${id} is not on the controller any more — scan again`);

  let old = null;
  let saved = null;
  if (file) {
    old = await session.read(file.handle);
    saved = await backup(id, old);   // throws -> nothing has been touched
    await session.remove(file.handle);
  }

  const name = `${id}.kmz`;
  try {
    await session.write(dir.storage, folder.handle, name, bytes);
    const back = (await slotFile(session, dir, id)).file;
    if (!back) throw new Error('the file is not there after sending it');
    if (!same(await session.read(back.handle), bytes)) throw new Error('what came back is not what was sent');
  } catch (e) {
    // Put the old mission back, so a failed install leaves the slot as it was
    // rather than empty -- an empty folder is a mission DJI Fly no longer shows.
    let restored = !old;
    if (old) {
      try {
        const partial = (await slotFile(session, dir, id)).file;
        if (partial) await session.remove(partial.handle);
        await session.write(dir.storage, folder.handle, name, old);
        restored = true;
      } catch { /* reported below */ }
    }
    throw new Error(`install failed (${e.message}); `
      + (restored ? 'the slot holds what it held before'
        : `the slot may be empty — the old mission is in ${saved}`));
  }
  return { slot: id, backup: saved, waypoints: info.waypoints, warnings };
}

// Putting a backup back is an install of bytes DJI Fly itself wrote, so it
// skips the validator (which accepts Fly's files anyway) but keeps the
// delete-send-read-back and the comparison.
export async function restoreSlot(session, id, bytes) {
  const dir = await flyFolder(session);
  const { folder, file } = await slotFile(session, dir, id);
  if (!folder) throw new Error(`mission folder ${id} is not on the controller`);
  if (file) await session.remove(file.handle);
  await session.write(dir.storage, folder.handle, `${id}.kmz`, bytes);
  const back = (await slotFile(session, dir, id)).file;
  if (!back || !same(await session.read(back.handle), bytes)) throw new Error('restore did not read back the same');
  return { slot: id };
}
