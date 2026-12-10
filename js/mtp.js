// MTP, spoken from JavaScript. Just enough of it to do what tools/mtptool.c
// does through libmtp on a Mac -- list a folder, read a file, delete a file,
// send a file -- so a phone's browser can reach DJI Fly's mission folder on a
// DJI RC 2 over a USB-C cable, with no Mac and no server in between.
//
// MTP is PTP (ISO 15740, the camera protocol) with a few extra operations, and
// on the wire it is three kinds of packet ("containers") on two bulk pipes:
//
//   length u32 | type u16 | code u16 | transaction id u32 | payload
//
// type 1 is a command (payload: up to five u32 parameters), 2 a data phase (the
// payload is whatever the operation moves), 3 the response (code 0x2001 = OK,
// plus parameters). Every operation is: command out, optionally data in or out,
// response in. All little-endian.
//
// The USB half is not here. A session talks to anything with
//   { packetSize, out(Uint8Array), in(maxLength) -> Uint8Array }
// which is WebUSB in the page (js/webusb.js) and a fake controller in the
// tests (test/fakemtp.mjs), so every byte this file writes is checked without
// a cable.
//
// One rule learned the hard way by yuiseki/dji-waypoints-hitl on the same
// controller (Apache-2.0): object handles are only good inside the session
// that produced them. Paths are resolved fresh for every operation here, and
// nothing hands a handle to anyone who could keep it past closeSession().

export const OP = {
  GetDeviceInfo: 0x1001,
  OpenSession: 0x1002,
  CloseSession: 0x1003,
  GetStorageIDs: 0x1004,
  GetObjectHandles: 0x1007,
  GetObjectInfo: 0x1008,
  GetObject: 0x1009,
  DeleteObject: 0x100B,
  SendObjectInfo: 0x100C,
  SendObject: 0x100D,
};

export const RC = {
  OK: 0x2001,
  SessionAlreadyOpen: 0x201E,
  InvalidObjectHandle: 0x2009,
  AccessDenied: 0x200F,
  StoreFull: 0x200C,
  DeviceBusy: 0x2019,
};

const RC_NAMES = Object.fromEntries(Object.entries(RC).map(([k, v]) => [v, k]));

export const TYPE = { Command: 1, Data: 2, Response: 3, Event: 4 };
export const FORMAT = { Undefined: 0x3000, Association: 0x3001 };
export const ROOT = 0xFFFFFFFF;   // "the storage's root" as a parent handle
export const ALL = 0xFFFFFFFF;    // "every storage" as a storage id

const HEADER = 12;

/* ---------- containers ---------- */

export function encodeContainer(type, code, txid, params = [], payload = null) {
  const body = payload ?? new Uint8Array(params.length * 4);
  const buf = new Uint8Array(HEADER + body.length);
  const v = new DataView(buf.buffer);
  v.setUint32(0, buf.length, true);
  v.setUint16(4, type, true);
  v.setUint16(6, code, true);
  v.setUint32(8, txid, true);
  if (payload) buf.set(payload, HEADER);
  else params.forEach((p, i) => v.setUint32(HEADER + i * 4, p >>> 0, true));
  return buf;
}

export function decodeHeader(bytes) {
  if (bytes.length < HEADER) throw new Error(`MTP: short container (${bytes.length} bytes)`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { length: v.getUint32(0, true), type: v.getUint16(4, true), code: v.getUint16(6, true), txid: v.getUint32(8, true) };
}

export function decodeParams(bytes) {
  const h = decodeHeader(bytes);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const params = [];
  for (let o = HEADER; o + 4 <= Math.min(h.length, bytes.length); o += 4) params.push(v.getUint32(o, true));
  return { ...h, params };
}

/* ---------- datasets ---------- */

// A PTP string: one byte of length in UTF-16 code units INCLUDING the
// terminating null, then the units, little-endian. Empty is a single 0 byte.
export function encodeString(s) {
  if (!s) return new Uint8Array([0]);
  const n = s.length + 1;
  if (n > 255) throw new Error(`MTP: string too long (${s.length})`);
  const out = new Uint8Array(1 + n * 2);
  out[0] = n;
  for (let i = 0; i < s.length; i++) {
    out[1 + i * 2] = s.charCodeAt(i) & 0xff;
    out[2 + i * 2] = s.charCodeAt(i) >> 8;
  }
  return out;
}

export function decodeString(bytes, at) {
  const n = bytes[at];
  if (!n) return { value: '', next: at + 1 };
  let s = '';
  for (let i = 0; i < n - 1; i++) s += String.fromCharCode(bytes[at + 1 + i * 2] | (bytes[at + 2 + i * 2] << 8));
  return { value: s, next: at + 1 + n * 2 };
}

// A u32 array: count, then the values. GetObjectHandles and GetStorageIDs.
export function decodeU32Array(bytes, at = 0) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = v.getUint32(at, true);
  const out = [];
  for (let i = 0; i < n; i++) out.push(v.getUint32(at + 4 + i * 4, true));
  return out;
}

