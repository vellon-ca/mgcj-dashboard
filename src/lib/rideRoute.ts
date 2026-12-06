// The route drawn when dispatch opens an active ride (maps-cost-reduction-plan.md
// §4, agreed 2026-12-06).
//
// It used to be one Routes API call (driver → pickup → drop-off) every time a
// ride was opened. Now pickup → drop-off is the ride's stored route
// (ride_routes, measured once at booking or by the last relocate), cut at the
// car once the ride is in progress, and the only call left is driver → pickup:
// once per (ride, driver), kept in memory and cut at the car on later opens.
// A car that has left that cached line by more than OFF_LINE_M gets a new one.

import { supabase } from "./supabase";

type LL = google.maps.LatLngLiteral;

const OFF_LINE_M = 150;
/** How close a stored route's end must be to the ride's drop-off to be its route. */
const END_TOLERANCE_M = 300;

export function decodePolyline(encoded: string): LL[] {
  const pts: LL[] = [];
  let i = 0, lat = 0, lng = 0;
  while (i < encoded.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, b: number;
      do { b = encoded.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta; else lng += delta;
    }
    pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return pts;
}

function metres(a: LL, b: LL): number {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

/** `line` cut at `car`: car → its nearest point on the line → the rest, and
 *  how far off the line the car is. Segment projection on a local flat
 *  plane, which is exact enough over a city. */
export function cutAt(line: LL[], car: LL): { path: LL[]; off: number } {
  if (line.length < 2) return { path: [car, ...line], off: line.length ? metres(car, line[0]) : 0 };
  const kx = Math.cos((car.lat * Math.PI) / 180);
  let best = { seg: 0, t: 0, d: Infinity };
  for (let k = 0; k < line.length - 1; k++) {
    const a = line[k], b = line[k + 1];
    const ax = (a.lng - car.lng) * kx, ay = a.lat - car.lat;
    const bx = (b.lng - car.lng) * kx, by = b.lat - car.lat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const px = ax + t * dx, py = ay + t * dy;
    const d = px * px + py * py;
    if (d < best.d) best = { seg: k, t, d };
  }
  const a = line[best.seg], b = line[best.seg + 1];
  const p = { lat: a.lat + best.t * (b.lat - a.lat), lng: a.lng + best.t * (b.lng - a.lng) };
  return { path: [car, p, ...line.slice(best.seg + 1)], off: metres(car, p) };
}

/** The ride's stored pickup → drop-off line, or null (booked before stored
 *  routes, or a relocate that came back without one). */
export async function loadStoredRoute(rideId: string, dropoff: LL): Promise<LL[] | null> {
  const { data } = await supabase.from("ride_routes").select("polyline").eq("ride_id", rideId).maybeSingle();
  const line = data?.polyline ? decodePolyline(data.polyline) : null;
  if (!line || line.length < 2 || metres(line[line.length - 1], dropoff) > END_TOLERANCE_M) return null;
  return line;
}

/** One Routes API call, origin → destination (→ via intermediates). */
export async function computePath(origin: LL, destination: LL, intermediates: LL[] = []): Promise<LL[] | null> {
  const { Route } = (await google.maps.importLibrary("routes")) as any;
  const { routes } = await Route.computeRoutes({
    origin,
    destination,
    intermediates,
    travelMode: "DRIVING",
    fields: ["path"],
  });
  const path = routes?.[0]?.path;
  return Array.isArray(path) && path.length > 1 ? path.map((p: any) => ({ lat: p.lat, lng: p.lng })) : null;
}

// driver → pickup lines already fetched, per (ride, driver, pickup point).
const pickupLegs = new Map<string, LL[]>();

/** The driver → pickup leg, cut at the car: from memory when the car is still
 *  on the line fetched for this ride and driver, else one call. */
export async function pickupLeg(rideId: string, driverId: string, car: LL, pickup: LL): Promise<LL[] | null> {
  const key = `${rideId}|${driverId}|${pickup.lat},${pickup.lng}`;
  const cached = pickupLegs.get(key);
  if (cached) {
    const cut = cutAt(cached, car);
    if (cut.off <= OFF_LINE_M) return cut.path;
  }
  const fresh = await computePath(car, pickup);
  if (fresh) pickupLegs.set(key, fresh);
  return fresh;
}
