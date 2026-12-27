// Google address search on the booking and edit forms' pickup and drop-off
// boxes. One helper for all four, which used to be four copies that each
// favoured the Annapolis Valley whatever the company.

import { searchBox, searchCountries, stripCountry } from "./companyCountry";
import type { CompanyFrame } from "./serviceAreaFraming";

/**
 * `frame` may still be loading. The search works meanwhile across the whole
 * country, and favours the company's surroundings once the frame arrives.
 */
export function attachAddressSearch(
  input: HTMLInputElement,
  frame: Promise<CompanyFrame | null>,
  onPick: (address: string, coords: { lat: number; lng: number }) => void,
): google.maps.places.Autocomplete {
  const ac = new google.maps.places.Autocomplete(input, {
    componentRestrictions: { country: searchCountries() },
    fields: ["formatted_address", "geometry"],
  });
  frame
    .then((f) => {
      const box = f && searchBox(f);
      if (box) ac.setBounds(box);
    })
    .catch(() => { /* country-wide search still works */ });
  ac.addListener("place_changed", () => {
    const place = ac.getPlace();
    const loc = place?.geometry?.location;
    if (!loc) return;
    onPick(stripCountry(place.formatted_address ?? ""), { lat: loc.lat(), lng: loc.lng() });
  });
  return ac;
}