export function encodeU32Array(values) {
  const out = new Uint8Array(4 + values.length * 4);
  const v = new DataView(out.buffer);
  v.setUint32(0, values.length, true);
  values.forEach((x, i) => v.setUint32(4 + i * 4, x >>> 0, true));
  return out;
}

// "YYYYMMDDThhmmss" -> ISO, or null. Devices disagree on a trailing ".s" or zone.
export function parseMtpDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(s ?? '');
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(+d) ? null : d.toISOString();
}

function mtpDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

// ObjectInfo, PTP 1.0 section 5.5.2: fixed fields, then four strings.
export function decodeObjectInfo(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const info = {
    storage: v.getUint32(0, true),
    format: v.getUint16(4, true),
    size: v.getUint32(8, true),
    parent: v.getUint32(38, true),
  };
  let at = 52;
  const name = decodeString(bytes, at); at = name.next;
  const captured = decodeString(bytes, at); at = captured.next;
  const modified = decodeString(bytes, at);
  info.name = name.value;
  info.created = parseMtpDate(captured.value);
  info.modified = parseMtpDate(modified.value) ?? info.created;
  info.dir = info.format === FORMAT.Association;
  return info;
}

export function encodeObjectInfo({ storage = 0, format = FORMAT.Undefined, size = 0, parent = 0, name, dir = false }) {
  const strings = [encodeString(name), encodeString(mtpDate()), encodeString(mtpDate()), encodeString('')];
  const fixed = new Uint8Array(52);
  const v = new DataView(fixed.buffer);
  v.setUint32(0, storage >>> 0, true);
  v.setUint16(4, dir ? FORMAT.Association : format, true);
  v.setUint16(6, 0, true);                 // protection: none
  v.setUint32(8, size >>> 0, true);
  // thumb format/size/w/h, image w/h/depth: all zero for a non-image
  v.setUint32(38, parent >>> 0, true);
  v.setUint16(42, dir ? 1 : 0, true);      // association type: generic folder
  const total = fixed.length + strings.reduce((n, s) => n + s.length, 0);
  const out = new Uint8Array(total);
  out.set(fixed, 0);
  let at = fixed.length;
  for (const s of strings) { out.set(s, at); at += s.length; }
  return out;
}

/* ---------- session ---------- */

export class MtpError extends Error {
  constructor(op, code) {
    super(`MTP ${op} failed: ${RC_NAMES[code] ?? `0x${code.toString(16)}`}`);
    this.code = code;
  }
}

export class MtpSession {
  constructor(transport) {
    this.t = transport;
    this.txid = 0;
    this.open = false;
  }

  // One operation, start to finish. dataOut: bytes to send in the data phase.
  // Returns { params, data } where data is what the device sent, if anything.
  async transact(code, params = [], dataOut = null) {
    const name = Object.keys(OP).find((k) => OP[k] === code) ?? `0x${code.toString(16)}`;
    // OpenSession is transaction 0 by the spec; everything after counts up.
    const txid = code === OP.OpenSession ? 0 : ++this.txid;
    await this.t.out(encodeContainer(TYPE.Command, code, txid, params));
    if (dataOut) await this.sendData(code, txid, dataOut);

    let data = null;
    for (;;) {
      const head = await this.readContainer();
      if (head.type === TYPE.Data) { data = head.payload; continue; }
      if (head.type === TYPE.Response) {
        if (head.code !== RC.OK) throw new MtpError(name, head.code);
        return { params: head.params, data };
      }
      // An event on the bulk pipe is a device getting ahead of itself; skip it.
    }
  }

