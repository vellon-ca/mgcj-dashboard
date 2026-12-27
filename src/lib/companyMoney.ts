// The company's currency, which every amount on the dashboard is shown in.
// See mgcj-app/.claude/notes/geo-localization-plan.md.
//
// A module singleton like companyZone.ts, for the same reason: many money call
// sites are module-level helpers (CSV rows, print HTML). useAuth sets it before
// the profile is published.
//
// Only the SYMBOL varies. Number layout stays as it always was ("$4.86", and
// "4.86 $" style strings in French), so CSV files keep their decimal point.

const SYMBOLS: Record<string, string> = { CAD: "$", USD: "$", GBP: "£", EUR: "€" };

let currency = "CAD";

/** `{{cur}}` in translated strings. i18next reads this object on every call.
 *  `du` and `wu`, the distance and weight units, are set by companyUnits.ts. */
export const moneyVars: { cur: string; du: "km" | "mi"; wu: "kg" | "lb" } = {
  cur: "$", du: "km", wu: "kg",
};

/** Set from the signed-in admin's `companies.currency`; null resets. */
export function setCompanyCurrency(next: string | null | undefined): void {
  currency = next && next in SYMBOLS ? next : "CAD";
  moneyVars.cur = SYMBOLS[currency];
}

export function companyCurrency(): string {
  return currency;
}

export function currencySymbol(): string {
  return moneyVars.cur;
}
