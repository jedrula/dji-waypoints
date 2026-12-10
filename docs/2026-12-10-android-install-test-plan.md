# Installing a mission from an Android phone: the first real try

Branch `android-install`, 2026-12-10. The planner page can now install a mission onto a DJI RC 2 by itself, from
Chrome on an Android phone, with no Mac and no server: it speaks MTP over WebUSB (`js/webusb.js` -> `js/mtp.js` ->
`js/flymtp.js`), behind the same Controller panel the Mac uses.

**What is tested without hardware** (`npm test`, "phone install"): the MTP wire format; listing, reading and
overwriting DJI Fly slots against a fake controller, including one that answers in small pieces, skips end-of-transfer
markers, renumbers its handles every session, refuses a send, or stores a corrupted copy; and the WebUSB layer against
a pretend USB device. **What only the real phone and RC can answer**: does Android let Chrome claim the RC's MTP
interface, does the RC show the phone the same `Android/data/dji.go.v5/files/waypoint` folder it shows a Mac, and how
long a 1-2 MB mission takes.

## Before you go

1. The branch is not on GitHub Pages (Pages serves `main`). Serve it to the phone from a laptop on the same Wi-Fi:
   `git checkout android-install && python3 -m http.server 8080` -- but WebUSB needs a secure page, and `http://<laptop-ip>`
   is not one. Easiest: on the phone, open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add
   `http://<laptop-ip>:8080`, relaunch Chrome. (Or merge to a preview branch with its own Pages site -- your call.)
2. In DJI Fly on the RC, make **one throwaway waypoint mission** (two points is enough) and save it. That folder is the
   slot you will overwrite; nothing else on the controller will be touched.
3. A USB-C to USB-C cable that carries **data** (not a charge-only one). The phone is the host: plug the cable into
   the phone and the RC's USB-C port.

## The try

1. On the phone, open the planner page, plan anything small (or open a saved plan), and open the Controller view
   (step 4 Install).
2. Plug the RC in. If Android asks what to do with the device, dismiss it -- do **not** open it in the Files app
   (that may hold the connection).
3. Tap **Connect controller (USB)**. Chrome shows a chooser: pick the DJI device. Android may then ask "Allow Chrome
   to access ...?": allow.
   - **Check:** the status line says the controller and "N mission folders"; the list shows your throwaway mission
     (newest at the top) with its waypoint count (2). Tap **View** on it: the 2-point route is drawn on the map.
   - If it says something holds the controller, or shows no folders: stop here and note the exact message -- that
     is the answer to the open question, and the fallback is a small Android app (see below).
4. Pick the throwaway in step 3 of the panel, check the arrow line ("replaces 2 wp from ..."), tap **Overwrite this
   mission**.
   - **Check:** the phone downloads `dji-backup-<UUID>-<time>.kmz` first (the old mission), then the status says
     "Installed 1 mission". The list now shows your plan's waypoint count on that slot.
5. On the RC, fully close DJI Fly and reopen it. **Check:** the mission is listed, opens, and the route matches.
   Do not fly it on this test unless everything above looked right.

## If it goes wrong

- **The panel said "install failed ... the slot holds what it held before"**: nothing changed; note the message.
- **"the slot may be empty"**: the old mission is in the phone's Downloads (the name is in the message). Put it back:
  in the panel, tap "…or a KMZ file", pick that `dji-backup-...kmz`, pick the same slot, Overwrite. It installs DJI's
  own file back. If the phone cannot connect at all any more, the Mac path still works (`npm start`, same panel).
- **DJI Fly does not show the mission**: the folder is still there; the backup is in Downloads; overwrite again from
  the Mac to compare what landed (`npm run check -- <pulled>.kmz`).

## If Chrome cannot have the interface

Then WebUSB is out on that phone and the fallback is a tiny Android app that opens the same page in a WebView and
does the USB part with Android's own USB host API (`UsbManager` + `UsbDeviceConnection.bulkTransfer`), handing bytes
to the same `js/mtp.js` through a JavaScript bridge -- the protocol code stays as it is. Not built: decide after the try.
