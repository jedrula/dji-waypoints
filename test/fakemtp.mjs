// A pretend DJI RC on the other end of an MTP session: the transport js/mtp.js
// talks to ({ packetSize, out, in }), answering like a device with a file tree.
// It is deliberately awkward where real devices are -- the options make it hand
// over containers in small pieces, skip the zero-length packet after an aligned
// container, renumber every handle when a session opens, refuse a send, or
// store a corrupted copy -- so the session code is tested against those, not
// just against the happy path.

import { TYPE, OP, RC, ROOT, FORMAT, decodeHeader, decodeParams, decodeObjectInfo, encodeContainer, encodeString, encodeU32Array } from '../js/mtp.js';

export function createFakeController({
  packetSize = 512,
  chunk = Infinity,          // most bytes one in() hands back
  skipZlp = false,           // never send the zero-length packet
  sessionOpen = false,       // a session left open by an earlier page
  failSend = 0,              // the next N SendObjects answer StoreFull (Infinity: all)
  corrupt = 0,               // the next N SendObjects store the bytes with one flipped
  failRead = null,           // a name whose GetObject fails
} = {}) {
  const STORAGE = 0x00010001;
  let nextId = 1;
  let epoch = 0;
  const objs = new Map();    // internal id -> { id, parent, name, dir, data, modified }
  const add = (parent, name, dir, data = null, modified = '20260911T130000') => {
    const id = nextId++;
    objs.set(id, { id, parent, name, dir, data, modified });
    return id;
  };
  // Handles change with every session, the way object ids did across mtptool runs.
  const handleOf = (id) => id + epoch * 1000;
  const idOf = (h) => (h >= epoch * 1000 && objs.has(h - epoch * 1000) ? h - epoch * 1000 : null);

  const outQ = [];           // containers waiting to be read: { bytes, at }
  let pending = null;        // a command waiting for its data phase
  let open = sessionOpen;
  const log = [];

  const respond = (code, txid, params = []) => outQ.push({ bytes: encodeContainer(TYPE.Response, code, txid, params), at: 0 });
  const data = (code, txid, payload) => outQ.push({ bytes: encodeContainer(TYPE.Data, code, txid, [], payload), at: 0 });

  function objectInfo(o) {
    const fixed = new Uint8Array(52);
    const v = new DataView(fixed.buffer);
    v.setUint32(0, STORAGE, true);
    v.setUint16(4, o.dir ? FORMAT.Association : FORMAT.Undefined, true);
    v.setUint32(8, o.data?.length ?? 0, true);
    v.setUint32(38, o.parent === 0 ? 0 : handleOf(o.parent), true);
    const parts = [fixed, encodeString(o.name), encodeString(o.modified), encodeString(o.modified), encodeString('')];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  function command(code, txid, params) {
    log.push(Object.keys(OP).find((k) => OP[k] === code) ?? code);
    if (code === OP.OpenSession) {
      if (open) return respond(RC.SessionAlreadyOpen, txid);
      open = true; epoch++; return respond(RC.OK, txid);
    }
    if (code === OP.CloseSession) { open = false; return respond(RC.OK, txid); }
    if (!open) return respond(0x2003, txid);                       // SessionNotOpen
    if (code === OP.GetStorageIDs) { data(code, txid, encodeU32Array([STORAGE])); return respond(RC.OK, txid); }
    if (code === OP.GetObjectHandles) {
      const parent = params[2] === ROOT ? 0 : idOf(params[2]);
      if (parent === null) return respond(RC.InvalidObjectHandle, txid);
      data(code, txid, encodeU32Array([...objs.values()].filter((o) => o.parent === parent).map((o) => handleOf(o.id))));
      return respond(RC.OK, txid);
    }
    if (code === OP.GetObjectInfo) {
      const o = objs.get(idOf(params[0]));
      if (!o) return respond(RC.InvalidObjectHandle, txid);
      data(code, txid, objectInfo(o));
      return respond(RC.OK, txid);
    }
    if (code === OP.GetObject) {
      const o = objs.get(idOf(params[0]));
      if (!o || o.dir) return respond(RC.InvalidObjectHandle, txid);
      if (failRead && o.name === failRead) return respond(RC.AccessDenied, txid);
      data(code, txid, o.data);
      return respond(RC.OK, txid);
    }
    if (code === OP.DeleteObject) {
      const id = idOf(params[0]);
      if (!objs.has(id)) return respond(RC.InvalidObjectHandle, txid);
      objs.delete(id);
      return respond(RC.OK, txid);
    }
    if (code === OP.SendObjectInfo || code === OP.SendObject) { pending = { code, txid, params }; return null; }
    return respond(0x2005, txid);                                  // OperationNotSupported
  }

  let lastInfo = null;
  function dataIn(payload) {
    const { code, txid, params } = pending;
    pending = null;
    if (code === OP.SendObjectInfo) {
      const parent = params[1] === ROOT ? 0 : idOf(params[1]);
      if (parent === null) return respond(RC.InvalidObjectHandle, txid);
      const info = decodeObjectInfo(payload);
      lastInfo = { parent, name: info.name, size: info.size, dir: info.dir };
      const id = add(parent, info.name, info.dir, info.dir ? null : new Uint8Array(0));
      lastInfo.id = id;
      return respond(RC.OK, txid, [STORAGE, params[1], handleOf(id)]);
    }
    if (!lastInfo) return respond(0x2005, txid);
    if (failSend > 0) { failSend--; objs.delete(lastInfo.id); lastInfo = null; return respond(RC.StoreFull, txid); }
    const stored = payload.slice();
    if (corrupt > 0 && stored.length) { stored[stored.length >> 1] ^= 0xff; corrupt--; }
    objs.get(lastInfo.id).data = stored;
    lastInfo = null;
    return respond(RC.OK, txid);
  }

  let inbound = null;        // a data container arriving in pieces
  const transport = {
    packetSize,
    async out(bytes) {
      if (!bytes.length) return;                                   // the host's zero-length packet
      if (inbound) {
        const joined = new Uint8Array(inbound.length + bytes.length);
        joined.set(inbound); joined.set(bytes, inbound.length); bytes = joined; inbound = null;
      }
      const h = decodeHeader(bytes);
      if (bytes.length < h.length) { inbound = bytes; return; }
      if (h.type === TYPE.Command) command(h.code, h.txid, decodeParams(bytes).params);
      else if (h.type === TYPE.Data && pending) dataIn(bytes.subarray(12, h.length));
      else throw new Error(`fake controller: unexpected container type ${h.type}`);
    },
    async in(maxLength) {
      if (!outQ.length) throw new Error('fake controller: read with nothing to send (the host and device disagree)');
      const c = outQ[0];
      if (c.at >= c.bytes.length) {                                // the container is done: ZLP time
        outQ.shift();
        return new Uint8Array(0);
      }
      let n = Math.min(maxLength, chunk, c.bytes.length - c.at);
      let piece = c.bytes.slice(c.at, c.at + n);
      c.at += n;
      if (c.at >= c.bytes.length) {
        const aligned = c.bytes.length % packetSize === 0;
        if (!aligned || skipZlp) {
          outQ.shift();
          // A device that skips the marker lets the next container run on in the same read.
          if (skipZlp && aligned && outQ.length && maxLength > n) {
            const next = outQ[0];
            const more = Math.min(maxLength - n, chunk, next.bytes.length);
            const joined = new Uint8Array(piece.length + more);
            joined.set(piece); joined.set(next.bytes.subarray(0, more), piece.length);
            next.at = more;
            if (next.at >= next.bytes.length && next.bytes.length % packetSize !== 0) outQ.shift();
            piece = joined;
          }
        }
      }
      return piece;
    },
  };

  // The folder tree a DJI RC shows: Android/data/dji.go.v5/files/waypoint, a
  // map_preview folder DJI keeps in there, and whatever slots the test adds.
  const android = add(0, 'Android', true);
  const dataDir = add(android, 'data', true);
  const dji = add(dataDir, 'dji.go.v5', true);
  const files = add(dji, 'files', true);
  const waypoint = add(files, 'waypoint', true);
  add(waypoint, 'map_preview', true);
  add(0, 'DCIM', true);

  return {
    transport,
    log,
    addSlot(uuid, bytes, modified = '20260911T130000') {
      const f = add(waypoint, uuid, true, null, modified);
      if (bytes) add(f, `${uuid}.kmz`, false, bytes, modified);
      return f;
    },
    fileOf(uuid) {
      const f = [...objs.values()].find((o) => o.parent === waypoint && o.name === uuid);
      return f ? [...objs.values()].find((o) => o.parent === f.id && o.name === `${uuid}.kmz`)?.data ?? null : undefined;
    },
    set(opts) { if ('failSend' in opts) failSend = opts.failSend; if ('corrupt' in opts) corrupt = opts.corrupt; if ('failRead' in opts) failRead = opts.failRead; },
    dropWaypointFolder() { objs.delete(waypoint); },
    get queued() { return outQ.length; },
  };
}
