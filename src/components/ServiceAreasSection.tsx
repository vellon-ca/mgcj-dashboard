// Settings -> Pricing -> Service areas: where this company picks up and drops
// off, and what a trip there costs.
//
// Design: mgcj-app/.claude/notes/service-areas-plan.md §5, and §10 for pricing.
// Since 2026-10-27 (Keswick asked for a fixed airport price) the section lives
// at the bottom of Pricing rather than in its own tab, and every area carries a
// price: the standard fare, a fixed price, or a percentage. What that does to a
// fare is decided ONLY by price_trip() / trip_pricing_area() in the database;
// this file never computes a fare. The one number it shows, the "standard fare
// from your city" beside a fixed price, comes from price_trip too.
//
// Two drawing modes, and the second one is the point:
//   • Polygon  — freehand, for the home territory.
//   • Circle   — search a place, drop a pin, drag a radius. This is what makes
//                "add the airport" a ten-second job instead of the fiddly
//                tracing exercise where an owner gives up and the feature goes
//                unused. A circle round-trips as a circle (shape_kind +
//                centre + radius on the row); the polygon Postgres generates
//                from it is the only geometry anything reads.
//
// Drawing is hand-rolled on core Polygon/Circle overlays. google.maps.drawing's
// DrawingManager was REMOVED from the Maps JS API in v3.65 — @types/google.maps
// ships it as an empty deprecated stub, which is how this surfaced (three
// compile errors, not a runtime surprise). Polygon and Circle are core and are
// not going anywhere, so: map clicks accumulate a draft ring, double-click (or
// the Finish button) closes it; circle mode drops a 2 km circle on one click
// which the owner then drags to size.
//
// Containment is NEVER computed here. The impact readout calls
// service_area_impact(), which runs the same company_serves_point() the booking
// path runs. A browser-side google.maps.geometry.poly.containsLocation preview
// that disagrees with enforcement would be worse than no preview — that exact
// client/server split produced both the $0.75 ride and the un-surcharged
// vehicle class.

import { useEffect, useRef, useState, useCallback } from "react";
import { supabase } from "../lib/supabase";
import { loadGoogleMaps } from "../lib/googleMaps";
import { useTheme } from "../theme/ThemeContext";
import { mapStyle } from "../theme/tokens";
import { homeCountry, searchCountries } from "../lib/companyCountry";
import { fetchCompanyFrame, applyFrame, NEUTRAL_CENTER, NEUTRAL_ZOOM } from "../lib/serviceAreaFraming";
import { Trans, useTranslation } from "react-i18next";
import { currencySymbol } from "../lib/companyMoney";
import { defaultCircleMetres, distanceNumber } from "../lib/companyUnits";

interface Props {
  companyId: string;
  // "fill": the section owns the page and the map stretches to the viewport
  // (the old Service Areas tab). "inline": it sits under other settings (the
  // bottom of Pricing), so the map and list take a fixed height instead.
  layout?: "fill" | "inline";
}

type PricingMode = "inherit" | "flat" | "percent";

type ShapeKind = "polygon" | "circle";

interface ServiceArea {
  id: string;
  name: string;
  allows_pickup: boolean;
  allows_dropoff: boolean;
  active: boolean;
  shape_kind: ShapeKind;
  center_lat: number | null;
  center_lng: number | null;
  radius_m: number | null;
  pricing_mode: PricingMode;
  flat_fare: number | null;
  percent_adjust: number | null;
  // Pickups here pay no passenger booking fee. Set by Vellon only (a guard
  // refuses a client write); shown, never edited, here.
  no_booking_fee?: boolean | null;
  area_geojson: {
    type: "MultiPolygon";
    coordinates: number[][][][]; // [polygon][ring][vertex][lng,lat]
  } | null;
}

interface CompanyCity {
  service_city: string | null;
  service_city_lat: number | null;
  service_city_lng: number | null;
}

interface Impact {
  total: number;
  pickup_refused: number;
  dropoff_refused: number;
}

// The editor's own map opens wide and is immediately reframed — on the areas if
// any exist, on the company's city otherwise (see src/lib/serviceAreaFraming).
// The hardcoded Annapolis Valley centre that used to be here is deleted along
// with every other copy of it.

// Google Maps needs real hex, so these are not theme variables. Every active
// area is the brand blue; a drop-off-only area (a destination, not somewhere a
// ride can start) is told apart by a DASHED outline and a fainter fill, not by
// a second colour (Victor 2026-10-26 — it was purple). Inactive areas are grey.
const AREA_COLOR = "#3D6BF5";

function colorFor(a: Pick<ServiceArea, "active">) {
  return a.active ? AREA_COLOR : "#8A8C91";
}

function isDashed(a: Pick<ServiceArea, "allows_pickup" | "active">) {
  return a.active && !a.allows_pickup;
}

function fillOpacityFor(a: Pick<ServiceArea, "allows_pickup" | "active">) {
  if (!a.active) return 0.08;
  return a.allows_pickup ? 0.18 : 0.08;
}

// Neither google.maps.Polygon nor Circle can dash its own stroke. A dashed
// area hides its stroke and gets a Polyline of dash symbols along each ring.
function ringsOf(shape: google.maps.Polygon[] | google.maps.Circle): google.maps.LatLng[][] {
  if (Array.isArray(shape)) {
    return shape.map(poly => {
      const pts = poly.getPath().getArray();
      return pts.length ? [...pts, pts[0]] : [];
    });
  }
  const center = shape.getCenter();
  if (!center) return [];
  const r = shape.getRadius();
  const ring: google.maps.LatLng[] = [];
  for (let i = 0; i <= 72; i++) {
    ring.push(google.maps.geometry.spherical.computeOffset(center, r, (i * 360) / 72));
  }
  return [ring];
}

