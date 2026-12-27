// The company's country, which decides where address search looks and which
// country name is noise in an address.
// Design: mgcj-app/.claude/notes/geo-localization-plan.md
//
// A module singleton like companyMoney.ts. useAuth sets it before the profile
// is published. Kept free of imports so scripts/company-country-test.cjs can
// run it alone.

interface Country {
  /** What an address search covers. Google takes at most five. */
  search: string[];
  /** How Google ends an address there, in the dashboard's two languages. */
  names: string[];
}

// The UK and Ireland search each other: trips from Northern Ireland to Dublin
// Airport are ordinary there. Other borders wait for a company that asks.
const COUNTRIES: Record<string, Country> = {
  CA: { search: ["ca"], names: ["Canada"] }, // i18n-ok: matched, never shown
  US: { search: ["us"], names: ["USA", "United States", "États-Unis"] }, // i18n-ok: matched, never shown
  GB: { search: ["gb", "ie"], names: ["UK", "United Kingdom", "Royaume-Uni"] }, // i18n-ok: matched, never shown
  IE: { search: ["ie", "gb"], names: ["Ireland", "Irlande"] }, // i18n-ok: matched, never shown
  FR: { search: ["fr"], names: ["France"] }, // i18n-ok: matched, never shown
};

let code = "CA";

/** Set from the signed-in admin's `companies.country`; null resets. */
export function setCompanyCountry(next: string | null | undefined): void {
  code = next && next in COUNTRIES ? next : "CA";
}

/** Countries an address search covers, as Google takes them. */
export function searchCountries(): string[] {
  return COUNTRIES[code].search;
}

/** ISO code, upper case: the country a phone field starts on. */
export function companyCountry(): string {
  return code;
}

/** The company's own country alone, for picking the city it works from. */
export function homeCountry(): string {
  return code.toLowerCase();
}

/**
 * Drops the company's OWN country from the end of an address, as the app does:
 * it tells the driver nothing and lengthens texts. Another country's name
 * stays, because on a trip across a border it is the useful part.
 */
export function stripCountry(address: string): string {
  const cut = address.lastIndexOf(",");
  if (cut < 1) return address;
  const last = address.slice(cut + 1).trim().toLowerCase(); // i18n-ok: compared, never shown
  return COUNTRIES[code].names.some((n) => n.toLowerCase() === last)
    ? address.slice(0, cut).trimEnd()
    : address;
}

/** At least this far around the company's centre counts as nearby. The app
 *  uses the same distance (BIAS_RADIUS_M in its placeSearch.ts). */
const NEARBY_KM = 30;

interface Box {
  north: number;
  south: number;
  east: number;
  west: number;
}

/**
 * Where an address search looks first: around the company's centre, widened to
 * its whole city or area. Null when the company has neither. This is only a
 * hint to Google, so places further out are still found.
 */
export function searchBox(frame: {
  bounds: Box | null;
  center: { lat: number; lng: number };
  source: string;
}): Box | null {
  if (frame.source === "neutral") return null;
  const { lat, lng } = frame.center;
  const dLat = NEARBY_KM / 111;
  const dLng = dLat / Math.cos((lat * Math.PI) / 180);
  const b = frame.bounds;
  return {
    north: Math.max(lat + dLat, b?.north ?? -Infinity),
    south: Math.min(lat - dLat, b?.south ?? Infinity),
    east: Math.max(lng + dLng, b?.east ?? -Infinity),
    west: Math.min(lng - dLng, b?.west ?? Infinity),
  };
}
