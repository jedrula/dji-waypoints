# The gimbal aims at the POI on the ground, not at the planned pitch (Mini 5 Pro, 11 Sep 2026 flights)

Checked 2026-12-10 against yuiseki/dji-waypoints-hitl (Mini 4 Pro), which measured photos shot at the wrong pitch when
a gimbal turn and a photo share a waypoint (-58..-71 deg for a planned -90).

**Data**: the 6 orbit missions flown on 2026-09-11 (`~/workdir/drone_captures/2026-09-11/mission_0{1,2,3,4,6,7}` on the
GPU box, 243 photos) against the KMZs the bridge backed up when they were installed (`backups/*2026-09-11T11-2*.kmz`),
each photo matched to its waypoint by GPS (all within 1.5 m), pitch from XMP `drone-dji:GimbalPitchDegree`.

| | median abs error | 90 % within |
|---|---|---|
| actual vs the planned `gimbalPitchRotateAngle` | 3.5 deg (2.5 at 8-16 m, **8.5 at 25-33 m**, always steeper) | - |
| actual vs aiming straight at the mission POI at its height 0 (the ground) | **0.2 deg** | 1.2 deg |

So with `waypointHeadingMode` `towardPOI`, DJI Fly points the gimbal at the POI itself and our gimbalRotate pitch is
ignored. We write the POI at height 0 (`waypointPoiPoint lat,lon,0`), so every orbit photo aimed at the ground at the
centre instead of at the planned aim height: 2-10 deg steeper, worst on the high rings.

yuiseki's finding did **not** reproduce here: the photo at the waypoint that turns the gimbal is within ~2 deg of the
rest of its ring (this mode drives the gimbal continuously). It may still apply to `smoothTransition` / explicit-yaw
legs (surround ring, cross passes) and to pitch fans at one stop - not flown yet.
Their other finding, takeOffSecurityHeight / globalRTHHeight refused at preflight: not seen - all six flew with them.

**Fix to try**: write the POI height as the ring's aim height (per waypoint, since rings aim differently), so DJI's own
aiming lands on the planned pitch; if DJI ignores the height, use explicit yaw (as the surround ring does) so the
gimbalRotate pitch holds. Either way, verify on the next flight with the same check.

## Fix (2026-12-10, unverified until the next flight)

`js/wpml.js` now writes each towardPOI waypoint's `waypointPoiPoint` at the height that makes the line from that
waypoint to the POI dip at exactly its planned pitch (`poiAimHeight`: metres above takeoff, the same frame as
`executeHeight`); the gimbalRotate actions are unchanged. The test suite reads the POI back out of the generated KMZ
and checks the aim against the plan for every orbit waypoint (worst 0.04 deg).

It is unverified: DJI Fly may ignore the POI height and always aim at the ground. After the next orbit flight, run

```
node tools/pitch_check.mjs <folder of that mission's photos> <the KMZ that was installed (backups/ or the export)>
```

It matches each photo to its nearest waypoint by GPS and prints the median gimbal-pitch error against the plan and
against the POI aim. On the 11 Sep flights it reads 8.5 / 0.1 deg (mission 02) and 2.8 / 0.3 deg (mission 01). Fixed:
both small. Still steep "vs plan" but small "vs POI": DJI ignores the height - switch the orbit to explicit yaw
(smoothTransition, as the surround ring does) so the gimbalRotate pitch holds.
