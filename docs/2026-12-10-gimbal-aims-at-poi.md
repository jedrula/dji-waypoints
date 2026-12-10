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
