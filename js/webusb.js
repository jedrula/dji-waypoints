// The cable, from a browser: WebUSB to a DJI RC's MTP interface, handed to
// js/mtp.js as a transport. Chrome on Android (and desktop Chrome) only;
// Safari has no WebUSB, so an iPhone cannot do this at all.
//
// Why it can work on Android and does not on a Mac: macOS gives every
// still-image USB device to Image Capture (ptpcamerad), which holds the
// interface before any page can claim it -- see tools/bridge.mjs. Android has
// no such daemon. Still-image (class 6) is also not one of the interface
// classes WebUSB refuses to expose (audio, HID, mass storage, smart card,
// video, wireless). What is NOT yet known, and only the real phone and RC can
// say: whether Android's own MTP host (the Files app's "USB drive" view) grabs
// the device first, and whether DJI shows the phone the same Android/data
// folder it shows a Mac. docs/2026-12-10-android-install-test-plan.md is the
// first try, step by step.

import { MtpSession } from './mtp.js';

export const DJI_VENDOR_ID = 0x2ca3;

export const webUsbAvailable = () => typeof navigator !== 'undefined' && Boolean(navigator.usb);

// The MTP interface: class 6/1/1 (still image, PTP) is what the RC 2 shows a
// Mac; many Android devices instead say vendor-specific 0xFF with an "MTP"
// name, so that is accepted too.
function findMtpInterface(device) {
  for (const iface of device.configuration?.interfaces ?? []) {
    for (const alt of iface.alternates) {
      const ptp = alt.interfaceClass === 6 && alt.interfaceSubclass === 1;
      const named = alt.interfaceClass === 0xff && /mtp/i.test(alt.interfaceName ?? '');
      if (!ptp && !named) continue;
      const bulkIn = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
      const bulkOut = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
      if (bulkIn && bulkOut) return { iface, alt, bulkIn, bulkOut };
    }
  }
  return null;
}

// A controller already allowed in this browser, without the chooser; null if none.
export async function knownController() {
  if (!webUsbAvailable()) return null;
  const devs = await navigator.usb.getDevices();
  return devs.find((d) => d.vendorId === DJI_VENDOR_ID) ?? null;
}

// Must run from a tap: the browser only shows its device chooser for one.
export async function pickController() {
  if (!webUsbAvailable()) throw new Error('this browser has no WebUSB — use Chrome on Android');
  return navigator.usb.requestDevice({ filters: [{ vendorId: DJI_VENDOR_ID }] });
}

// Open the device, claim its MTP interface, open an MTP session.
export async function connect(device) {
  await device.open();
  if (!device.configuration) await device.selectConfiguration(1);
  const found = findMtpInterface(device);
  if (!found) {
    await device.close().catch(() => {});
    throw new Error('this controller shows no MTP interface over this cable — '
      + 'on the RC, check USB is set to file transfer, and that the cable carries data');
  }
  try {
    await device.claimInterface(found.iface.interfaceNumber);
    if (found.alt.alternateSetting) await device.selectAlternateInterface(found.iface.interfaceNumber, found.alt.alternateSetting);
  } catch (e) {
    await device.close().catch(() => {});
    throw new Error('something on this phone already holds the controller (the Files app, or another tab) — '
      + `close it, unplug and replug the cable, and try again (${e.message})`);
  }
  const epIn = found.bulkIn.endpointNumber;
  const epOut = found.bulkOut.endpointNumber;
  const transport = {
    packetSize: found.bulkOut.packetSize || 512,
    async out(bytes) {
      const r = await device.transferOut(epOut, bytes);
      if (r.status !== 'ok') {
        if (r.status === 'stall') await device.clearHalt('out', epOut).catch(() => {});
        throw new Error(`USB write ${r.status}`);
      }
    },
    async in(length) {
      const r = await device.transferIn(epIn, length);
      if (r.status === 'stall') {
        await device.clearHalt('in', epIn).catch(() => {});
        throw new Error('USB read stalled');
      }
      return r.data ? new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength) : new Uint8Array(0);
    },
  };
  const session = new MtpSession(transport);
  await session.openSession(1);
  return {
    device,
    session,
    label: device.productName || 'DJI controller',
    detail: `USB · MTP${device.serialNumber ? ` · ${device.serialNumber}` : ''}`,
    async close() {
      await session.closeSession();
      await device.releaseInterface(found.iface.interfaceNumber).catch(() => {});
      await device.close().catch(() => {});
    },
  };
}