/** GeoJSON MultiPolygon -> the LatLng rings the Maps API draws. */
function geoJsonToPaths(
  gj: ServiceArea["area_geojson"],
): google.maps.LatLngLiteral[][] {
  if (!gj) return [];
  const paths: google.maps.LatLngLiteral[][] = [];
  for (const polygon of gj.coordinates) {
    for (const ring of polygon) {
      paths.push(ring.map(([lng, lat]) => ({ lat, lng })));
    }
  }
  return paths;
}

/** Ring -> EWKT, the format the base table accepts on write (verified through
 *  PostgREST 2026-09-17). PostGIS wants the ring closed; neither a hand-drawn
 *  draft nor an edited Polygon path ever repeats the first vertex. */
function ringToEwkt(path: google.maps.LatLngLiteral[]): string {
  const pts = path.map(p => `${p.lng} ${p.lat}`);
  if (pts.length && pts[0] !== pts[pts.length - 1]) pts.push(pts[0]);
  // i18n-ok — EWKT, a wire format PostGIS parses. Not copy.
  return `SRID=4326;MULTIPOLYGON(((${pts.join(",")})))`;
}

const toLiterals = (path: google.maps.LatLng[]): google.maps.LatLngLiteral[] =>
  path.map(p => ({ lat: p.lat(), lng: p.lng() }));

