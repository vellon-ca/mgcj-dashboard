// Courier (package delivery): what the dashboard needs to know about it.
// Design: mgcj-app .claude/notes/courier-design.md. Slice 4 = this dashboard.
//
// A delivery is a `rides` row with service_type = 'delivery'; the recipient
// and item live in `ride_deliveries` (readable by staff of the company; never
// updated by a client), the PIN in a server-only table read through
// delivery_pin(). Booked only through book_delivery(ride, delivery).

export type ItemSize = "envelope" | "small" | "large";
export const ITEM_SIZES: ItemSize[] = ["envelope", "small", "large"];

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** companies.courier_hours: per weekday, [open, close] pairs as "HH:MM" in the
 *  company's zone ("24:00" allowed as a close). null = always open; a day
 *  missing from the object = closed that day (courier_hours_valid). Kept as
 *  strings: no Date maths, so no time-zone trap. */
export type CourierHours = Partial<Record<Weekday, [string, string][]>> | null;

/** One delivery's details, as staff read them (ride_deliveries). */
export interface RideDelivery {
  ride_id: string;
  item_description: string;
  item_size: ItemSize;
  handling_notes: string | null;
  pickup_contact_name: string | null;
  pickup_contact_phone: string | null;
  recipient_name: string;
  recipient_phone: string;
  proof_mode: "none" | "pin" | "photo" | "pin_photo";
  pin_verified_at: string | null;
  pin_waived_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  received_by_name: string | null;
  failure_reason: string | null;
  item_refused_reason: string | null;
  return_ride_id: string | null;
  sms_opted_out: boolean;
  /** Slice 8c: on a RETURN, the failed original it brings back. */
  return_of_ride_id: string | null;
  /** Slice 8c: a return nobody took back, left with the company. */
  held_by_company_at: string | null;
}

// i18n-ok — a PostgREST column list, not copy.
export const RIDE_DELIVERY_COLUMNS = "ride_id, item_description, item_size, handling_notes, pickup_contact_name, pickup_contact_phone, recipient_name, recipient_phone, proof_mode, pin_verified_at, pin_waived_at, picked_up_at, delivered_at, received_by_name, failure_reason, item_refused_reason, return_ride_id, sms_opted_out, return_of_ride_id, held_by_company_at";

// The Vellon base list (decision 7): fixed, companies add to it but can never
// loosen it. Keys under courier.prohibited.*. The passenger app's list (slice
// 6) must say the same thing.
export const PROHIBITED_BASE = [
  "weapons",
  "alcohol",
  "drugs",
  "tobacco",
  "cash",
  "hazardous",
  "animals",
  "illegal",
  "perishable",
  "overLimits",
] as const;

/** The CHECK caps (20261206030000): a company may lower them, never raise. */
export const MAX_WEIGHT_KG = 15;
export const MAX_VALUE = 100;

/** A refusal from book_delivery / its triggers, or quote-fare, as an i18n key. */
export function courierErrorKey(message: string | null | undefined): string | null {
  const m = message ?? "";
  if (m.includes("COURIER_DISABLED") || m === "courier_off") return "courier.errDisabled";
  if (m.includes("COURIER_CLOSED")) return "courier.errClosed";
  if (m.includes("DELIVERY_DRIVER_INELIGIBLE")) return "courier.errDriverIneligible";
  if (m.includes("PROHIBITED_NOT_ACKNOWLEDGED")) return "courier.errProhibitedAck";
  if (m.includes("recipient_phone_check") || m.includes("pickup_contact_phone_check")) return "courier.errPhone";
  if (m.includes("fare_quote_invalid")) return "courier.errQuote";
  if (m === "no_price") return "courier.errNoRates";
  return null;
}

/** Can the own tariff price anything? Same rule as the database's
 *  companies_courier_priceable_check (20261207010000). */
export function ownRatesSet(base: number | null, perKm: number | null, minimum: number | null): boolean {
  if (base == null || perKm == null) return false;
  return base > 0 || perKm > 0 || (minimum ?? 0) > 0;
}
