// The units a company works in: km or miles, kg or pounds.
// Design: mgcj-app/.claude/notes/geo-localization-plan.md, "Miles and address search"
//
// The database always stores km, metres and kg, whatever the company uses, and
// every price is worked out in km. These convert at the edges only: what is
// typed goes through ...ToKm / ...ToKg, what is shown comes back.
//
// A module singleton like companyMoney.ts. `{{du}}` and `{{wu}}` in translated
// strings are the unit symbols, and `$t(units.word.{{du}})` is the unit as a word.

import { moneyVars } from "./companyMoney";

export type DistanceUnit = "km" | "mi";

const KM_PER_MILE = 1.609344;
const KG_PER_LB = 0.45359237;

const miles = () => moneyVars.du === "mi";
const pounds = () => moneyVars.wu === "lb";

/** From the signed-in admin's `companies` row; nulls reset. Pounds are the US
 *  only: the UK drives in miles but weighs parcels in kg. */
export function setCompanyUnits(
  distanceUnit: string | null | undefined,
  country: string | null | undefined,
): void {
  moneyVars.du = distanceUnit === "mi" ? "mi" : "km";
  moneyVars.wu = country === "US" ? "lb" : "kg";
}

export function weightUnit(): "kg" | "lb" {
  return moneyVars.wu;
}

/** Drops float noise without padding: 3.0000006 -> 3, 2.875 -> 2.875. */
const tidy = (n: number, decimals: number) => Number(n.toFixed(decimals));

// ── Distances ───────────────────────────────────────────────────────────────

/** "3.4" / "2.1", for a string that already carries `{{du}}`. */
export function distanceNumber(km: number): string {
  return (miles() ? km / KM_PER_MILE : km).toFixed(1);
}

/** "3.4 km" / "2.1 mi" */
export function formatDistance(metres: number): string {
  return `${distanceNumber(metres / 1000)} ${moneyVars.du}`;
}

/** The circle a click drops when drawing a service area: 2 km, or 1 mile. */
export function defaultCircleMetres(): number {
  return miles() ? KM_PER_MILE * 1000 : 2000;
}

// ── Rates per km / per mile ─────────────────────────────────────────────────

/** A stored per-km rate, in the unit the company types it in. */
export function rateFromKm(perKm: number): number {
  return miles() ? tidy(perKm * KM_PER_MILE, 4) : perKm;
}

/** A typed rate, as stored. The columns keep 6 decimals so it reads back. */
export function rateToKm(typed: number): number {
  return miles() ? tidy(typed / KM_PER_MILE, 6) : typed;
}

// ── Weights ─────────────────────────────────────────────────────────────────
// Stored with ONE decimal of a kg, which is finer than half a pound: pounds are
// kept to half steps, so what was typed always reads back.

// Never rounds a small weight down to nothing.
const halfStep = (n: number) => Math.max(1, Math.round(n * 2)) / 2;

export function weightFromKg(kg: number): number {
  return pounds() ? halfStep(kg / KG_PER_LB) : kg;
}

export function weightToKg(typed: number): number {
  return pounds() ? tidy(halfStep(typed) * KG_PER_LB, 1) : typed;
}