export default function ServiceAreasSection({ companyId, layout = "fill" }: Props) {
  const { t } = useTranslation();
  const { theme } = useTheme();
  // Read at map creation, which waits on Google's script.
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [areas, setAreas] = useState<ServiceArea[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [impact, setImpact] = useState<Impact | null>(null);
  const [impactBlocked, setImpactBlocked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawMode, setDrawMode] = useState<ShapeKind | null>(null);
  const [city, setCity] = useState<CompanyCity | null>(null);
  const cityInputRef = useRef<HTMLInputElement | null>(null);
  const [draftCount, setDraftCount] = useState(0);

  const mapDivRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  useEffect(() => {
    mapRef.current?.setOptions({ styles: mapStyle(theme) });
  }, [theme]);
  // Drawing mode is read inside a map-click listener registered once, so it has
  // to come from a ref — a captured state value would be whatever it was at
  // mount forever. Same stale-closure trap as the RN timers.
  const drawModeRef = useRef<ShapeKind | null>(null);
  const draftRef = useRef<google.maps.LatLngLiteral[]>([]);
  const draftPolyRef = useRef<google.maps.Polygon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // id -> the drawn overlay, so selection/colour/removal don't re-render the map
  const shapesRef = useRef<
    Map<string, google.maps.Polygon[] | google.maps.Circle>
  >(new Map());
  // id -> the dashed outline drawn over a drop-off-only area (see ringsOf)
  const dashesRef = useRef<Map<string, google.maps.Polyline[]>>(new Map());
  // Edit listeners are created once per draw; this lets them read the
  // current areas and selection rather than the ones they closed over.
  const latestRef = useRef<{ areas: ServiceArea[]; selectedId: string | null }>({ areas: [], selectedId: null });
  latestRef.current = { areas, selectedId };
  const selectedIdRef = useRef<string | null>(null);
  const geometryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selected = areas.find(a => a.id === selectedId) ?? null;

  // ── data ────────────────────────────────────────────────────────────────

  const fetchAreas = useCallback(async () => {
    const { data, error } = await supabase
      .from("service_areas_geo")
      .select(
        "id, name, allows_pickup, allows_dropoff, active, shape_kind, center_lat, center_lng, radius_m, pricing_mode, flat_fare, percent_adjust, no_booking_fee, area_geojson",
      )
      .eq("company_id", companyId)
      .order("created_at", { ascending: true });

    if (error) {
      setError(error.message);
      setAreas([]);
    } else {
      setAreas((data ?? []) as ServiceArea[]);
    }
    setLoading(false);
  }, [companyId]);

  const fetchCity = useCallback(async () => {
    const { data } = await supabase
      .from("companies")
      .select("service_city, service_city_lat, service_city_lng")
      .eq("id", companyId)
      .maybeSingle();
    if (data) setCity(data as CompanyCity);
  }, [companyId]);

  const fetchImpact = useCallback(async () => {
    const { data, error } = await supabase.rpc("service_area_impact", {
      p_company_id: companyId,
      p_limit: 200,
    });
    if (error) {
      // A transient failure is a missing readout, not a broken editor. But
      // insufficient_privilege is NOT transient — it means this session's
      // company (from the JWT, via get_my_company_id()) is not the company this
      // page is editing, and the readout would otherwise just never appear with
      // no explanation. That is the single number keeping an owner from
      // quietly losing fares, so its absence has to be visible.
      if (error.code === "42501" || /not permitted/i.test(error.message)) {
        setImpact(null);
        setImpactBlocked(true);
      }
      return;
    }
    setImpactBlocked(false);
    if (Array.isArray(data) && data[0]) setImpact(data[0] as Impact);
  }, [companyId]);

  useEffect(() => {
    fetchAreas();
    fetchImpact();
    fetchCity();
  }, [fetchAreas, fetchImpact, fetchCity]);

  // ── map ─────────────────────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;

    loadGoogleMaps()
      .then(() => {
        if (cancelled || !mapDivRef.current || mapRef.current) return;

        mapRef.current = new google.maps.Map(mapDivRef.current, {
          center: NEUTRAL_CENTER,
          zoom: NEUTRAL_ZOOM,
          styles: mapStyle(themeRef.current),
          disableDefaultUI: true,
          zoomControl: true,
          clickableIcons: false,
        });

        // Drawing, by hand. One click listener, dispatching on the mode ref.
        mapRef.current.addListener("click", (e: google.maps.MapMouseEvent) => {
          const mode = drawModeRef.current;
          const ll = e.latLng;
          if (!mode || !ll) return;

          if (mode === "circle") {
            // One click is the whole interaction: drop a default circle, then let
            // them drag it to size. Asking for a centre AND a radius before
            // anything exists is the fiddly version this replaces.
            createArea({
              kind: "circle",
              center: { lat: ll.lat(), lng: ll.lng() },
              radiusM: defaultCircleMetres(),
            });
            return;
          }

          draftRef.current = [...draftRef.current, { lat: ll.lat(), lng: ll.lng() }];
          setDraftCount(draftRef.current.length);
          renderDraft();
        });

        // Double-click closes the ring, the way every map editor behaves. The
        // Finish button does the same thing for anyone who doesn't try it.
        mapRef.current.addListener("dblclick", () => {
          if (drawModeRef.current === "polygon") finishPolygon();
        });

        // Same framing the dispatch map uses, so the editor opens where the
        // company works rather than wherever the last constant pointed.
        fetchCompanyFrame(companyId)
          .then(frame => { if (mapRef.current) applyFrame(mapRef.current, frame); })
          .catch(() => { /* neutral view already showing */ });

        // City picker. `(cities)` restricts predictions to localities, so an
        // owner cannot accidentally set their company's map to a coffee shop.
        // Geocoded ONCE here and stored — the answer never changes, and doing
        // it at read time would be a billed Places call per dispatcher per
        // page load.
        if (cityInputRef.current) {
          const cityAc = new google.maps.places.Autocomplete(cityInputRef.current, {
            types: ["(cities)"],
            componentRestrictions: { country: homeCountry() },
            fields: ["geometry", "formatted_address", "name"],
          });
          cityAc.addListener("place_changed", async () => {
            const place = cityAc.getPlace();
            const loc = place?.geometry?.location;
            if (!loc) return;
            // The VIEWPORT is the reason a city beats a dropped pin: it frames
            // the whole city at the right zoom instead of guessing a span.
            const vp = place.geometry?.viewport;
            const ne = vp?.getNorthEast();
            const sw = vp?.getSouthWest();
            await supabase
              .from("companies")
              .update({
                service_city: place.formatted_address ?? place.name ?? null,
                service_city_lat: loc.lat(),
                service_city_lng: loc.lng(),
                service_city_north: ne?.lat() ?? null,
                service_city_south: sw?.lat() ?? null,
                service_city_east: ne?.lng() ?? null,
                service_city_west: sw?.lng() ?? null,
              })
              .eq("id", companyId);
            fetchCity();
            if (!areas.length && mapRef.current) {
              if (vp) mapRef.current.fitBounds(vp, 48);
              else { mapRef.current.setCenter(loc); mapRef.current.setZoom(11); }
            }
          });
        }

        // Place search: the fast path to a destination area. Picking a result
        // recentres and drops a default circle the owner can then drag.
        if (searchInputRef.current) {
          const ac = new google.maps.places.Autocomplete(searchInputRef.current, {
            componentRestrictions: { country: searchCountries() },
            fields: ["geometry", "name"],
          });
          ac.bindTo("bounds", mapRef.current);
          ac.addListener("place_changed", () => {
            const place = ac.getPlace();
            const loc = place?.geometry?.location;
            if (!loc || !mapRef.current) return;
            mapRef.current.setCenter(loc);
            mapRef.current.setZoom(13);
            createArea({
              kind: "circle",
              center: { lat: loc.lat(), lng: loc.lng() },
              radiusM: defaultCircleMetres(),
              name: place.name ?? undefined,
              // A searched place is almost always a DESTINATION (the airport,
              // the hospital in the next town), not somewhere they park cars.
              // Defaulting pickup on would quietly widen their pickup area to
              // wherever they last searched.
              allowsPickup: false,
            });
            if (searchInputRef.current) searchInputRef.current.value = "";
          });
        }
      })
      .catch(() => {
        if (!cancelled) setError(t("serviceAreas.mapsFailed"));
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mirror the toolbar into the ref the click listener reads, and make the
  // cursor say what a click will do.
  useEffect(() => {
    drawModeRef.current = drawMode;
    mapRef.current?.setOptions({
      draggableCursor: drawMode ? "crosshair" : null,
      // A stray double-click while drawing must close the ring, not zoom.
      disableDoubleClickZoom: drawMode === "polygon",
    });
    if (!drawMode) clearDraft();
  }, [drawMode]);

  // Overlays are rebuilt only when the GEOMETRY changes — not on every row
  // change. Ticking "pick up here" used to refetch, replace the areas array,
  // and destroy/recreate every shape, which throws away the editable handles on
  // the circle the owner is in the middle of dragging. Colour and weight are a
  // separate, cheap restyle below.
  const geomKey = areas
    .map(a =>
      [a.id, a.shape_kind, a.center_lat, a.center_lng, a.radius_m,
       a.area_geojson ? JSON.stringify(a.area_geojson).length : 0].join(":"),
    )
    .join("|");

  useEffect(() => {
    if (!mapRef.current) return;
    const map = mapRef.current;

    shapesRef.current.forEach(shape => {
      if (Array.isArray(shape)) shape.forEach(p => p.setMap(null));
      else shape.setMap(null);
    });
    shapesRef.current.clear();
    dashesRef.current.forEach(lines => lines.forEach(l => l.setMap(null)));
    dashesRef.current.clear();

    const bounds = new google.maps.LatLngBounds();
    let any = false;

    for (const a of areas) {
      const color = colorFor(a);
      const opts = {
        map,
        fillColor: color,
        fillOpacity: fillOpacityFor(a),
        strokeColor: color,
        strokeOpacity: isDashed(a) ? 0 : 1,
        strokeWeight: a.id === selectedId ? 3 : 2,
        clickable: true,
      };

      if (a.shape_kind === "circle" && a.center_lat != null && a.center_lng != null) {
        const circle = new google.maps.Circle({
          ...opts,
          center: { lat: a.center_lat, lng: a.center_lng },
          radius: Number(a.radius_m ?? 0),
          editable: a.id === selectedId,
          draggable: a.id === selectedId,
        });
        circle.addListener("click", () => setSelectedId(a.id));
        if (a.id === selectedId) {
          circle.addListener("radius_changed", () => { persistCircle(a.id, circle); syncDash(a.id); });
          circle.addListener("center_changed", () => { persistCircle(a.id, circle); syncDash(a.id); });
        }
        shapesRef.current.set(a.id, circle);
        syncDash(a.id, a);
        const b = circle.getBounds();
        if (b) { bounds.union(b); any = true; }
      } else {
        const polys = geoJsonToPaths(a.area_geojson).map(path => {
          const poly = new google.maps.Polygon({
            ...opts,
            paths: path,
            editable: a.id === selectedId,
          });
          poly.addListener("click", () => setSelectedId(a.id));
          if (a.id === selectedId) {
            const push = () => { persistPolygon(a.id, poly); syncDash(a.id); };
            poly.getPath().addListener("set_at", push);
            poly.getPath().addListener("insert_at", push);
            poly.getPath().addListener("remove_at", push);
          }
          path.forEach(p => { bounds.extend(p); any = true; });
          return poly;
        });
        shapesRef.current.set(a.id, polys);
        syncDash(a.id, a);
      }
    }

    // THE framing rule (plan §2): the areas are the map's extent. Only fall
    // back to a constant when there is nothing at all to frame.
    if (any && selectedIdRef.current === null) {
      map.fitBounds(bounds, 48);
    }
    selectedIdRef.current = selectedId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geomKey, selectedId]);

  // Restyle in place: active/pickup flags change colour and opacity, and none
  // of that needs the overlay torn down.
  useEffect(() => {
    for (const a of areas) {
      const shape = shapesRef.current.get(a.id);
      if (!shape) continue;
      const style = {
        fillColor: colorFor(a),
        strokeColor: colorFor(a),
        fillOpacity: fillOpacityFor(a),
        strokeOpacity: isDashed(a) ? 0 : 1,
        strokeWeight: a.id === selectedId ? 3 : 2,
      };
      if (Array.isArray(shape)) shape.forEach(poly => poly.setOptions(style));
      else shape.setOptions(style);
      syncDash(a.id, a);
    }
  }, [areas, selectedId]);

  // Redraws (or removes) the dashed outline of one area from its overlay's
  // CURRENT geometry, so it follows a vertex drag or a radius change live.
  // `area` is passed when the caller has it; an edit listener looks it up.
  function syncDash(id: string, area?: ServiceArea) {
    dashesRef.current.get(id)?.forEach(l => l.setMap(null));
    dashesRef.current.delete(id);
    const a = area ?? latestRef.current.areas.find(x => x.id === id);
    const shape = shapesRef.current.get(id);
    if (!a || !shape || !isDashed(a) || !mapRef.current) return;
    const weight = a.id === latestRef.current.selectedId ? 3 : 2;
    const lines = ringsOf(shape).map(path => new google.maps.Polyline({
      map: mapRef.current!,
      path,
      clickable: false,
      strokeOpacity: 0,
      icons: [{
        icon: { path: "M 0,-1 0,1", strokeOpacity: 1, strokeColor: AREA_COLOR, scale: weight },
        offset: "0",
        repeat: "12px",
      }],
    }));
    dashesRef.current.set(id, lines);
  }

  // ── draft polygon ───────────────────────────────────────────────────────

  function renderDraft() {
    if (!mapRef.current) return;
    const path = draftRef.current;
    if (!draftPolyRef.current) {
      draftPolyRef.current = new google.maps.Polygon({
        map: mapRef.current,
        fillColor: AREA_COLOR,
        fillOpacity: 0.12,
        strokeColor: AREA_COLOR,
        strokeWeight: 2,
        clickable: false,
      });
    }
    draftPolyRef.current.setPath(path);
  }

  function clearDraft() {
    draftRef.current = [];
    setDraftCount(0);
    draftPolyRef.current?.setMap(null);
    draftPolyRef.current = null;
  }

  function finishPolygon() {
    const path = draftRef.current;
    // Two points is a line, not an area. Silently ignoring is right here: the
    // user is mid-gesture, and an error toast for "keep clicking" is noise.
    if (path.length < 3) return;
    clearDraft();
    createArea({ kind: "polygon", path });
  }

  // ── writes ──────────────────────────────────────────────────────────────

  async function createArea(spec: {
    kind: ShapeKind;
    path?: google.maps.LatLngLiteral[];
    center?: google.maps.LatLngLiteral;
    radiusM?: number;
    name?: string;
    allowsPickup?: boolean;
  }) {
    setDrawMode(null);
    setSaving(true);
    setError(null);

    const row: Record<string, unknown> = {
      company_id: companyId,
      // Translated deliberately, unlike the guest-passenger default in
      // DashboardPage (see the comment there). This value is also written to a
      // row, but it is the dispatcher's own label for their own area, shown to
      // them immediately in an editable field and renamed on the spot; nothing
      // matches on it and nobody else ever reads it. The line to watch is
      // whether a stored string is a SENTINEL other code or other people
      // depend on — this one is not.
      name: spec.name ?? (spec.kind === "circle" ? t("serviceAreas.newArea") : t("serviceAreas.newServiceArea")),
      shape_kind: spec.kind,
      allows_pickup: spec.allowsPickup ?? true,
      allows_dropoff: true,
    };

    if (spec.kind === "circle") {
      row.center_lat = spec.center!.lat;
      row.center_lng = spec.center!.lng;
      row.radius_m = spec.radiusM;
      // No `area` sent. The BEFORE INSERT trigger generates it from
      // centre+radius, and NOT NULL is checked AFTER before-triggers run
      // (verified live 2026-09-17). Sending a placeholder polygon would be a
      // second, wrong description of the same shape for the instant before the
      // trigger overwrote it.
    } else {
      row.area = ringToEwkt(spec.path!);
    }

    const { data, error } = await supabase
      .from("service_areas")
      .insert(row)
      .select("id")
      .maybeSingle();

    setSaving(false);
    if (error) { setError(error.message); return; }
    await fetchAreas();
    await fetchImpact();
    if (data?.id) setSelectedId(data.id);
  }

  async function patch(id: string, fields: Record<string, unknown>) {
    setSaving(true);
    setError(null);
    const { error } = await supabase
      .from("service_areas")
      .update(fields)
      .eq("id", id);
    setSaving(false);
    if (error) { setError(error.message); return; }
    await fetchAreas();
    await fetchImpact();
  }

  // Geometry edits fire continuously while a vertex or radius is being dragged.
  // Persisting each one would be a round trip per mouse-move, and every reply
  // rebuilds the overlays — which would yank the shape out from under the hand
  // dragging it. Settle first, then write once.
  function persistGeometryDebounced(id: string, fields: () => Record<string, unknown>) {
    if (geometryTimer.current) clearTimeout(geometryTimer.current);
    geometryTimer.current = setTimeout(() => patch(id, fields()), 700);
  }

  function persistCircle(id: string, circle: google.maps.Circle) {
    persistGeometryDebounced(id, () => {
      const c = circle.getCenter()!;
      return {
        center_lat: c.lat(),
        center_lng: c.lng(),
        radius_m: Math.round(circle.getRadius()),
        // area is regenerated by the trigger; nothing to send.
        shape_kind: "circle",
      };
    });
  }

  function persistPolygon(id: string, poly: google.maps.Polygon) {
    persistGeometryDebounced(id, () => ({
      shape_kind: "polygon",
      area: ringToEwkt(toLiterals(poly.getPath().getArray())),
    }));
  }

  async function removeArea(id: string) {
    if (!confirm(t("serviceAreas.confirmDelete"))) return;
    setSaving(true);
    const { error } = await supabase.from("service_areas").delete().eq("id", id);
    setSaving(false);
    if (error) { setError(error.message); return; }
    if (selectedId === id) setSelectedId(null);
    await fetchAreas();
    await fetchImpact();
  }

  // ── the "this refuses everything" guard (plan §5) ───────────────────────
  //
  // The database fails open per-end, so this state is not an outage — but it is
  // never what the owner meant, and silently papering over it is how they find
  // out from a passenger instead of from us.
  const activeAreas = areas.filter(a => a.active);
  const noPickupArea = activeAreas.length > 0 && !activeAreas.some(a => a.allows_pickup);
  const noDropoffArea = activeAreas.length > 0 && !activeAreas.some(a => a.allows_dropoff);

  return (
    <div className={`sa-root${layout === "inline" ? " sa-inline" : ""}`}>
      <style>{`
        .sa-map { width: 100%; height: 420px; border-radius: 12px; overflow: hidden; border: 1px solid var(--c-border); background: var(--c-bg); }
        .sa-city { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; flex-wrap: wrap; }
        .sa-city-label { font-size: 12px; color: var(--c-text-2); font-weight: 600; }
        .sa-toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
        .sa-btn { height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--c-border); background: var(--c-surface); color: var(--c-text); font-size: 13px; font-weight: 500; cursor: pointer; font-family: system-ui, sans-serif; }
        .sa-btn:hover { background: var(--c-hover-strong); }
        .sa-btn.active { background: var(--c-surface-sel); border-color: var(--c-brand); color: var(--c-brand); }
        .sa-search { flex: 1; min-width: 200px; height: 34px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--c-border); background: var(--c-input); color: var(--c-text); font-size: 13px; font-family: system-ui, sans-serif; }
        .sa-grid { display: grid; grid-template-columns: 1fr 300px; gap: 14px; align-items: start; }
        @media (max-width: 900px) { .sa-grid { grid-template-columns: 1fr; } }
        .sa-card { background: var(--c-surface); border: 1px solid var(--c-border-subtle); border-radius: 10px; padding: 12px; }
        .sa-card + .sa-card { margin-top: 8px; }
        .sa-card.selected { border-color: var(--c-brand); }
        .sa-name { width: 100%; background: transparent; border: none; color: var(--c-text); font-size: 13px; font-weight: 600; font-family: system-ui, sans-serif; padding: 0; }
        .sa-name:focus { outline: none; border-bottom: 1px solid var(--c-border-strong); }
        .sa-meta { font-size: 11px; color: var(--c-text-2); margin-top: 2px; }
        .sa-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--c-text-2); margin-top: 8px; cursor: pointer; }
        .sa-del { background: none; border: none; color: var(--c-text-2); font-size: 11px; cursor: pointer; padding: 0; margin-top: 8px; }
        .sa-del:hover { color: var(--c-red); }
        .sa-impact { border-radius: 10px; padding: 12px; font-size: 12px; line-height: 1.5; margin-bottom: 10px; }
        .sa-impact.ok { background: var(--c-surface-alt); border: 1px solid var(--c-border); color: var(--c-green); }
        .sa-impact.warn { background: var(--c-surface-sel); border: 1px solid var(--c-brand); color: var(--c-brand); }
        .sa-warn { background: var(--c-surface-alt); border: 1px solid var(--c-border); color: var(--c-red); border-radius: 10px; padding: 10px 12px; font-size: 12px; margin-bottom: 10px; }
        .sa-empty { color: var(--c-text-2); font-size: 12px; padding: 8px 0; }
        .sa-list { min-width: 0; }

        /* Tall mode. Paired with .st-content-fill in SettingsPage: the root
           claims the leftover height, the grid claims what the header,
           warnings and toolbar leave behind, and the map stretches into it.
           Only the area list scrolls — a company with thirty areas shouldn't
           have to scroll the map off the screen to reach the last one.
           Same 900px breakpoint the grid already collapses at; below it the
           two stack and a fixed-height map with normal page scroll is right.
           min-height:0 on every link in the chain, or flex children refuse to
           shrink below their content and the whole column overflows instead. */
        @media (min-width: 901px) {
          .sa-root:not(.sa-inline) { flex: 1; min-height: 0; display: flex; flex-direction: column; }
          .sa-root:not(.sa-inline) .sa-grid { flex: 1; min-height: 0; align-items: stretch; }
          .sa-root:not(.sa-inline) .sa-map { height: 100%; min-height: 320px; }
          .sa-list { overflow-y: auto; min-height: 0; padding-right: 4px; }
          .sa-list::-webkit-scrollbar { width: 4px; }
          .sa-list::-webkit-scrollbar-thumb { background: var(--c-hover-strong); border-radius: 2px; }
          /* Inline (bottom of Pricing): a fixed band, the list scrolling inside
             it, so the page scrolls normally around it. */
          .sa-inline .sa-grid { align-items: stretch; }
          .sa-inline .sa-map { height: 520px; }
          .sa-inline .sa-list { max-height: 520px; }
        }
        .sa-inline { margin-top: 28px; }
        .sa-price { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--c-border-subtle); }
        .sa-price-row { display: flex; gap: 6px; align-items: center; }
        .sa-price-label { font-size: 12px; color: var(--c-text-2); font-weight: 600; margin-right: auto; }
        .sa-select { height: 28px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--c-border); background: var(--c-input); color: var(--c-text); font-size: 12px; font-family: system-ui, sans-serif; }
        .sa-amount { display: flex; align-items: center; gap: 4px; margin-top: 6px; }
        .sa-amount input { width: 90px; height: 28px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--c-border); background: var(--c-input); color: var(--c-text); font-size: 12px; font-family: system-ui, sans-serif; }
        .sa-amount span { font-size: 12px; color: var(--c-text-2); }
        .sa-hint { font-size: 11px; color: var(--c-text-2); margin-top: 6px; line-height: 1.45; }
        .sa-hint.err { color: var(--c-red); }
      `}</style>

      <div className="st-header">
        <div>
          <div className="st-title">{t("settings.sections.serviceAreas")}</div>
          <div className="st-subtitle">{t("serviceAreas.subtitle")}</div>
        </div>
      </div>

      {areas.length === 0 && !loading && (
        <div className="sa-impact ok">
          <Trans i18nKey="serviceAreas.noneDrawn" components={{ s: <strong /> }} />
        </div>
      )}

      {noPickupArea && (
        <div className="sa-warn">
          <Trans i18nKey="serviceAreas.noPickupArea" components={{ s: <strong /> }} />
        </div>
      )}
      {noDropoffArea && (
        <div className="sa-warn">
          <Trans i18nKey="serviceAreas.noDropoffArea" components={{ s: <strong /> }} />
        </div>
      )}

      {impact && impact.total > 0 && (impact.pickup_refused > 0 || impact.dropoff_refused > 0) && (
        <div className="sa-impact warn">
          {/* One sentence, one key, with the three numbers interpolated: the
              clause order differs in French, so splitting it around the <strong>
              tags would bake English word order into the component. */}
          <Trans
            i18nKey="serviceAreas.impactRefused"
            values={{
              total: impact.total,
              pickup: impact.pickup_refused,
              dropoff: impact.dropoff_refused,
            }}
            components={{ s: <strong /> }}
          />
        </div>
      )}
      {impact && impact.total > 0 && impact.pickup_refused === 0 && impact.dropoff_refused === 0 && areas.length > 0 && (
        <div className="sa-impact ok">
          {t("serviceAreas.impactCoversAll", { count: impact.total })}
        </div>
      )}

      {impactBlocked && (
        <div className="sa-warn">{t("serviceAreas.impactBlocked")}</div>
      )}

      {error && <div className="sa-warn">{error}</div>}

      <div className="sa-city">
        <span className="sa-city-label">{t("serviceAreas.yourCity")}</span>
        <input
          ref={cityInputRef}
          className="sa-search"
          defaultValue={city?.service_city ?? ""}
          placeholder={t("serviceAreas.cityPlaceholder")}
        />
        <span className="sa-meta">
          {city?.service_city
            ? t("serviceAreas.cityFrames")
            : t("serviceAreas.cityUnset")}
        </span>
      </div>

      <div className="sa-toolbar">
        <button
          className={`sa-btn${drawMode === "polygon" ? " active" : ""}`}
          onClick={() => setDrawMode(drawMode === "polygon" ? null : "polygon")}
        >
          {drawMode === "polygon"
            ? draftCount === 0
              ? t("serviceAreas.clickToStart")
              : t("serviceAreas.pointsDrawn", { count: draftCount })
            : t("serviceAreas.drawArea")}
        </button>

        {drawMode === "polygon" && draftCount >= 3 && (
          <button className="sa-btn active" onClick={finishPolygon}>
            {t("serviceAreas.finishArea")}
          </button>
        )}
        {drawMode === "polygon" && draftCount > 0 && (
          <button className="sa-btn" onClick={clearDraft}>
            {t("common.clear")}
          </button>
        )}

        <button
          className={`sa-btn${drawMode === "circle" ? " active" : ""}`}
          onClick={() => setDrawMode(drawMode === "circle" ? null : "circle")}
        >
          {drawMode === "circle" ? t("serviceAreas.clickCentre") : t("serviceAreas.dropCircle")}
        </button>
        <input
          ref={searchInputRef}
          className="sa-search"
          placeholder={t("serviceAreas.destinationPlaceholder")}
        />
        {saving && <span className="sa-meta">{t("common.saving")}</span>}
      </div>

      <div className="sa-grid">
        <div ref={mapDivRef} className="sa-map" />

        <div className="sa-list">
          {loading && <div className="sa-empty">{t("common.loading")}</div>}
          {!loading && areas.length === 0 && (
            <div className="sa-empty">{t("serviceAreas.nothingDrawn")}</div>
          )}
          {areas.map(a => (
            <div
              key={a.id}
              className={`sa-card${a.id === selectedId ? " selected" : ""}`}
              onClick={() => setSelectedId(a.id)}
            >
              <input
                className="sa-name"
                defaultValue={a.name}
                onClick={e => e.stopPropagation()}
                onBlur={e => {
                  const v = e.target.value.trim();
                  if (v && v !== a.name) patch(a.id, { name: v });
                }}
              />
              <div className="sa-meta">
                {a.shape_kind === "circle"
                  ? t("serviceAreas.circleRadius", {
                      dist: distanceNumber(Number(a.radius_m ?? 0) / 1000),
                    })
                  : t("serviceAreas.drawnArea")}
                {a.pricing_mode === "flat" && a.flat_fare != null &&
                  ` · ${t("serviceAreas.metaFlat", { amount: Number(a.flat_fare).toFixed(2) })}`}
                {a.pricing_mode === "percent" && a.percent_adjust != null &&
                  ` · ${t("serviceAreas.metaPercent", { pct: signedPct(Number(a.percent_adjust)) })}`}
                {a.no_booking_fee && ` · ${t("serviceAreas.metaNoBookingFee")}`}
                {!a.active && ` · ${t("common.inactiveLower")}`}
              </div>

              <label className="sa-check" onClick={e => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={a.allows_pickup}
                  onChange={e => patch(a.id, { allows_pickup: e.target.checked })}
                />
                {t("serviceAreas.pickUpHere")}
              </label>
              <label className="sa-check" onClick={e => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={a.allows_dropoff}
                  onChange={e => patch(a.id, { allows_dropoff: e.target.checked })}
                />
                {t("serviceAreas.dropOffHere")}
              </label>
              <label className="sa-check" onClick={e => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={a.active}
                  onChange={e => patch(a.id, { active: e.target.checked })}
                />
                {t("common.active")}
              </label>

              <AreaPrice
                key={`${a.pricing_mode}:${a.flat_fare}:${a.percent_adjust}`}
                area={a}
                companyId={companyId}
                city={city}
                expanded={a.id === selectedId}
                onSave={fields => patch(a.id, fields)}
              />

              <button
                className="sa-del"
                onClick={e => { e.stopPropagation(); removeArea(a.id); }}
              >
                {t("common.delete")}
              </button>
            </div>
          ))}
          {selected && (
            <div className="sa-meta" style={{ marginTop: 10 }}>
              {t("serviceAreas.reshapeHint")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Per-area price (plan §10) ─────────────────────────────────────────────

function signedPct(n: number): string {
  return `${n > 0 ? "+" : ""}${n}`;
}

/** Roughly the middle of an area: a circle's centre, or the middle of a drawn
 *  area's bounding box. Only used to show a comparison fare. */
function areaMiddle(a: ServiceArea): google.maps.LatLngLiteral | null {
  if (a.shape_kind === "circle" && a.center_lat != null && a.center_lng != null) {
    return { lat: a.center_lat, lng: a.center_lng };
  }
  const pts = geoJsonToPaths(a.area_geojson).flat();
  if (!pts.length) return null;
  const lats = pts.map(p => p.lat), lngs = pts.map(p => p.lng);
  return {
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
  };
}

// The standard fare from the company's city to an area, as a sanity check
// beside a fixed price (a $15 airport fare typed for $150 should look wrong).
// Priced by price_trip, never by a formula here, with the CITY passed as both
// ends so no area applies: that is the plain company formula over the real
// drive. One Distance Matrix element per area per page load, and only for the
// selected card.
const standardFareCache = new Map<string, number | null>();

async function standardFareFrom(
  companyId: string, city: CompanyCity, to: google.maps.LatLngLiteral,
): Promise<number | null> {
  const key = `${city.service_city_lat},${city.service_city_lng}>${to.lat},${to.lng}`;
  if (standardFareCache.has(key)) return standardFareCache.get(key)!;
  const from = { lat: city.service_city_lat!, lng: city.service_city_lng! };
  const metres = await new Promise<number | null>(resolve => {
    new google.maps.DistanceMatrixService().getDistanceMatrix(
      { origins: [from], destinations: [to], travelMode: google.maps.TravelMode.DRIVING },
      (res, status) => {
        const el = res?.rows[0]?.elements[0];
        resolve(status === "OK" && el?.status === "OK" ? el.distance.value : null);
      },
    );
  });
  let fare: number | null = null;
  if (metres != null) {
    const { data, error } = await supabase.rpc("price_trip", {
      p_company_id: companyId,
      p_pickup_lat: from.lat, p_pickup_lng: from.lng,
      p_dropoff_lat: from.lat, p_dropoff_lng: from.lng,
      p_metres: metres,
    });
    if (!error && data) fare = Number((data as { unclassed_fare: number }).unclassed_fare);
  }
  standardFareCache.set(key, fare);
  return fare;
}

function AreaPrice({
  area, companyId, city, expanded, onSave,
}: {
  area: ServiceArea;
  companyId: string;
  city: CompanyCity | null;
  expanded: boolean;
  onSave: (fields: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const saved = area.pricing_mode;
  const savedValue =
    saved === "flat" ? area.flat_fare : saved === "percent" ? area.percent_adjust : null;

  // The mode and amount are written together or not at all: the database
  // refuses a fixed price with no amount. So choosing "Fixed price" only
  // changes this draft; the row changes when a valid amount is entered.
  const [mode, setMode] = useState<PricingMode>(saved);
  const [value, setValue] = useState(savedValue != null ? String(savedValue) : "");
  const [invalid, setInvalid] = useState(false);
  const [standard, setStandard] = useState<number | null>(null);

  // No effect syncing the draft back to the saved row: the parent keys this
  // component on the saved price, so a save (or someone else's) remounts it.

  const showCompare = expanded && mode === "flat" && city?.service_city_lat != null && city.service_city_lng != null;
  const middle = areaMiddle(area);
  const middleKey = middle ? `${middle.lat},${middle.lng}` : null;
  useEffect(() => {
    if (!showCompare || !middleKey || !city || !(window as { google?: unknown }).google) return;
    const [lat, lng] = middleKey.split(",").map(Number);
    let cancelled = false;
    standardFareFrom(companyId, city, { lat, lng }).then(f => { if (!cancelled) setStandard(f); });
    return () => { cancelled = true; };
  }, [showCompare, middleKey, companyId, city]);

  async function commit(nextMode: PricingMode, raw: string) {
    if (nextMode === "inherit") {
      if (saved !== "inherit") {
        await onSave({ pricing_mode: "inherit", flat_fare: null, percent_adjust: null });
      }
      return;
    }
    if (raw.trim() === "") { setInvalid(false); return; }   // still choosing
    const n = Number(raw);
    const ok = nextMode === "flat"
      ? Number.isFinite(n) && n > 0
      : Number.isFinite(n) && n > -100 && n <= 300;
    setInvalid(!ok);
    if (!ok) return;
    const rounded = Math.round(n * 100) / 100;
    if (nextMode === saved && rounded === Number(savedValue)) return;
    await onSave(nextMode === "flat"
      ? { pricing_mode: "flat", flat_fare: rounded, percent_adjust: null }
      : { pricing_mode: "percent", percent_adjust: rounded, flat_fare: null });
  }

  return (
    <div className="sa-price" onClick={e => e.stopPropagation()}>
      <div className="sa-price-row">
        <span className="sa-price-label">{t("serviceAreas.priceLabel")}</span>
        <select
          className="sa-select"
          value={mode}
          onChange={e => {
            const next = e.target.value as PricingMode;
            setMode(next);
            setValue(next === saved && savedValue != null ? String(savedValue) : "");
            setInvalid(false);
            if (next === "inherit") commit("inherit", "");
          }}
        >
          <option value="inherit">{t("serviceAreas.priceStandard")}</option>
          <option value="flat">{t("serviceAreas.priceFlat")}</option>
          <option value="percent">{t("serviceAreas.pricePercent")}</option>
        </select>
      </div>

      {mode !== "inherit" && (
        <>
          <div className="sa-amount">
            {mode === "flat" && <span>{currencySymbol()}</span>}
            <input
              type="number"
              step="any"
              min={mode === "flat" ? "0" : "-99"}
              max={mode === "percent" ? "300" : undefined}
              value={value}
              placeholder={mode === "flat" ? "0.00" : "0"}
              onChange={e => { setValue(e.target.value); setInvalid(false); }}
              onBlur={() => commit(mode, value)}
              onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
            />
            {mode === "percent" && <span>%</span>}
          </div>
          {invalid && (
            <div className="sa-hint err">
              {mode === "flat" ? t("serviceAreas.priceInvalidFlat") : t("serviceAreas.priceInvalidPercent")}
            </div>
          )}
          {!invalid && mode !== saved && (
            <div className="sa-hint">{t("serviceAreas.priceEnterValue")}</div>
          )}
          {expanded && (
            <div className="sa-hint">
              {mode === "flat" ? t("serviceAreas.priceFlatHint") : t("serviceAreas.pricePercentHint")}
            </div>
          )}
          {showCompare && standard != null && (
            <div className="sa-hint">
              {t("serviceAreas.priceStandardCompare", {
                city: city!.service_city ?? "",
                amount: standard.toFixed(2),
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