  async sendData(code, txid, bytes) {
    const c = encodeContainer(TYPE.Data, code, txid, [], bytes);
    await this.t.out(c);
    // A transfer that ends exactly on a packet boundary is not over until a
    // zero-length packet says so -- without it the device waits for more.
    if (c.length % this.t.packetSize === 0) await this.t.out(new Uint8Array(0));
  }

  // One container in, however many USB transfers it takes. A zero-length read
  // is the end-of-transfer marker after a packet-aligned container, not data.
  //
  // A device that skips that marker can hand over the end of one container and
  // the start of the next in a single read, so whatever is read past the end of
  // a container is kept for the next one rather than dropped.
  async pull(min) {
    let empties = 0;
    while ((this.pending?.length ?? 0) < min) {
      const chunk = await this.t.in(Math.max(this.t.packetSize, 1 << 16, Math.min(1 << 20, min - (this.pending?.length ?? 0))));
      if (chunk.length === 0) {
        if (++empties > 8) throw new Error('MTP: the controller stopped answering');
        continue;
      }
      empties = 0;
      if (!this.pending?.length) this.pending = chunk.slice();
      else {
        const joined = new Uint8Array(this.pending.length + chunk.length);
        joined.set(this.pending, 0);
        joined.set(chunk, this.pending.length);
        this.pending = joined;
      }
    }
  }

  async readContainer() {
    await this.pull(HEADER);
    const h = decodeHeader(this.pending);
    if (h.length < HEADER) throw new Error(`MTP: bad container length ${h.length}`);
    await this.pull(h.length);
    const buf = this.pending.subarray(0, h.length);
    this.pending = this.pending.subarray(h.length);
    if (h.type === TYPE.Data) return { ...h, payload: buf.slice(HEADER) };
    const p = decodeParams(buf);
    return { ...h, params: p.params };
  }

  async openSession(id = 1) {
    try {
      await this.transact(OP.OpenSession, [id]);
    } catch (e) {
      // A page reload leaves the device's session open; it is still usable.
      if (!(e instanceof MtpError && e.code === RC.SessionAlreadyOpen)) throw e;
    }
    this.open = true;
  }

  async closeSession() {
    if (!this.open) return;
    this.open = false;
    try { await this.transact(OP.CloseSession); } catch { /* the cable may already be gone */ }
  }

  async storageIds() {
    const { data } = await this.transact(OP.GetStorageIDs);
    return decodeU32Array(data);
  }

  async handles(storage, parent) {
    const { data } = await this.transact(OP.GetObjectHandles, [storage, 0, parent]);
    return decodeU32Array(data);
  }

  async info(handle) {
    const { data } = await this.transact(OP.GetObjectInfo, [handle]);
    return { handle, ...decodeObjectInfo(data) };
  }

  async list(storage, parent) {
    const out = [];
    for (const h of await this.handles(storage, parent)) out.push(await this.info(h));
    return out;
  }

  async read(handle) {
    const { data } = await this.transact(OP.GetObject, [handle]);
    return data ?? new Uint8Array(0);
  }

  async remove(handle) {
    await this.transact(OP.DeleteObject, [handle, 0]);
  }

  // SendObjectInfo then SendObject, back to back as MTP requires. Returns the
  // new object's handle (the third response parameter).
  async write(storage, parent, name, bytes) {
    const { params } = await this.transact(OP.SendObjectInfo, [storage, parent],
      encodeObjectInfo({ storage, parent, name, size: bytes.length }));
    await this.transact(OP.SendObject, [], bytes);
    return params[2];
  }

  // "a/b/c" from the top of whichever storage has it. Fresh every time: a
  // handle is a fact about this session, not about the file.
  async resolve(path) {
    const parts = path.split('/').filter(Boolean);
    for (const storage of await this.storageIds()) {
      let parent = ROOT;
      let hit = null;
      for (const part of parts) {
        hit = (await this.list(storage, parent)).find((o) => o.name === part) ?? null;
        if (!hit) break;
        parent = hit.handle;
      }
      if (hit) return { storage, ...hit };
    }
    return null;
  }
}
