import { invokeFunction } from "./invokeFunction";

// Locked fare quotes (mgcj-app .claude/notes/fare-quote-lock-design.md §8).
//
// quote-fare measures a trip once (the route is reused for 30 minutes) and
// prices it with the company's current rates on every call. The new-ride form
// shows that price and inserts the ride with the quote's id; the database
// copies the fare from the quote, so the driver collects exactly what dispatch
// told the caller. The quote is owned by the dispatcher who asked, since a new
// caller has no profile until the booking is submitted.

export type FareQuote = {
  quote_id: string;
  expires_in_ms: number;
  metres: number;
  unclassed_fare: number;
  class_fares: Record<string, number>;
  area: { id: string; name: string; mode: "flat" | "percent"; amount: number } | null;
  polyline: string | null;
  custom_fare?: number | null;
  // Courier (mgcj-app 20261207000000): a delivery quote prices every item size
  // at once; class_fares is empty on one.
  service_type?: "ride" | "delivery";
  size_fares?: Record<string, number> | null;
};

/** A quote plus when it expires and the exact points it was asked for. */
export type HeldFareQuote = FareQuote & {
  expiresAt: number;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
};

/** The form re-quotes this often while open: a rate change shows up. No
 *  Google call (the route is reused) — one function call and a DB read. */
export const QUOTE_REFRESH_MS = 15_000;
/** Less than this left at submit: renew first (capped at the shown price). */
export const QUOTE_MARGIN_MS = 30_000;

export async function requestFareQuote(
  pickup: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
  renewOf?: string,
  // A dispatcher's custom price (with its reason): the quote carries it and
  // the ride is created at it in one write (fare_custom), never at the usual
  // price first. Always a fresh quote.
  custom?: { fare: number; reason: string },
  // A delivery is quoted on the courier tariff, per item size. Sent only for
  // a delivery, so a ride's call is unchanged. onRefusal hears quote-fare's
  // reason (courier_off, no_price, …) when it says no.
  opts?: { serviceType?: "ride" | "delivery"; onRefusal?: (reason: string) => void },
): Promise<HeldFareQuote | null> {
  const delivery = opts?.serviceType === "delivery";
  const { data, error } = await invokeFunction<FareQuote & { ok?: boolean; reason?: string }>("quote-fare", {
    pickup_lat: pickup.lat,
    pickup_lng: pickup.lng,
    dropoff_lat: dropoff.lat,
    dropoff_lng: dropoff.lng,
    ...(renewOf ? { renew_of: renewOf } : {}),
    ...(custom ? { custom_fare: custom.fare, custom_reason: custom.reason } : {}),
    ...(delivery ? { service_type: "delivery" } : {}),
  });
  if (!error && data && data.ok === false && data.reason) opts?.onRefusal?.(data.reason);
  if (error || !data?.ok || !data.quote_id) return null;
  return { ...data, service_type: data.service_type ?? "ride", expiresAt: Date.now() + data.expires_in_ms, pickup, dropoff };
}

/** A delivery quote's fare for an item size (null: not quoted for it). */
export function quotedSizeFare(q: FareQuote, size: string): number | null {
  const f = q.size_fares?.[size];
  return f != null ? Number(f) : null;
}

/** The quote's pre-discount fare for a vehicle class (none = unclassed). */
export function quotedFare(q: FareQuote, vehicleClassId: string | null): number {
  const f = vehicleClassId ? q.class_fares[vehicleClassId] : undefined;
  return f != null ? Number(f) : Number(q.unclassed_fare);
}

export const sameTrip = (
  q: HeldFareQuote,
  pickup: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
) =>
  q.pickup.lat === pickup.lat && q.pickup.lng === pickup.lng &&
  q.dropoff.lat === dropoff.lat && q.dropoff.lng === dropoff.lng;
