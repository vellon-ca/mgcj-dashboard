import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { segment, navigate, VIEW_PATHS, type View } from "../lib/viewPath";
import { supabase } from "../lib/supabase";
import { driverPresence, isRideSilent, lastSeenLabel } from "../lib/presence";
import { passengerTotal, passengerTotalText } from "../lib/passengerTotal";
import { invokeFunction } from "../lib/invokeFunction";
import { logDispatchEvent } from "../lib/logDispatchEvent";
import { formatDriverNumber, formatRideRef, normalizeRideRef } from "../lib/numbering";
import {
  buildTrail,
  formatDuration,
  formatKm,
  positionAt,
  type ShiftSpan,
  type Trail,
  type TrailFix,
} from "../lib/trail";
import type { Ride, Driver, Profile, DriverInvite } from "../types";
import AnalyticsPage from "./AnalyticsPage";
import ReportsPage from "./ReportsPage";
import DiscountsPage from "./DiscountsPage";
import SettingsPage from "./SettingsPage";
import AnnouncementsPage from "./AnnouncementsPage";
import AccountsPage from "./AccountsPage";
import MessagesPage from "./MessagesPage";
import AiPage, { IconAi } from "./AiPage";

import i18next from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { fmtDateTime, fmtTime } from "../i18n/format";
import {
  dayStart,
  fromDateTimeLocal,
  startOfMonth,
  startOfToday,
  toDateTimeLocal,
  zonedDayISO,
} from "../lib/companyZone";
import {
  CANCEL_REASON_KEYS,
  FLAG_REASON_KEYS,
  FLAG_REASON_ORDER,
  noShowEvidence,
  REFUND_REASON_KEYS,
  rideStatusLabel as sharedRideStatusLabel,
  SETTLEMENT_ROUTE_KEYS,
} from "../lib/labels";
import { canOfferRefund, isDirectCharge, paidByCard, settlementFigures, settlementRouteOf } from "../lib/rideSettlement";
import RefundRideModal from "../components/RefundRideModal";
import AppLinkModal from "../components/AppLinkModal";
import DriverPicker from "../components/DriverPicker";
import DeliveryDetails from "../components/DeliveryDetails";
import BillingCardModal from "../components/BillingCardModal";
import { billingBtn } from "../lib/billingStyles";
import { CASH_PAUSED_CODE, cashNotice, pauseWarning, useCompanyCash, type BoardNotice } from "../lib/cashPause";
import { failingText, useFeeNotice, useVellonBilling, useRidePayback } from "../lib/vellonBilling";
import Icon from "../components/Icon";
import { driverOptionLabel } from "../lib/driverPickerText";
import { rankDrivers, type RankedDriver } from "../lib/driverRanking";
import { mapsScriptUrl } from "../lib/googleMaps";
import { priceTrip } from "../lib/priceTrip";
import { computePath, cutAt, loadStoredRoute, pickupLeg } from "../lib/rideRoute";
import {
  QUOTE_MARGIN_MS, QUOTE_REFRESH_MS, quotedFare, quotedSizeFare, requestFareQuote, sameTrip, type HeldFareQuote,
} from "../lib/fareQuote";
import {
  ITEM_SIZES, RIDE_DELIVERY_COLUMNS, courierErrorKey, type ItemSize, type RideDelivery,
} from "../lib/courier";
import { useTheme } from "../theme/ThemeContext";
import { mapStyle } from "../theme/tokens";
import { fetchCompanyFrame, applyFrame, NEUTRAL_CENTER, NEUTRAL_ZOOM, type CompanyFrame } from "../lib/serviceAreaFraming";
import PhoneInput, { usePhoneField } from "../components/PhoneInput";
import { formatPhoneDisplay } from "../lib/phone";
import { currencySymbol } from "../lib/companyMoney";

// Courier slice 8: off until deliveries can be billed to a business account.
const DISPATCH_BOOKS_DELIVERIES = false;

// CSS colour values (theme variables), handed to .db-status-badge as --dot.
// Never concatenate an alpha onto these: they are var() references, not hex,
// and a wash is exactly what the 2026-10-26 palette removed.
// in_progress was the brand orange and completed was green; now in_progress
// is green (moving, all well) and a finished ride is plain grey, so the board's
// colour is spent on the rides that still need attention.
const STATUS_COLORS: Record<string, string> = {
  pending: "var(--c-amber)",
  offered: "var(--c-amber)",
  assigned: "var(--c-blue)",
  driver_arriving: "var(--c-blue)",
  in_progress: "var(--c-green)",
  completed: "var(--c-text-3)",
  cancelled: "var(--c-red)",
  scheduled: "var(--c-purple)",
};
// STATUS_LABELS, FLAG_REASON_LABELS, CANCEL_REASON_LABELS,
// SETTLEMENT_ROUTE_LABELS, REFUND_REASON_LABELS and noShowEvidence() moved to
// src/lib/labels.ts when they became translation keys — every one of them was
// copy-pasted into AnalyticsPage (and some into ReportsPage) verbatim, and
// parallel key sets for one list is how a translation drifts in a language the
// editor cannot read. STATUS_COLORS stays: it is styling.
// Gates the Edit button in the ride-DETAIL modal, which only renders for a
// ride that is not in LIVE_STATUSES — so in practice this set decides for
// completed/cancelled only. in_progress was listed here but never reached it;
// it is dropped so the set doesn't imply a mid-ride ride is uneditable. It is
// not: edit-ride's DROPOFF_EDITABLE accepts in_progress, and dispatch enters
// that edit from the live-panel card below, not from here. The fields the
// server does refuse mid-ride (pickup, scheduled_at, and vehicle class by our
// own choice) are locked individually in the form.
const NON_EDITABLE_STATUSES = new Set(["completed", "cancelled"]);
// Live/active rides: clicking one opens the docked live panel (not the modal).
const LIVE_STATUSES = new Set([
  "pending",
  "offered",
  "assigned",
  "driver_arriving",
  "in_progress",
]);

// ── Attention panel ────────────────────────────────────────────────────────
// An aggregate "is anything wrong right now" view. Every item here ALSO has a
// surface on its own ride card (the flag badge, AssignmentHold) — that overlap
// is deliberate, not an oversight to clean up: a card badge only helps a
// dispatcher already looking at that card, and this answers the question
// without scanning the board.
//
// Sources are pure functions from state to AlertItem[], so adding one later is
// an entry in buildAlerts() rather than a rendering change. Clicking a row
// opens the ride — the panel is a way INTO the board, never a place to action
// things in isolation.
type AlertItem = {
  key: string;
  tier: "act_now" | "watch";
  source: "passenger_flag" | "assignment_hold" | "courier_hold";
  rideId: string;
  title: string;
  detail?: string;
  at: string;
};

// A flag needs dispatch only while the ride is still happening. The flag ROW is
// kept on a finished ride — it is the record of what happened, and Reports →
// Ride escalations reads it — but a completed trip is not something dispatch
// can act on, so it must leave the attention surfaces.
const TERMINAL_RIDE = new Set(["completed", "cancelled"]);

function isOpenFlag(r: any): boolean {
  return (
    !!r.passenger_flagged_at &&
    !r.passenger_flag_resolved_at &&
    !TERMINAL_RIDE.has(r.status)
  );
}

function buildAlerts(rides: any[]): AlertItem[] {
  const items: AlertItem[] = [];

  for (const r of rides) {
    // Stored, so it has history and an archive. Only dispatch clears it.
    if (isOpenFlag(r)) {
      const codes: string[] = [...(r.passenger_flag_reasons ?? [])].sort(
        (a, b) => FLAG_REASON_ORDER.indexOf(a) - FLAG_REASON_ORDER.indexOf(b),
      );
      items.push({
        key: `flag:${r.id}`,
        tier: "act_now",
        source: "passenger_flag",
        rideId: r.id,
        title: flagLabel(codes[0]),
        detail:
          codes.length > 1
            ? codes.slice(1).map(flagLabel).join(" · ")
            : (r.passenger_flag_note ?? undefined),
        at: r.passenger_flag_updated_at ?? r.passenger_flagged_at,
      });
    }

    // Derived, so it clears itself when the ride gets a driver or
    // expire-pending-rides cancels it at the 10-minute mark. No dismissal state
    // to keep, and deliberately no history.
    if (
      (r.status === "pending" || r.status === "offered") &&
      (r.assignment_hold_reason === "no_drivers" ||
        r.assignment_hold_reason === "all_declined")
    ) {
      items.push({
        key: `hold:${r.id}`,
        tier: "act_now",
        source: "assignment_hold",
        rideId: r.id,
        title:
          r.assignment_hold_reason === "no_drivers"
            ? i18next.t("attention.noDriversOnlineForRide")
            : i18next.t("attention.everyDriverDeclinedRide"),
        detail: r.pickup_address ?? undefined,
        at: r.created_at,
      });
    }

    // Courier slice 9: a delivery with no driver near its deadline. A
    // scheduled Standard one, 10 min before its 30-min pickup window ends; an
    // immediate one, 35 min in (expire-pending-rides cancels it at 45).
    // Re-evaluated on every 15 s refetch, so it appears without a row change.
    if (r.service_type === "delivery" && !r.driver_id && (r.status === "pending" || r.status === "scheduled")) {
      const nowMs = Date.now();
      if (r.scheduled_at && r.delivery_speed !== "priority") {
        const windowEnd = new Date(r.scheduled_at).getTime() + 30 * 60_000;
        if (nowMs >= windowEnd - 10 * 60_000) {
          items.push({
            key: `courier:${r.id}`,
            tier: "act_now",
            source: "courier_hold",
            rideId: r.id,
            title: i18next.t("attention.deliveryWindowEnding", {
              time: fmtTime(windowEnd, { hour: "numeric", minute: "2-digit" }),
            }),
            detail: r.pickup_address ?? undefined,
            at: r.scheduled_at,
          });
        }
      } else if (!r.scheduled_at && r.status === "pending" && nowMs - new Date(r.created_at).getTime() >= 35 * 60_000) {
        items.push({
          key: `courier:${r.id}`,
          tier: "act_now",
          source: "courier_hold",
          rideId: r.id,
          title: i18next.t("attention.deliveryWaitingLong"),
          detail: r.pickup_address ?? undefined,
          at: r.created_at,
        });
      }
    }
  }

  // Tier first, then newest — a flag raised a minute ago outranks a hold from
  // five minutes ago, but neither outranks the tier above it.
  const rank = { act_now: 0, watch: 1 };
  return items.sort(
    (a, b) =>
      rank[a.tier] - rank[b.tier] ||
      new Date(b.at).getTime() - new Date(a.at).getTime(),
  );
}

// Synthesised, not an audio file: no asset to bundle, nothing for the CSP to
// block, and no network fetch at the moment it matters. Two short tones — a
// rising interval reads as "look up", where a single beep reads as a UI click.
//
// The AudioContext is created lazily on first play and resumed, because a
// context built before any user gesture starts suspended. By the time a flag
// arrives the dispatcher has logged in and clicked, so resume() succeeds; if it
// somehow does not, this fails silently rather than throwing into the effect.
let alertAudioCtx: AudioContext | null = null;

function playAlertChime() {
  try {
    if (!alertAudioCtx) {
      const Ctor =
        window.AudioContext ?? (window as any).webkitAudioContext;
      if (!Ctor) return;
      alertAudioCtx = new Ctor();
    }
    const ctx = alertAudioCtx;
    if (ctx.state === "suspended") void ctx.resume();

    const now = ctx.currentTime;
    [
      { freq: 880, at: 0 },      // A5
      { freq: 1174.7, at: 0.13 } // D6
    ].forEach(({ freq, at }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      // Ramped, never stepped — a square-edged gain change is an audible click.
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.16, now + at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.18);
    });
  } catch {
    // Audio is a nicety; never let it break the alert itself.
  }
}

// Passenger escalations raised from the app during a live ride (flag_ride).
// A minimal surface for now: a badge on the active card and a resolve action.
// The dismissible home panel + archive is the next phase.
/** The long register of the flag reason, for the live dispatch card. Falls
 *  back to the generic "Problem reported" rather than the raw code: this one
 *  renders as a headline on a card a dispatcher reads mid-shift. */
// How a ride is paid, as a word: "Cash", "Card", or the business account it is
// billed to. An account ride must never read "Card" (or "Cash": a driver told
// cash asks the rider for money).
function payMethodText(r: {
  payment_method?: string | null;
  account_name?: string | null;
  account_team_name?: string | null;
}): string {
  if (r.payment_method === "account") {
    const name = [r.account_name, r.account_team_name].filter(Boolean).join(" · ");
    return name ? i18next.t("rideDetail.accountNamed", { name }) : i18next.t("rideDetail.account");
  }
  return r.payment_method === "cash" ? i18next.t("rideDetail.cash") : i18next.t("rideDetail.card");
}

function flagLabel(code: string): string {
  const key = FLAG_REASON_KEYS[code];
  return i18next.t(key ?? "flagReason.other");
}

// Distinguishes system-driven cancellations from a plain passenger cancel —
// surfaced as a dedicated section in the ride-detail modal (not baked into
// the badge, which stays plain red/"Cancelled" for every cancellation reason).







function rideStatusColor(ride: { status: string }): string {
  return STATUS_COLORS[ride.status];
}

/** Inline style for a .db-status-badge: the dot's colour, nothing else. */
function statusDot(ride: { status: string }): React.CSSProperties {
  return { "--dot": rideStatusColor(ride) } as React.CSSProperties;
}

function rideStatusLabel(ride: { status: string }): string {
  return sharedRideStatusLabel(ride.status);
}

type Tab = "rides" | "drivers";

// URL-path-backed navigation: the section you're on is mirrored to the pathname
// (e.g. /analytics) via the History API so a browser refresh (or back/forward)
// restores it instead of dumping you on Rides. The `tab`/`show*` state below stays
// the render truth; the path is the source of truth on load and on popstate.
// This component owns only the FIRST segment. The section inside a page is
// segment 1 (/analytics/settlements), written by that page through useSubView
// in src/lib/viewPath — so every write here compares and sets segment 0 alone,
// or it would strip the sub-segment straight back off on mount.
// Keep this list in sync with the nav sections. (Refresh on a deep path relies on
// the SPA rewrite in vercel.json so /analytics serves the app instead of 404ing.)
function readViewPath(): View {
  // Segment 0 only. Segment 1 is the page's own section (/settings/team) and
  // belongs to that page — matching the whole pathname here would miss every
  // deep link and fall back to Rides.
  const p = segment(0);
  return (VIEW_PATHS as readonly string[]).includes(p) ? (p as View) : "rides";
}

// Keys, not English: module scope is evaluated before a language is active.
const NAV_ITEMS: { tab: Tab; labelKey: string }[] = [
  { tab: "rides", labelKey: "nav.rides" },
  { tab: "drivers", labelKey: "nav.drivers" },
];

function IconRides() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 17h14M6.5 17l1.5-5h8l1.5 5M7 17v2.5M17 17v2.5M8.5 12l1-3.5h5l1 3.5" />
    </svg>
  );
}
function IconDrivers() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6" />
    </svg>
  );
}
function IconAnalytics() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 20V10M12 20V4M19 20v-7" />
    </svg>
  );
}
function IconReports() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 21V4h11l-2 4 2 4H5" />
    </svg>
  );
}
function IconDiscounts() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 12V4h8l10 10-8 8z" />
      <circle cx="7.5" cy="7.5" r="1.5" />
    </svg>
  );
}
// A building: the same mark as the business-account badge in the apps.
function IconAccounts() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16" />
      <path d="M15 10h4a1 1 0 0 1 1 1v10" />
      <path d="M3 21h18M8 8h3M8 12h3M8 16h3" />
    </svg>
  );
}
function IconAnnouncements() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 10v4h3l6 4V6L7 10H4z" />
      <path d="M17 9a4 4 0 0 1 0 6" />
    </svg>
  );
}
function IconMessages() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 5h16v11H9l-5 4z" />
    </svg>
  );
}
function IconSettings() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </svg>
  );
}
function IconQr() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 20h2M20 14v2" />
    </svg>
  );
}
function IconSun() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

function IconMoon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />
    </svg>
  );
}

function IconSignOut() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" />
    </svg>
  );
}
function IconMenu() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <line x1="3" y1="12" x2="21" y2="12" />
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="18" x2="21" y2="18" />
    </svg>
  );
}

// A dispatcher's own opening view for the board map.
//
// The company frame (service areas, or their city) answers "where is this
// company" and is the right answer for a brand-new account. It is not
// necessarily where a given dispatcher wants to be looking: one desk covers the
// town, another watches the highway out to the airport. This is their override,
// and it is deliberately EXPLICIT — an auto-remembered last view traps whoever
// panned out once to check a far-away car, and makes that their every morning.
//
// localStorage, not a `profiles` column: it is a per-station view preference,
// and a column would drag in the column grants, the `20260923` guard-trigger
// allowlist and a hand-applied migration. Keyed by profile id because
// dispatchers share workstations — a bare key would make one person's view
// silently become everyone's.
interface SavedMapView { lat: number; lng: number; zoom: number }

function savedViewKey(profileId: string) {
  return `db-map-home:${profileId}`;
}

function readSavedView(profileId: string): SavedMapView | null {
  try {
    const raw = localStorage.getItem(savedViewKey(profileId));
    if (!raw) return null;
    const v = JSON.parse(raw);
    // A half-written or hand-edited value must not strand the map somewhere
    // unrecoverable, so every field is checked rather than trusted.
    if (
      typeof v?.lat !== "number" || typeof v?.lng !== "number" ||
      typeof v?.zoom !== "number" || !Number.isFinite(v.lat) ||
      !Number.isFinite(v.lng) || !Number.isFinite(v.zoom)
    ) return null;
    return { lat: v.lat, lng: v.lng, zoom: v.zoom };
  } catch {
    return null;
  }
}

function IconCrosshair() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="7" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <line x1="12" y1="2" x2="12" y2="5" />
      <line x1="12" y1="19" x2="12" y2="22" />
      <line x1="2" y1="12" x2="5" y2="12" />
      <line x1="19" y1="12" x2="22" y2="12" />
    </svg>
  );
}

// Deliberately one appearance, saved or not: saving and updating are the same
// gesture, so a second icon state just asks the dispatcher to learn a glyph for
// a distinction they don't act on. The tooltip carries it instead.
function IconPin() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11z" />
      <circle cx="12" cy="10" r="2.4" />
    </svg>
  );
}

const NAV_ICONS: Record<Tab, React.ReactElement> = {
  rides: <IconRides />,
  drivers: <IconDrivers />,
};

interface DiscountCodeOption {
  id: string;
  code: string;
  label: string | null;
  amount_type: "percent" | "fixed";
  amount: number;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
}

interface VehicleClassOption {
  id: string;
  name: string;
  // The MINIMUM SEATS a vehicle needs to serve this class (20261005010000).
  capacity: number | null;
  surcharge_percent: number | null;
  is_active: boolean;
  display_order: number | null;
  restricted: boolean | null;
}

interface Stats {
  activeRides: number;
  driversOnline: number;
  completedToday: number;
  revenueToday: number;
  revenueWeek: number;
  revenueMonth: number;
  avgFare: number;
  cancelRate: number;
}

// Driver Detail Panel
// compute_discount_for_booking's refusals, as translation keys. Shared by the
// booking form's live discount line and its submit.
const DISCOUNT_STATUS_KEYS: Record<string, string> = {
  not_found: "booking.discountNotFound",
  inactive: "booking.discountInactive",
  not_started: "booking.discountNotStarted",
  expired: "booking.discountExpired",
  maxed: "booking.discountMaxed",
  already_used: "booking.discountAlreadyUsed",
};


function DriverDetailPanel({
  driver,
  rides,
  companyId,
  dispatcherId,
  onClose,
  onDeactivate,
  onActivate,
  onDelete,
  onVehicleUpdated,
  onOverlayChange,
  onViewTrail,
  isAdmin,
  driverNumFormat,
  companyName,
}: {
  driver: any;
  rides: Ride[];
  companyId: string;
  dispatcherId: string;
  onClose: () => void;
  onDeactivate: (hasActiveRide: boolean) => void;
  onActivate: () => void;
  onDelete: () => void;
  onVehicleUpdated: (updates: Partial<Driver>) => void;
  onOverlayChange?: (active: boolean) => void;
  onViewTrail: () => void;
  // Car and driver numbers are staff config, so they follow the role split
  // (20260715): admins own them, dispatchers do ride ops. guard_driver_numbering
  // rejects a dispatcher's write anyway — gating here means they see a
  // read-only field instead of a save that fails.
  isAdmin: boolean;
  driverNumFormat: { prefix: string; pad: number };
  companyName: string | null;
}) {
  const { t } = useTranslation();
  const [history, setHistory] = useState<any[]>([]);
  const [avgRating, setAvgRating] = useState<number | null>(null);
  const [totalRides, setTotalRides] = useState(0);
  const [openReports, setOpenReports] = useState(0);
  const [loading, setLoading] = useState(true);
  const [confirmAction, setConfirmAction] = useState<"deactivate" | "activate" | "delete" | null>(null);
  const [acting, setActing] = useState(false);

  const [vehicleClasses, setVehicleClasses] = useState<any[]>([]);
  const [editingVehicle, setEditingVehicle] = useState(false);
  const [vMake, setVMake] = useState('');
  const [vModel, setVModel] = useState('');
  const [vYear, setVYear] = useState('');
  const [vPlate, setVPlate] = useState('');
  const [vClassId, setVClassId] = useState('');
  const [vSeats, setVSeats] = useState('');
  // The sizes this company runs, and the tiers that need explicit admission.
  // Several classes can share a capacity (Standard and Luxury are both
  // four-seaters) and the driver is picking a SIZE, so they collapse.
  const seatOptions = useMemo(
    () => [...new Set(vehicleClasses.map((c: any) => c.capacity as number))].sort((a, b) => a - b),
    [vehicleClasses],
  );
  const restrictedClasses = useMemo(
    () => vehicleClasses.filter((c: any) => c.restricted),
    [vehicleClasses],
  );
  const [vWheelchair, setVWheelchair] = useState(false);
  const [vCarNumber, setVCarNumber] = useState('');
  // Suggestion only — shown as the input's placeholder, never auto-filled.
  // next_car_number() returns the LOWEST unused number rather than a counter,
  // because a retired Car 7 should be offered again to the next driver.
  const [suggestedCar, setSuggestedCar] = useState<number | null>(null);
  const [vehicleSaving, setVehicleSaving] = useState(false);
  const [vehicleError, setVehicleError] = useState<string | null>(null);

  // The dim/blur backdrop is OWNED by this panel but STORED in the parent, so
  // the parent must be told when it goes away -- and the cleanup is what does
  // that. Without it, any parent action that unmounts this panel while a confirm
  // dialog is open strands `detailOverlayActive` at true forever: the backdrop
  // is `pointerEvents: none`, so the whole dashboard reads as dimmed and
  // unclickable with nothing on screen to dismiss, and only a reload clears it.
  //
  // `deleteDriver` is exactly that shape -- it nulls selectedDriver on success,
  // from inside this panel's own delete confirmation -- and it is the reason the
  // bug surfaced only once someone actually deleted a driver. Fixing it here
  // rather than in deleteDriver covers every other caller that unmounts us the
  // same way, and there are ten of them.
  useEffect(() => {
    onOverlayChange?.(!!confirmAction || editingVehicle);
    return () => onOverlayChange?.(false);
  }, [confirmAction, editingVehicle]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    fetchDriverDetail();
  }, [driver.id]);

  useEffect(() => {
    supabase
      .from('vehicle_classes')
      .select('id, name, capacity, surcharge_percent, display_order, restricted')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .order('display_order')
      .then(({ data }) => setVehicleClasses(data ?? []));
  }, [companyId]);

  async function fetchDriverDetail() {
    setLoading(true);
    const [ridesRes, completedCountRes, reviewsRes, reportsRes] = await Promise.all([
      supabase
        .from("rides")
        .select(
          "id, status, cancelled_reason, pickup_address, dropoff_address, fare_final, fare_estimate, booking_fee, payment_method, created_at, passenger_id",
        )
        .eq("driver_id", driver.id)
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("rides")
        .select("*", { count: "exact", head: true })
        .eq("driver_id", driver.id)
        .eq("status", "completed"),
      supabase.from("ride_reviews").select("rating").eq("driver_id", driver.id),
      supabase
        .from("driver_reports")
        .select("id")
        .eq("driver_id", driver.id)
        .eq("status", "open"),
    ]);
    const rideRows = ridesRes.data ?? [];
    const passengerIds = rideRows
      .map((r: any) => r.passenger_id)
      .filter(Boolean);
    const nameMap = new Map<string, string>();
    if (passengerIds.length) {
      const { data: profiles } = await supabase
        .from("profiles")
        .select("id, name")
        .in("id", [...new Set(passengerIds)]);
      profiles?.forEach((p: any) => nameMap.set(p.id, p.name ?? "—"));
    }
    const enriched = rideRows.map((r: any) => ({
      ...r,
      passenger_name: nameMap.get(r.passenger_id) ?? "—",
    }));
    const reviews = reviewsRes.data ?? [];
    const avg = reviews.length
      ? reviews.reduce((s: number, r: any) => s + r.rating, 0) / reviews.length
      : null;
    setHistory(enriched);
    setTotalRides(completedCountRes.count ?? 0);
    setAvgRating(avg);
    setOpenReports(reportsRes.data?.length ?? 0);
    setLoading(false);
  }

  function openVehicleEdit() {
    setVCarNumber(driver.car_number ?? '');
    setSuggestedCar(null);
    // Fire-and-forget, deliberately NOT awaited before the modal opens. Awaiting
    // it made opening the editor depend on a network round trip, and any
    // rejection would have stopped the modal opening at all — for a value that
    // is only ever a placeholder.
    if (isAdmin && !driver.car_number) {
      supabase
        .rpc('next_car_number', { p_company_id: companyId })
        .then(({ data, error }) => {
          if (error) { console.warn('[next_car_number]', error.message); return; }
          if (typeof data === 'number') setSuggestedCar(data);
        });
    }
    setVMake(driver.vehicle_make ?? '');
    setVModel(driver.vehicle_model ?? '');
    setVYear(driver.vehicle_year ? String(driver.vehicle_year) : '');
    setVPlate(driver.plate_number ?? '');
    // No longer defaulted to the first class: an empty value is the NORMAL
    // state now. This column means "a restricted tier this driver has been
    // admitted to", so pre-filling it would silently grant every driver
    // membership of whatever class happens to sort first.
    setVClassId(driver.vehicle_class_id ?? '');
    setVSeats(driver.seats != null ? String(driver.seats) : '');
    setVWheelchair(!!driver.wheelchair_accessible);
    setVehicleError(null);
    setEditingVehicle(true);
  }

  // Guessing a class from the model name is gone with migration
  // 20261005010000: `vehicle_class_id` now means restricted-tier membership,
  // which is a deliberate dispatch decision, and SIZE comes from `seats`. The
  // old suggestion also matched hardcoded 'Sedan'/'Van'/'SUV' against the
  // company's own class names, so it silently did nothing for any company that
  // named its fleet something else — then fell back to the first class, which
  // reads as a working feature and is wrong about half the time.
  function handleModelChange(val: string) {
    setVModel(val);
  }

  async function saveVehicle() {
    setVehicleError(null);
    setVehicleSaving(true);
    const { error } = await supabase
      .from('drivers')
      .update({
        vehicle_make: vMake.trim() || null,
        vehicle_model: vModel.trim() || null,
        vehicle_year: vYear ? parseInt(vYear) : null,
        plate_number: vPlate.trim() || null,
        vehicle_class_id: vClassId || null,
        // Omitted rather than nulled when blank: `seats` is NOT NULL, with a
        // per-company default the server applied at insert.
        ...(vSeats.trim() ? { seats: parseInt(vSeats) } : {}),
        wheelchair_accessible: vWheelchair,
        ...(isAdmin ? { car_number: vCarNumber.trim() || null } : {}),
      })
      .eq('id', driver.id);
    setVehicleSaving(false);
    if (error) {
      // 23505 is the per-company unique index on (company_id, lower(car_number)).
      setVehicleError(
        error.code === '23505'
          ? t("drivers.carTaken", { car: vCarNumber.trim() })
          : error.message
      );
      return;
    }
    if (isAdmin && (vCarNumber.trim() || null) !== (driver.car_number ?? null)) {
      logDispatchEvent({
        companyId,
        dispatcherId,
        eventType: 'driver.car_number_changed',
        details: { driver_id: driver.id, from: driver.car_number ?? null, to: vCarNumber.trim() || null },
      });
    }
    setEditingVehicle(false);
    const updatedClass = vehicleClasses.find((c: any) => c.id === vClassId);
    onVehicleUpdated({
      vehicle_make: vMake.trim() || null,
      vehicle_model: vModel.trim() || null,
      vehicle_year: vYear ? parseInt(vYear) : null,
      plate_number: vPlate.trim() || null,
      vehicle_class_id: vClassId || null,
      ...(vSeats.trim() ? { seats: parseInt(vSeats) } : {}),
      wheelchair_accessible: vWheelchair,
    });
    logDispatchEvent({
      companyId,
      dispatcherId,
      eventType: "driver.vehicle_updated",
      details: {
        driver_id: driver.id,
        driver_name: driver.profile?.name ?? null,
        make: vMake.trim() || null,
        model: vModel.trim() || null,
        year: vYear ? parseInt(vYear) : null,
        plate: vPlate.trim() || null,
        vehicle_class: updatedClass?.name ?? null,
        seats: vSeats.trim() ? parseInt(vSeats) : null,
      },
    });
    // A separate audit line, not a field on the one above: accessibility is a
    // safety-relevant claim about a vehicle, and "who marked this van as
    // ramp-equipped, and when" is a question worth being able to answer on its
    // own rather than buried in a vehicle-details diff.
    if (vWheelchair !== !!driver.wheelchair_accessible) {
      logDispatchEvent({
        companyId,
        dispatcherId,
        eventType: 'driver.accessibility_updated',
        details: {
          driver_id: driver.id,
          driver_name: driver.profile?.name ?? null,
          wheelchair_accessible: vWheelchair,
        },
      });
    }
  }

  const name = driver.profile?.name ?? t("common.unknown");
  // "#7" when the company uses bare numbers, "D-007" when it has set a prefix.
  // Prefixing a prefixed number would read "#D-007", which is nonsense — the
  // "#" is only there to mark a bare integer as an identifier.
  const driverNumLabel = formatDriverNumber(driver.driver_number, driverNumFormat);
  const avatarUrl = driver.profile?.avatar_url ?? null;
  const initials = name
    .split(" ")
    .map((n: string) => n[0])
    .join("")
    .slice(0, 2);
  const activeRide = rides.find(
    (r) =>
      r.driver_id === driver.id &&
      ["offered", "assigned", "driver_arriving", "in_progress"].includes(
        r.status,
      ),
  );
  const isAccountActive: boolean = driver.profile?.is_active ?? true;
  const isDeactivationPending: boolean = driver.profile?.deactivation_pending ?? false;
  // Online or offline only — see lib/presence.ts for why "away" was dropped.
  const presence = driverPresence(driver);
  const lastSeen = lastSeenLabel(driver.last_seen_at);
  // `activeRide` includes status 'offered', which is a ride the driver has been
  // ASKED about and has not accepted — they can still decline it, or let the 30s
  // timer run out and have it cycled to someone else. Rendering that as "On a
  // ride" claimed a commitment that did not exist yet, which is misleading in
  // both directions: dispatch sees a driver as taken who is still free, and a
  // ride that ends up unaccepted leaves no trace of having been offered at all.
  const awaitingReply = activeRide?.status === "offered";

  async function handleConfirm() {
    setActing(true);
    if (confirmAction === "deactivate") onDeactivate(!!activeRide);
    else if (confirmAction === "activate") onActivate();
    else if (confirmAction === "delete") await onDelete();
    setActing(false);
    setConfirmAction(null);
  }

  return (
    <div className="dd-panel">
      <div className="dd-header">
        <button className="dd-back" onClick={onClose}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
          {t("drivers.backToMap")}
        </button>
      </div>

      {/* Inline confirmation overlay */}
      {confirmAction && (
        <div className="dd-confirm-overlay">
          <div className="dd-confirm-box">
            {confirmAction === "delete" ? (
              <>
                {/* "Remove from <Company>" (drivers who ride, slice 6):
                    ends this company's driver account only; their name stays
                    on past rides and they can be invited again. Only the
                    driver can delete their own account, from the app. */}
                <div className="dd-confirm-title">{t("drivers.removeTitle", { company: companyName ?? t("drivers.yourCompany") })}</div>
                <div className="dd-confirm-body">
                  <Trans
                    i18nKey="drivers.removeBody"
                    values={{ name, company: companyName ?? t("drivers.yourCompany") }}
                    components={{ s: <strong /> }}
                  />
                </div>
              </>
            ) : confirmAction === "deactivate" ? (
              <>
                <div className="dd-confirm-title">
                  {activeRide ? t("drivers.scheduleDeactivation") : t("drivers.deactivateTitle")}
                </div>
                <div className="dd-confirm-body">
                  {activeRide
                    ? t("drivers.deactivateOnRide", { name })
                    : t("drivers.deactivateNow", { name })}
                </div>
              </>
            ) : (
              <>
                <div className="dd-confirm-title">{t("drivers.activateTitle")}</div>
                <div className="dd-confirm-body">
                  {t("drivers.activateBody", { name })}
                </div>
              </>
            )}
            <div className="dd-confirm-actions">
              <button
                className="dd-confirm-cancel"
                onClick={() => setConfirmAction(null)}
                disabled={acting}
              >
                {t("common.cancel")}
              </button>
              <button
                className={`dd-confirm-ok${confirmAction === "delete" ? " danger" : confirmAction === "activate" ? " green" : ""}`}
                onClick={handleConfirm}
                disabled={acting}
              >
                {acting ? "…" : confirmAction === "delete" ? t("drivers.removeButton") : confirmAction === "activate" ? t("common.activate") : t("common.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="dd-scroll">
        <div className="dd-profile">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt=""
              className="dd-avatar-photo"
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = "none";
              }}
            />
          ) : (
            <div className="dd-avatar-initials">{initials}</div>
          )}
          <div className="dd-profile-info">
            <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 3 }}>
              <div className="dd-profile-name" style={{ marginBottom: 0 }}>{name}</div>
              {driverNumLabel && (
                <span className="dd-driver-num" title={t("drivers.driverNumber")}>
                  {driverNumLabel}
                </span>
              )}
              <div
                className="dd-status-dot"
                style={{ background: !isAccountActive ? "var(--c-red)" : presence === "online" ? "var(--c-green)" : "var(--c-text-3)", flexShrink: 0 }}
              />
              <div style={{ marginLeft: "auto", display: "flex", gap: 6, flexShrink: 0 }}>
                <button className="dd-action-edit" onClick={openVehicleEdit}>{t("drivers.editVehicle")}</button>
                {isAccountActive ? (
                  <button
                    className="dd-action-deactivate"
                    onClick={() => setConfirmAction("deactivate")}
                  >
                    {t("common.deactivate")}
                  </button>
                ) : (
                  <button
                    className="dd-action-activate"
                    onClick={() => setConfirmAction("activate")}
                  >
                    {t("common.activate")}
                  </button>
                )}
                {/* delete-driver allows admins only (dispatchers do ride ops). */}
                {isAdmin && (
                  <button
                    className="dd-action-delete"
                    disabled={!!activeRide}
                    title={activeRide ? t("drivers.cannotRemoveOnRide") : undefined}
                    onClick={() => setConfirmAction("delete")}
                  >
                    {t("drivers.remove")}
                  </button>
                )}
              </div>
            </div>
            <div className="dd-profile-sub">
              {driver.vehicle_make} {driver.vehicle_model} ·{" "}
              {driver.plate_number ?? "—"}
              {/* SEATS first, then the restricted tier only if there is one,
                  then the ramp marker. This used to print the driver's single
                  "class", which after 20261005010000 is restricted-tier
                  membership and NULL for almost everyone — so it would have
                  read "No class" against every normal driver. Misleading
                  rather than broken, which is the kind that survives. */}
              {driver.seats != null && ` · ${t("drivers.seats", { count: driver.seats })}`}
              {(() => {
                const tier = vehicleClasses.find((c: any) => c.id === driver.vehicle_class_id);
                return tier ? ` · ${tier.name}` : "";
              })()}
              {driver.wheelchair_accessible ? " · \u267F" : ""}
            </div>
            <div className="dd-profile-phone">
              {driver.profile?.phone ? formatPhoneDisplay(driver.profile.phone) : "—"}
            </div>
          </div>
        </div>
        <div className="dd-status-row">
          {!isAccountActive ? (
            <span className="dd-pill dd-pill-red">{t("common.deactivated")}</span>
          ) : isDeactivationPending ? (
            <span className="dd-pill dd-pill-amber"><Icon name="hourglass" /> {t("drivers.deactivationPending")}</span>
          ) : presence === "offline" ? (
            <span className="dd-pill dd-pill-gray">{t("drivers.offline")}</span>
          ) : awaitingReply ? (
            <span className="dd-pill dd-pill-amber"><Icon name="clock" /> {t("drivers.offeredAwaiting")}</span>
          ) : activeRide ? (
            <span className="dd-pill dd-pill-orange">{t("drivers.onARide")}</span>
          ) : (
            <span className="dd-pill dd-pill-green">{t("drivers.available")}</span>
          )}
          {activeRide?.status === "in_progress" && isRideSilent(driver) && (
            /* Passenger aboard and no position for 2+ minutes: usually a
               fault (app killed, phone dead, no signal), and the passenger's
               live tracking has frozen with it. Not shown before pickup — see
               lib/presence.ts isRideSilent. */
            <span className="dd-pill dd-pill-amber">
              <Icon name="signal" /> {t("drivers.outOfContact")}{lastSeen ? ` · ${lastSeen}` : ""}
            </span>
          )}
          {openReports > 0 && (
            <span className="dd-pill dd-pill-red">
              <Icon name="alert" /> {t("drivers.openReportCount", { count: openReports })}
            </span>
          )}
        </div>
        <div className="dd-stats">
          <div className="dd-stat-box">
            <div className="dd-stat-val">{totalRides}</div>
            <div className="dd-stat-lbl">{t("rideStatus.completed")}</div>
          </div>
          <div className="dd-stat-box">
            <div
              className="dd-stat-val"
              style={{
                color:
                  avgRating !== null
                    ? avgRating >= 4
                      ? "var(--c-green)"
                      : avgRating >= 3
                        ? "var(--c-amber)"
                        : "var(--c-red)"
                    : "var(--c-text-2)",
              }}
            >
              {avgRating !== null ? `★ ${avgRating.toFixed(1)}` : "—"}
            </div>
            <div className="dd-stat-lbl">{t("drivers.avgRating")}</div>
          </div>
          <div className="dd-stat-box">
            <div
              className="dd-stat-val"
              style={{ color: openReports > 0 ? "var(--c-red)" : "var(--c-text)" }}
            >
              {openReports}
            </div>
            <div className="dd-stat-lbl">{t("drivers.openReports")}</div>
          </div>
        </div>

        {/* Vehicle edit overlay */}
        {editingVehicle && (
          <div className="dd-confirm-overlay">
            <div className="dd-confirm-box" style={{ maxWidth: 340 }}>
              <div className="dd-confirm-title">{t("drivers.editVehicle")}</div>
              <div className="dd-vehicle-grid" style={{ marginBottom: 10 }}>
                <div className="dd-vehicle-field">
                  <div className="dd-vehicle-field-label">{t("drivers.make")}</div>
                  <input className="dd-vehicle-input" value={vMake} onChange={e => setVMake(e.target.value)} placeholder={t("drivers.makePlaceholder")} />
                </div>
                <div className="dd-vehicle-field">
                  <div className="dd-vehicle-field-label">{t("drivers.model")}</div>
                  <input className="dd-vehicle-input" value={vModel} onChange={e => handleModelChange(e.target.value)} placeholder={t("drivers.modelPlaceholder")} />
                </div>
                <div className="dd-vehicle-field">
                  <div className="dd-vehicle-field-label">{t("drivers.year")}</div>
                  <input className="dd-vehicle-input" value={vYear} onChange={e => setVYear(e.target.value)} placeholder="2021" type="number" min="1990" max="2030" />
                </div>
                <div className="dd-vehicle-field">
                  <div className="dd-vehicle-field-label">{t("drivers.plate")}</div>
                  {/* i18n-ok — a plate FORMAT example, not a sentence. */}
                  <input className="dd-vehicle-input" value={vPlate} onChange={e => setVPlate(e.target.value.toUpperCase())} placeholder="ABC 123" />
                </div>
                <div className="dd-vehicle-field">
                  <div className="dd-vehicle-field-label">{t("drivers.carNumberLabel")}</div>
                  {isAdmin ? (
                    <input
                      className="dd-vehicle-input"
                      value={vCarNumber}
                      onChange={e => setVCarNumber(e.target.value)}
                      placeholder={suggestedCar !== null ? String(suggestedCar) : '7'}
                    />
                  ) : (
                    <div className="dd-vehicle-input" style={{ opacity: 0.6 }}>
                      {driver.car_number ?? '—'}
                    </div>
                  )}
                </div>
              </div>
              {/* Seats — the size of the vehicle, which is what dispatch
                  matches on. The driver picks this from the same list in the
                  app; dispatch can override and is not held to the list, since
                  the closed options exist to stop a driver guessing, not to
                  stop dispatch recording the truth about an odd vehicle. */}
              {seatOptions.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div className="dd-vehicle-field-label" style={{ marginBottom: 6 }}>{t("drivers.seatsField")}</div>
                  <div className="dd-class-picker">
                    {seatOptions.map((n: number) => (
                      <button
                        key={n}
                        className={`dd-class-option${vSeats === String(n) ? ' selected' : ''}`}
                        onClick={() => setVSeats(String(n))}
                        type="button"
                      >
                        <div className="dd-class-name">{n}</div>
                        <div className="dd-class-cap">{t("drivers.seats", { count: n })}</div>
                      </button>
                    ))}
                  </div>
                  <div className="dd-class-hint">{t("drivers.seatsHint")}</div>
                </div>
              )}

              {/* Accessibility — admin-only by design: a false claim strands a
                  wheelchair user at the curb, so the driver app shows this
                  read-only and guard_driver_capability rejects a driver
                  writing it. Never priced. */}
              <label className="dd-access-toggle" style={{ marginBottom: 12 }}>
                <input
                  type="checkbox"
                  checked={vWheelchair}
                  onChange={e => setVWheelchair(e.target.checked)}
                />
                <span>
                  <span className="dd-class-name">{t("drivers.wheelchairAccessible")}</span>
                  <span className="dd-class-hint">{t("drivers.wheelchairHint")}</span>
                </span>
              </label>

              {/* Restricted tiers only. An unrestricted class needs no
                  membership — a vehicle qualifies for it on size alone — so
                  showing every class here would invite a meaningless choice. */}
              {restrictedClasses.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div className="dd-vehicle-field-label" style={{ marginBottom: 6 }}>{t("drivers.restrictedTier")}</div>
                  <div className="dd-class-picker">
                    <button
                      className={`dd-class-option${vClassId === '' ? ' selected' : ''}`}
                      onClick={() => setVClassId('')}
                      type="button"
                    >
                      <div className="dd-class-name">{t("drivers.noRestrictedTier")}</div>
                    </button>
                    {restrictedClasses.map((vc: any) => (
                      <button
                        key={vc.id}
                        className={`dd-class-option${vClassId === vc.id ? ' selected' : ''}`}
                        onClick={() => setVClassId(vc.id)}
                        type="button"
                      >
                        <div className="dd-class-name">{vc.name}</div>
                        <div className="dd-class-cap">{t("drivers.seats", { count: vc.capacity })}</div>
                      </button>
                    ))}
                  </div>
                  <div className="dd-class-hint">{t("drivers.restrictedTierHint")}</div>
                </div>
              )}
              {vehicleError && <div className="dd-vehicle-error" style={{ marginBottom: 10 }}>{vehicleError}</div>}
              <div className="dd-confirm-actions">
                <button className="dd-confirm-cancel" onClick={() => setEditingVehicle(false)}>{t("common.cancel")}</button>
                <button className="dd-confirm-ok" onClick={saveVehicle} disabled={vehicleSaving}>
                  {vehicleSaving ? t("common.saving") : t("common.save")}
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="dd-section-label">{t("drivers.locationHistory")}</div>
        <button className="dd-trail-btn" onClick={onViewTrail} type="button">
          {t("drivers.viewTrail")}
          <span className="dd-trail-hint">{t("drivers.viewTrailHint")}</span>
        </button>

        <div className="dd-section-label">{t("drivers.rideHistory")}</div>
        {loading ? (
          <div className="dd-empty">{t("common.loading")}</div>
        ) : history.length === 0 ? (
          <div className="dd-empty">{t("drivers.noRidesYet")}</div>
        ) : (
          history.map((ride) => (
            <div key={ride.id} className="dd-ride-row">
              <div className="dd-ride-row-left">
                <span
                  className="db-status-badge"
                  style={statusDot(ride)}
                >
                  {rideStatusLabel(ride)}
                </span>
                <div className="dd-ride-passenger">{ride.passenger_name}</div>
                <div className="dd-ride-addr">
                  {ride.pickup_address} → {ride.dropoff_address}
                </div>
                <div className="dd-ride-time">
                  {fmtDateTime(ride.created_at, {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </div>
              </div>
              <div className="dd-ride-fare">
                {passengerTotalText(ride)}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// Why auto-dispatch placed nobody. assign-ride used to give up silently on all
// of these — the ride just sat `pending` until it expired, and dispatch's only
// clue was noticing a card that never moved. `driver_committed` is the one that
// needs a human: somebody IS free, they're just confirmed for a scheduled
// pickup they'd miss, and only a dispatcher knows whether this trip is a
// two-minute hop worth the risk. The assign-driver override below is the
// escape hatch.
function AssignmentHold({ ride }: { ride: any }) {
  const reason = ride.assignment_hold_reason;
  // Only meaningful while nobody holds the ride — a manual override clears it
  // server-side, but don't render a stale pill in the gap either way.
  if (!reason || (ride.status !== "pending" && ride.status !== "offered")) return null;

  // driver_committed deliberately renders NOTHING here. Committed drivers are a
  // permanent background condition of a company that takes bookings, so a card
  // banner for it is noise on every ride. The signal moved to where it's
  // actionable: committed drivers sink to the bottom of the "Assign driver"
  // list, amber, labelled with the pickup they're due at, behind a
  // confirmation. no_drivers/all_declined stay — those are genuinely abnormal.
  let title = "";
  let body: string | null = null;
  if (reason === "no_drivers") {
    title = i18next.t("hold.noDriversTitle");
    body = i18next.t("hold.noDriversBody");
  } else if (reason === "all_declined") {
    title = i18next.t("hold.allDeclinedTitle");
    body = i18next.t("hold.allDeclinedBody");
  } else if (reason === "rides_first") {
    // Courier slice 9: a Standard delivery waiting while drivers are needed
    // for rides. Expected, not abnormal; it competes like a ride after 20 min.
    title = i18next.t("hold.ridesFirstTitle");
    body = i18next.t("hold.ridesFirstBody");
  }
  // driver_committed lands here with no title — render nothing at all rather
  // than an empty amber box.
  if (!title) return null;

  return (
    <div
      style={{
        marginTop: 8,
        padding: "7px 9px",
        borderRadius: 8,
        background: "var(--c-surface-alt)",
        border: "1px solid var(--c-border)",
      }}
    >
      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--c-amber-text)" }}>
        {title}
      </div>
      {body && (
        <div style={{ fontSize: 11, marginTop: 2, opacity: 0.85 }}>{body}</div>
      )}
    </div>
  );
}

/** yyyy-mm-dd on the COMPANY's clock (lib/companyZone.ts). Date.toISOString()
 *  would use UTC, which files an Atlantic evening under the following day. */
function localDayISO(d: Date): string {
  return zonedDayISO(d);
}

type DriverShift = {
  started_at: string;
  started_estimated: boolean;
  ended_at: string | null;
  end_reason: string | null;
};

function shiftSpan(s: DriverShift): ShiftSpan {
  return {
    from: new Date(s.started_at).getTime(),
    to: s.ended_at ? new Date(s.ended_at).getTime() : null,
  };
}

/**
 * The day's shifts in the trail panel: when the driver went online, when and
 * WHY they went offline (driver_shifts.end_reason). Shown even on a day with no
 * location history — the log is server-side and works on every app build.
 */
function TrailShiftList({ shifts }: { shifts: DriverShift[] }) {
  const { t } = useTranslation();
  if (shifts.length === 0) return null;
  return (
    <div className="db-trail-shifts">
      <div className="dd-section-label">{t("trail.shifts")}</div>
      {shifts.map((sh) => {
        const span = shiftSpan(sh);
        const end = span.to ?? Date.now();
        return (
          <div key={sh.started_at} className="db-trail-shift">
            <span className="db-trail-stop-time">
              {sh.started_estimated ? t("trail.byTime", { time: clockOf(span.from) }) : clockOf(span.from)}
              {" – "}
              {span.to == null ? t("trail.onShiftNow") : clockOf(span.to)}
            </span>
            <span className="db-trail-stop-dur">{formatDuration(end - span.from)}</span>
            {sh.end_reason && (
              <span className="db-trail-shift-reason">{t(`trail.endReason.${sh.end_reason}`)}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function clockOf(ms: number): string {
  // Was `toLocaleTimeString([], …)` — an empty locale list means "follow the
  // browser", which ignores an explicit language pick just as surely as a
  // hardcoded "en-CA" does. Renamed from `t` so the parameter cannot shadow a
  // translation function if one is ever needed here.
  return fmtTime(ms, { hour: "2-digit", minute: "2-digit" });
}

function shortTime(iso: string): string {
  return fmtTime(iso, { hour: "numeric", minute: "2-digit" });
}

// The colour is the dot's (.db-cov-pill::before via --dot); the label stays plain text.
function coverageDisplay(ride: any): { label: string; color: string } {
  const minsUntil = ride.scheduled_at
    ? (new Date(ride.scheduled_at).getTime() - Date.now()) / 60_000
    : Infinity;
  if (minsUntil > 24 * 60) return { label: i18next.t("coverage.healthy"), color: "var(--c-green)" };
  const cov = ride.coverage_status ?? "covered";
  if (cov === "uncovered") return { label: i18next.t("coverage.noDrivers"), color: "var(--c-red)" };
  if (cov === "at_risk")   return { label: i18next.t("coverage.atRisk"),    color: "var(--c-amber)" };
  return { label: i18next.t("coverage.covered"), color: "var(--c-green)" };
}

// Scheduled Ride Card
// Information only: Assign, Edit and Cancel are in the ride's detail window,
// which a click on the card opens.
// The business-account badge (mgcj-app business-accounts-design.md §11): an
// outlined chip with the building mark, never a tinted wash. Shown for a RIDE
// billed to an account, not for the person (Victor, 2026-12-05): a member who
// books for themselves gets no badge. The name is the one frozen at booking.
function rideAccountName(ride: Ride): string | null {
  return ride.payment_method === "account" ? (ride.account_name ?? null) : null;
}

function AccountBadge({ name }: { name: string }) {
  return (
    <span className="db-acct-badge" title={name}>
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16" />
        <path d="M15 10h4a1 1 0 0 1 1 1v10" />
        <path d="M3 21h18" />
      </svg>
      <span className="db-acct-badge-name">{name}</span>
    </span>
  );
}

// A delivery on a ride card: package glyph + size (courier, slice 4). Reuses
// the account badge's chip so a card carries one consistent kind of tag.
// Slice 8c: a return whose card was refused went ahead with no hold
// (Victor, 2026-12-08). The company collects it.
function returnUnpaid(ride: {
  payment_method?: string | null;
  payment_status?: string | null;
  delivery?: { return_of_ride_id?: string | null } | null;
}): boolean {
  // Courier slice 11: an account delivery's return is held on the business's
  // card and fails the same way.
  return !!ride.delivery?.return_of_ride_id
    && (ride.payment_method === "card" || ride.payment_method === "account")
    && ride.payment_status === "failed";
}

function DeliveryBadge({ ride }: {
  ride: {
    status?: string;
    payment_method?: string | null;
    payment_status?: string | null;
    delivery_speed?: string | null;
    delivery?: {
      item_size?: string;
      failure_reason?: string | null;
      return_of_ride_id?: string | null;
      held_by_company_at?: string | null;
    } | null;
  };
}) {
  const { t } = useTranslation();
  const size = ride.delivery?.item_size;
  // Slice 8c: a completed delivery is not always delivered.
  const note = ride.delivery?.held_by_company_at
    ? t("courier.tagHeld")
    : returnUnpaid(ride)
      ? t("courier.tagReturnUnpaid")
    : ride.delivery?.return_of_ride_id
      ? t("courier.tagReturn")
      : ride.status === "completed" && ride.delivery?.failure_reason
        ? t("courier.tagNotDelivered")
        : null;
  return (
    <span className="db-acct-badge" title={t("courier.serviceDelivery")}>
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 8 12 3 3 8v8l9 5 9-5V8Z" />
        <path d="m3 8 9 5 9-5" />
        <path d="M12 13v8" />
      </svg>
      <span className="db-acct-badge-name">
        {t("courier.serviceDelivery")}
        {size ? ` · ${t(`courier.size.${size}`)}` : ""}
        {ride.delivery_speed === "priority" ? ` · ${t("courier.priority")}` : ""}
        {note ? ` · ${note}` : ""}
      </span>
    </span>
  );
}

function ScheduledRideCard({
  ride,
  accountName,
  onCardClick,
}: {
  ride: any;
  accountName?: string;
  onCardClick: () => void;
}) {
  const { t } = useTranslation();
  const scheduledDate = ride.scheduled_at ? new Date(ride.scheduled_at) : null;
  const formattedDate = scheduledDate
    ? fmtDateTime(scheduledDate, {
        weekday: "short",
        month: "short",
        day: "numeric",
      })
    : "—";
  const formattedTime = scheduledDate
    ? fmtTime(scheduledDate, { hour: "numeric", minute: "2-digit" })
    : "—";
  const cov = coverageDisplay(ride);

  return (
    <div className="db-sched-card" onClick={onCardClick}>
      <div className="db-ride-card-top">
        <span className="db-sched-when">
          <Icon name="calendar" size={13} />
          <span className="db-sched-date">{formattedDate}</span>
          <span className="db-sched-time-val">{formattedTime}</span>
        </span>
        <span className="db-cov-pill" style={{ "--dot": cov.color } as React.CSSProperties}>
          {cov.label}
        </span>
      </div>
      <div className="db-ride-name">
        {(ride as any).passenger?.name ?? t("dispatch.unknownPassenger")}
        {accountName && <AccountBadge name={accountName} />}
        {ride.service_type === "delivery" && <DeliveryBadge ride={ride} />}
      </div>
      <div className="db-ride-route">
        {ride.pickup_address} → {ride.dropoff_address}
      </div>
      <div className="db-ride-foot">
        <span className="db-ride-foot-driver">
          {ride.driver_id && ride.confirmed_by_driver ? (
            <span className="db-sched-driver">
              <span className="db-sched-driver-dot" />
              {(ride as any).driver?.profile?.name ?? t("dispatch.driverAssigned")}
            </span>
          ) : ride.driver_id ? (
            ride.driver?.profile?.name ?? t("rideDetail.driver")
          ) : (
            t("rideDetail.unassigned")
          )}
        </span>
        {passengerTotal(ride) != null && (
          <span className="db-ride-foot-fare">{passengerTotalText(ride)}</span>
        )}
      </div>
      {ride.driver_id && !ride.confirmed_by_driver && (
        <div className="db-pending-badge">
          <Icon name="hourglass" /> {t("dispatch.waitingForConfirm", {
            name: (ride as any).driver?.profile?.name ?? t("rideDetail.driver"),
          })}
        </div>
      )}
      {ride.payment_issue_at && (
        // The passenger's card failed at the T-24h hold and they have been
        // told; unresolved by the deadline, the ride cancels itself. Dispatch
        // can phone them, which for many regulars is what fixes it.
        <div
          className="db-pending-badge danger"
        >
          <Icon name="alert" />{" "}
          {ride.account_issue === "card_declined" || ride.account_issue === "no_card"
            ? t(ride.account_issue === "card_declined" ? "dispatch.accountCardDeclined" : "dispatch.accountNoCard", {
                account: ride.account_name ?? "",
                time: ride.payment_deadline_at ? shortTime(ride.payment_deadline_at) : "",
              })
            : ride.account_issue
            ? t("dispatch.accountIssue", {
                account: ride.account_name ?? "",
                time: ride.payment_deadline_at ? shortTime(ride.payment_deadline_at) : "",
              })
            : ride.payment_deadline_at
            ? t("dispatch.paymentIssue", { time: shortTime(ride.payment_deadline_at) })
            : t("dispatch.paymentIssueNoDeadline")}
        </div>
      )}
    </div>
  );
}

// Dashboard Page
export default function DashboardPage({
  profile,
  companyName,
  onSignOut,
}: {
  profile: Profile;
  companyName: string | null;
  onSignOut: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { theme, colors, toggleTheme } = useTheme();
  // Map code runs from long-lived callbacks (realtime, the 15s poll), which
  // would otherwise hold the palette of the render that created them.
  const colorsRef = useRef(colors);
  colorsRef.current = colors;
  // Read when the map is BUILT, which happens after Google's script loads.
  // A toggle in that gap would otherwise build the map in the old theme.
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const isAdmin = profile.role === "admin";
  // Admins only, and only once the tab is switched on (starts_on). A failed read
  // leaves `billing` null, so the reminder never appears by mistake.
  const { data: billing } = useVellonBilling(isAdmin);
  const [addingBillingCard, setAddingBillingCard] = useState(false);
  const billingReminder = !!billing && !billing.card && !!billing.starts_on && !billing.demo;
  // A declined payment to Vellon. The dispatcher is told too, without the amount: they are the
  // one looking at this screen (Victor, 2026-12-27).
  const feeNotice = useFeeNotice(!isAdmin);
  // Cash paused, or about to be, replaces that notice; for the admin the date is added to it.
  const { cash, reload: reloadCash } = useCompanyCash();
  const cashPaused = !!cash?.paused;
  const unpaidWarning = cash?.why === "unpaid" ? pauseWarning(t, cash) : "";
  const fail = billing?.failing && !billing.demo ? failingText(t, billing, billing.failing) : null;
  const boardNotice: BoardNotice | null =
    cashNotice(t, cash, billing, isAdmin, !!feeNotice?.final)
    ?? (fail ? { title: fail.title, body: `${fail.body} ${unpaidWarning}`.trim(), red: fail.final, action: "billing" }
      : feeNotice ? { title: t("billing.failDispatchTitle"), body: t("billing.failDispatchBody"), red: feeNotice.final, action: null } : null);

  // Each falls back to the raw column value, as the maps they replaced did: an
  // unknown code means a schema change this build predates, and showing `foo`
  // tells whoever reports it more than showing nothing.
  const settlementRouteLabel = (route: string | null | undefined) =>
    route && SETTLEMENT_ROUTE_KEYS[route] ? t(SETTLEMENT_ROUTE_KEYS[route]) : (route ?? "—");
  const cancelReasonLabel = (reason: string) =>
    CANCEL_REASON_KEYS[reason] ? t(CANCEL_REASON_KEYS[reason]) : reason;
  const refundReasonLabel = (reason: string) =>
    REFUND_REASON_KEYS[reason] ? t(REFUND_REASON_KEYS[reason]) : reason;

  // Section to open on first paint, read from the URL path so a refresh keeps
  // you where you were. Discounts is admin-only, so fall back for non-admins.
  const initialView: View = (() => {
    const v = readViewPath();
    return v === "discounts" && !isAdmin ? "rides" : v;
  })();
  const urlSynced = useRef(false);

  const mapRef = useRef<HTMLDivElement>(null);
  const googleMapRef = useRef<google.maps.Map | null>(null);
  // Bumped on each ride opened, so a slow route answer for the last one is dropped.
  const routeSnapshotToken = useRef(0);
  const markersRef = useRef<Map<string, google.maps.Marker>>(new Map());
  // Which ride's pickup/drop-off dots belong on the map. Endpoint markers used
  // to be drawn for every active ride at once, which turns into a field of dots
  // on a busy board; now only the open ride's two endpoints are drawn. Kept as a
  // ref because updateMapMarkers() is called from fetches and Realtime handlers,
  // not from render.
  const selectedRideIdRef = useRef<string | null>(null);
  // Per-driver-marker glide state: interpolates old→new position over the
  // measured update interval (a `position` broadcast on the fleet topic per
  // location write, ~5s active / ~10s idle) so dots slide instead of teleporting.
  const driverAnimRef = useRef<
    Map<
      string,
      {
        from: google.maps.LatLngLiteral;
        to: google.maps.LatLngLiteral;
        render: google.maps.LatLngLiteral;
        startT: number;
        dur: number;
        lastT: number;
        bearing: number | null;
      }
    >
  >(new Map());
  const driverRafRef = useRef<number | null>(null);
  const mapInitialized = useRef(false);
  // Set the first time the dispatcher pans or zooms. Company framing resolves
  // asynchronously, and re-framing a map someone has already moved reads as the
  // map fighting them.
  const mapUserMovedRef = useRef(false);
  // The company frame, held until the board map is actually on screen. Since
  // sign-in and refresh can now restore straight to a deep link (/settings/...,
  // /analytics/...), the board's map div is often inside a display:none overlay
  // when the frame resolves — and a Google map in a zero-size container neither
  // fits bounds correctly nor reaches "idle", so applying it there produces a
  // frame that is silently wrong by the time you click back to Rides.
  const companyFrameRef = useRef<CompanyFrame | null>(null);
  const frameAppliedRef = useRef(false);
  // This dispatcher's saved opening view, if they have set one. Read once, from
  // localStorage, so `initMap` can apply it SYNCHRONOUSLY: anything later shows
  // a visible neutral -> company frame -> saved view double jump on every load.
  const [savedView, setSavedView] = useState<SavedMapView | null>(() =>
    readSavedView(profile.id),
  );
  // Mirrored into a ref because initMap and maybeApplyCompanyFrame both run
  // from a []-dep effect and would otherwise close over the first value
  // forever. Written only by the two setters below, never during render.
  const savedViewRef = useRef<SavedMapView | null>(savedView);
  const [viewJustSaved, setViewJustSaved] = useState(false);
  const applyCompanyFrameRef = useRef<(() => void) | null>(null);
  const latestDriversForMapRef = useRef<any[] | null>(null);
  // Road-snapped route drawn on-click for the focused ride (snapshot, not live).
  const routePolylineRef = useRef<google.maps.Polyline | null>(null);
  // While an active ride with an assigned driver is open, the map shows only
  // that driver's car. Null = show every online driver.
  const focusedDriverIdRef = useRef<string | null>(null);
  // Driver ids currently on a live ride — drives the busy (amber) car colour.
  const busyDriverIdsRef = useRef<Set<string>>(new Set());
  // Drivers with a passenger aboard: the only ones for whom a silent position
  // means a fault (see lib/presence.ts isRideSilent).
  const inProgressDriverIdsRef = useRef<Set<string>>(new Set());
  // Ids whose last heartbeat is older than the dispatch window; see
  // applyDriverIcon for why they are faded rather than dropped.
  const awayDriverIdsRef = useRef<Set<string>>(new Set());
  // Rendered-icon signature per marker, so we only rebuild/setIcon on a real
  // change (colour, heading bucket or focus) instead of every poll tick.
  const driverIconSigRef = useRef<Map<string, string>>(new Map());
  const driverIconCacheRef = useRef<Map<string, google.maps.Icon>>(new Map());

  const [rides, setRides] = useState<Ride[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  // Real per-driver verdicts for the ride whose assign picker is open, from
  // check-ride-conflicts. Keyed by driver id. Empty until the call returns —
  // the picker is usable immediately and the warnings arrive a beat later.
  const [conflicts, setConflicts] = useState<
    Map<string, { misses: boolean; commitment_at: string; minutes_short: number | null; free_at: string | null }>
  >(new Map());
  const [conflictsLoading, setConflictsLoading] = useState(false);
  // Real drive time + distance to the pickup for the nearest drivers, from the
  // same check-ride-conflicts call. Empty until it answers, and always empty
  // for a ride more than SOON_MINS out (position means nothing that far ahead).
  const [driveTimes, setDriveTimes] = useState<Map<string, { mins: number; km: number }>>(new Map());
  const [confirmHoldAssign, setConfirmHoldAssign] = useState<{
    rideId: string;
    driverId: string;
    name: string;
    scheduledAt: string;
    minutesShort: number | null;
    /** "before": an EARLIER booking of theirs runs into this ride. */
    direction: "after" | "before";
  } | null>(null);
  const [pendingInvites, setPendingInvites] = useState<DriverInvite[]>([]);
  const [stats, setStats] = useState<Stats>({
    activeRides: 0,
    driversOnline: 0,
    completedToday: 0,
    revenueToday: 0,
    revenueWeek: 0,
    revenueMonth: 0,
    avgFare: 0,
    cancelRate: 0,
  });
  const [tab, setTab] = useState<Tab>(
    initialView === "drivers" ? "drivers" : "rides",
  );
  const [showAnalytics, setShowAnalytics] = useState(initialView === "analytics");
  const [showReports, setShowReports] = useState(initialView === "reports");
  const [showDiscounts, setShowDiscounts] = useState(initialView === "discounts");
  const [showSettings, setShowSettings] = useState(initialView === "settings");
  // The app-link pop-up: a modal over the board, not a view — a dispatcher
  // opens it mid-call without losing the ride they are on.
  const [showAppLink, setShowAppLink] = useState(false);
  const [showAnnouncements, setShowAnnouncements] = useState(
    initialView === "announcements",
  );
  const [showMessages, setShowMessages] = useState(initialView === "messages");
  const [showAi, setShowAi] = useState(initialView === "ai");
  const [showAccounts, setShowAccounts] = useState(initialView === "accounts");
  // Business applications waiting for a decision. Dispatch gets no pushes, so
  // this badge on the Accounts icon is the only signal one has arrived.
  const [pendingApplications, setPendingApplications] = useState(0);
  const [driverChatUnreadCount, setDriverChatUnreadCount] = useState(0);

  // ── Driver trail (location history) ─────────────────────────────────────
  // Reuses the main map rather than mounting a second one: a Google Map is
  // expensive, and the shell already keeps this one alive permanently for
  // exactly this reason. While a trail is open the driver-detail panel steps
  // aside so the map underneath is visible again.
  const [trailDriver, setTrailDriver] = useState<any | null>(null);
  const [trailDate, setTrailDate] = useState<string>(() => localDayISO(new Date()));
  const [trail, setTrail] = useState<Trail | null>(null);
  // That day's shifts (driver_shifts, mgcj-app 20261023020000): listed in the
  // panel, and they cap a stop at the end of the shift it fell in.
  const [trailShifts, setTrailShifts] = useState<DriverShift[]>([]);
  const [trailLoading, setTrailLoading] = useState(false);
  const [trailError, setTrailError] = useState<string | null>(null);
  // Scrubber position, in epoch ms. null = show the whole day, no marker.
  const [scrubT, setScrubT] = useState<number | null>(null);
  // Map overlays owned by the trail, kept in a ref so redrawing can remove
  // exactly what it drew. Leaving these to garbage collection does not work —
  // an unreferenced Google overlay stays on the map forever.
  const trailOverlays = useRef<any[]>([]);
  // Read by the marker renderers, which are called from fetches and a 15s poll
  // and so would otherwise close over a stale value. While a trail is open they
  // draw nothing: today's live driver dots and pickup pins sitting on top of
  // Tuesday's trail is not clutter, it is a dispatcher misreading one as the
  // other on the view we are selling as the record.
  const trailDriverRef = useRef<any | null>(null);

  function openTrail(driver: any) {
    trailDriverRef.current = driver;
    hideLiveMarkers();
    setTrailDriver(driver);
    setTrailDate(localDayISO(new Date()));
    setScrubT(null);
    setTrail(null);
  }

  function closeTrail() {
    clearTrailOverlays();
    trailDriverRef.current = null;
    setTrailDriver(null);
    setTrail(null);
    setScrubT(null);
    setTrailError(null);
    // Redraw what was suppressed. The markers were removed from the map, not
    // just hidden, because fetchRides() recreates ride markers wholesale on
    // every refresh anyway — hiding once would have let the 15s poll quietly
    // put them back mid-session.
    fetchAll();
    fetchDrivers();
  }

  function hideLiveMarkers() {
    markersRef.current.forEach((m, k) => {
      m.setMap(null);
      if (!k.startsWith("driver-")) markersRef.current.delete(k);
    });
  }

  function clearTrailOverlays() {
    for (const o of trailOverlays.current) o.setMap(null);
    trailOverlays.current = [];
    scrubMarker.current?.setMap(null);
    scrubMarker.current = null;
  }

  function shiftTrailDate(days: number) {
    // Calendar arithmetic on the date string itself, zone-free.
    const [y, m, d] = trailDate.split("-").map(Number);
    setTrailDate(new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10));
    setScrubT(null);
  }

  useEffect(() => {
    if (!trailDriver) return;
    let cancelled = false;

    (async () => {
      setTrailLoading(true);
      setTrailError(null);
      // Day boundaries on the company's clock, which is the one everyone
      // means when they say "Tuesday" — the column is timestamptz, so this
      // compares correctly whatever the driver's device clock was set to.
      const from = dayStart(trailDate);
      const to = dayStart(trailDate, 1);

      // Shifts that overlap the day, including one still open.
      const shiftsReq = supabase
        .from("driver_shifts")
        .select("started_at, started_estimated, ended_at, end_reason")
        .eq("driver_id", trailDriver.id)
        .lt("started_at", to.toISOString())
        .or(`ended_at.is.null,ended_at.gte.${from.toISOString()}`)
        .order("started_at", { ascending: true });

      const { data, error } = await supabase
        .from("driver_locations")
        .select("recorded_at, lat, lng, ride_id")
        .eq("driver_id", trailDriver.id)
        .gte("recorded_at", from.toISOString())
        .lt("recorded_at", to.toISOString())
        .order("recorded_at", { ascending: true })
        // A full shift is ~2,000 fixes; the ceiling is a guard against pulling
        // a pathological day into the browser, not an expected limit.
        .limit(20000);

      // A failed shifts read only loses the caps and the list; the trail
      // itself still draws.
      const { data: shiftRows } = await shiftsReq;
      if (cancelled) return;
      const shifts = (shiftRows ?? []) as DriverShift[];
      setTrailShifts(shifts);
      if (error) {
        setTrailError(error.message);
        setTrail(null);
      } else {
        setTrail(buildTrail((data ?? []) as TrailFix[], shifts.map(shiftSpan)));
      }
      setTrailLoading(false);
    })();

    return () => { cancelled = true; };
  }, [trailDriver?.id, trailDate]); // eslint-disable-line react-hooks/exhaustive-deps

  // Draw. Redraws wholesale on every change — a trail is a few hundred
  // vertices, and diffing overlays for this would be more code than it saves.
  useEffect(() => {
    const map = googleMapRef.current;
    const google = (window as any).google;
    if (!map || !google) return;
    clearTrailOverlays();
    if (!trailDriver || !trail) return;

    const bounds = new google.maps.LatLngBounds();

    for (const seg of trail.segments) {
      if (seg.points.length < 2) continue;
      const path = seg.points.map((p) => ({ lat: p.lat, lng: p.lng }));
      for (const pt of path) bounds.extend(pt);
      trailOverlays.current.push(
        new google.maps.Polyline({
          path,
          map,
          // On-fare stretches in the brand colour, everything else grey. This
          // is the distinction a dispute actually turns on: "was the meter
          // running while you drove that way".
          strokeColor: seg.rideId ? colorsRef.current.brandFill : "#9A9BA1",
          strokeOpacity: seg.rideId ? 0.95 : 0.7,
          strokeWeight: seg.rideId ? 5 : 3,
          zIndex: seg.rideId ? 2 : 1,
        }),
      );
    }

    trail.stops.forEach((stop, i) => {
      trailOverlays.current.push(
        new google.maps.Marker({
          position: { lat: stop.at.lat, lng: stop.at.lng },
          map,
          zIndex: 3,
          label: { text: String(i + 1), color: "#fff", fontSize: "11px", fontWeight: "700" },
          icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 11,
            fillColor: "#1B1C1F",
            fillOpacity: 1,
            strokeColor: "#fff",
            strokeWeight: 2,
          },
          title: i18next.t("trail.stoppedMin", { count: stop.minutes }),
        }),
      );
      bounds.extend({ lat: stop.at.lat, lng: stop.at.lng });
    });

    if (!bounds.isEmpty()) map.fitBounds(bounds, 60);
  }, [trail, trailDriver, theme]);

  // The scrub marker is its own effect and its own overlay. A range input fires
  // continuously while dragged, and the effect above tears down and rebuilds
  // every polyline and stop marker it drew — doing that per pixel of drag
  // visibly stutters. Nothing above depends on scrubT, so it does not belong in
  // that dependency list.
  const scrubMarker = useRef<any>(null);
  useEffect(() => {
    const map = googleMapRef.current;
    const google = (window as any).google;
    if (!map || !google) return;

    const pos = trail && scrubT != null ? positionAt(trail, scrubT) : null;
    if (!pos) {
      scrubMarker.current?.setMap(null);
      scrubMarker.current = null;
      return;
    }
    const icon = {
      path: google.maps.SymbolPath.CIRCLE,
      scale: 9,
      // Hollow when the nearest fix is far from the scrubbed time: nothing was
      // recorded around then, so this is the last known position rather than
      // where the car was. Drawing it solid would assert something we do not
      // know.
      fillColor: pos.stale ? "#fff" : colorsRef.current.brandFill,
      fillOpacity: 1,
      strokeColor: colorsRef.current.brandFill,
      strokeWeight: 3,
    };
    if (scrubMarker.current) {
      scrubMarker.current.setPosition({ lat: pos.at.lat, lng: pos.at.lng });
      scrubMarker.current.setIcon(icon);
    } else {
      scrubMarker.current = new google.maps.Marker({
        position: { lat: pos.at.lat, lng: pos.at.lng },
        map,
        zIndex: 4,
        icon,
      });
    }
  }, [trail, scrubT, theme]);

  // Overlays must not outlive the view.
  useEffect(() => clearTrailOverlays, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [cancelPendingId, setCancelPendingId] = useState<string | null>(null);
  const [selectedRide, setSelectedRide] = useState<string | null>(null);
  const [selectedDriver, setSelectedDriver] = useState<any | null>(null);
  // Which phone number was just copied from the live-ride card (for feedback).
  const [copiedPhone, setCopiedPhone] = useState<string | null>(null);
  const [detailOverlayActive, setDetailOverlayActive] = useState(false);
  const [driverSearch, setDriverSearch] = useState("");
  const [rideSearch, setRideSearch] = useState("");
  // A ride the board has not loaded, found by its full reference in the DB.
  const [refLookup, setRefLookup] = useState<Ride | null>(null);
  // Company display convention for driver numbers (20260775). Formatting only —
  // the stored value is an int, so changing prefix/padding never renumbers.
  const [driverNumFormat, setDriverNumFormat] = useState({ prefix: "", pad: 0 });
  const [loading, setLoading] = useState(true);
  const [inviteFirst, setInviteFirst] = useState("");
  const [inviteLast, setInviteLast] = useState("");
  const inviteField = usePhoneField();

  const [inviteLoading, setInviteLoading] = useState(false);
  // Per invite card: a text going out, and the last outcome to show under it.
  const [inviteBusy, setInviteBusy] = useState<string | null>(null);
  const [inviteNote, setInviteNote] = useState<{ id: string; text: string; ok: boolean } | null>(null);
  const [bookingOpen, setBookingOpen] = useState(false);
  const bookField = usePhoneField();
  const [bookPassengerName, setBookPassengerName] = useState("");
  const [bookPassengerRegistered, setBookPassengerRegistered] = useState(false);
  // The looked-up passenger's business account, for the badge beside "registered".
  const [bookPassengerAccount, setBookPassengerAccount] = useState<string | null>(null);
  // Business accounts the looked-up passenger is an active member of, and how
  // this booking is billed: "cash", or an account id. The account is listed
  // first but never pre-selected (Victor 2026-12-01): dispatch picks it, so a
  // personal ride is never billed to the business by default.
  // An account ride is booked through book-account-ride, which prices it
  // itself (no discount, no custom price) and checks the account's limits.
  const [bookAccounts, setBookAccounts] = useState<{ account_id: string; account_name: string }[]>([]);
  const [bookBillTo, setBookBillTo] = useState<string>("cash");
  // The number has been looked up, so "no business account" is known and not just unanswered.
  const [bookLookedUp, setBookLookedUp] = useState(false);
  const [bookAccountQuote, setBookAccountQuote] = useState<{
    key: string;
    fare: number;
    fee: number;
    total: number;
    totalCents: number;
  } | null>(null);
  const [bookAccountQuoteError, setBookAccountQuoteError] = useState<string | null>(null);
  // The looked-up passenger, so the fare preview can ask the server about
  // THEIR student discount and their own limits on the picked code.
  const [bookPassengerId, setBookPassengerId] = useState<string | null>(null);
  const [bookPickup, setBookPickup] = useState("");
  const [bookPickupCoords, setBookPickupCoords] = useState<{
    lat: number;
    lng: number;
  } | null>(null);
  const [bookDropoff, setBookDropoff] = useState("");
  const [bookDropoffCoords, setBookDropoffCoords] = useState<{
    lat: number;
    lng: number;
  } | null>(null);
  const [bookFare, setBookFare] = useState("");
  const [bookFareLoading, setBookFareLoading] = useState(false);
  const [bookFareError, setBookFareError] = useState(false);
  const [bookDiscountCode, setBookDiscountCode] = useState("");
  const [discountCodes, setDiscountCodes] = useState<DiscountCodeOption[]>([]);
  const [bookVehicleClassId, setBookVehicleClassId] = useState("");
  // A requirement, not a tier, and never priced — there is no surcharge for
  // accessible service anywhere in this system (20261005010000).
  const [bookWheelchair, setBookWheelchair] = useState(false);
  // Courier (mgcj-app courier-design.md, slice 4). The Ride | Delivery switch
  // shows only while the company has courier on (read when the form opens).
  // A delivery is cash, Standard, no class / wheelchair / discount / account;
  // the sender (the caller) chooses whether a PIN is needed at handover.
  const [courierEnabled, setCourierEnabled] = useState(false);
  const [bookService, setBookService] = useState<"ride" | "delivery">("ride");
  const isDelivery = bookService === "delivery";
  const [bookItemDesc, setBookItemDesc] = useState("");
  const [bookItemSize, setBookItemSize] = useState<ItemSize | "">("");
  const [bookHandling, setBookHandling] = useState("");
  const [bookRecipientName, setBookRecipientName] = useState("");
  const recipientField = usePhoneField();
  const [bookPickupContactName, setBookPickupContactName] = useState("");
  const pickupContactField = usePhoneField();
  const [bookPin, setBookPin] = useState(true);
  const [bookProhibitedAck, setBookProhibitedAck] = useState(false);
  // Why quote-fare refused a delivery (courier_off, no_price), for the message.
  const [bookQuoteRefusal, setBookQuoteRefusal] = useState<string | null>(null);
  // The locked quote behind the price on the form (lib/fareQuote.ts). The ref
  // is what submit reads; the state re-prices the class and the fee preview.
  const [bookFareQuote, setBookFareQuote] = useState<HeldFareQuote | null>(null);
  const bookFareQuoteRef = useRef<HeldFareQuote | null>(null);
  const [bookBaseFare, setBookBaseFare] = useState<number | null>(null);
  // The fare box is the fare BEFORE any discount, whether auto-calculated or
  // typed; the discount and what the passenger pays are shown under it and
  // applied once, at submit. Until 2026-10-25 the box held the discounted fare
  // and submit discounted it again ($20, 10% off: shown $18, saved $17).
  const [bookDiscountLine, setBookDiscountLine] = useState<
    { kind: "ok"; text: string } | { kind: "refused"; text: string } | null
  >(null);
  // "Change price" (mgcj-app booking-fee-design.md): the server's price is the
  // default and is not editable; a different one is an explicit exception with
  // a required reason, recorded on the ride by edit-ride and logged.
  const [bookCustom, setBookCustom] = useState(false);
  const [bookCustomReason, setBookCustomReason] = useState("");
  // The fare after any discount, the booking fee on it, and what the passenger
  // pays in cash (fare + fee, rounded up). Quoted by booking_quote_many(), the
  // server's own formula.
  const [bookQuote, setBookQuote] = useState<{ fare: number; fee: number; pays: number } | null>(null);
  const [vehicleClasses, setVehicleClasses] = useState<VehicleClassOption[]>([]);
  const [bookDriver, setBookDriver] = useState("");
  const [bookScheduled, setBookScheduled] = useState("");
  const [bookLoading, setBookLoading] = useState(false);
  // Read by the quote refresh timer, which outlives the render it was made in.
  const bookLoadingRef = useRef(false);
  bookLoadingRef.current = bookLoading;
  const bookPreviewKeyRef = useRef<string | null>(null);
  const [bookError, setBookError] = useState<string | null>(null);
  const activeRideIdsRef = useRef<string[]>([]);
  const pickupInputRef = useRef<HTMLInputElement>(null);
  const dropoffInputRef = useRef<HTMLInputElement>(null);
  const pickupAutocompleteRef = useRef<any>(null);
  const dropoffAutocompleteRef = useRef<any>(null);
  const [assigningRide, setAssigningRide] = useState<string | null>(null);
  const [rideDetail, setRideDetail] = useState<Ride | null>(null);
  // What the open ride paid towards what the company owes Vellon.
  const ridePayback = useRidePayback(
    rideDetail && isDirectCharge(rideDetail) ? rideDetail.id : null,
    rideDetail?.application_fee_cents,
  );
  // The ride an admin is refunding (company-refund). Its own state, so the
  // refund modal sits over the ride detail and survives it re-syncing.
  const [refundTarget, setRefundTarget] = useState<Ride | null>(null);
  // Hoisted out of the detail-row map so the row label and the warning test
  // cannot disagree — see the comment at the comparison site.
  const settlementLabel = t("rideDetail.settlement");
  const settlementRouteIsWarning = [
    "transfer_failed", "transfer_reversed", "refund_reversed", "refund_review",
    "reversal_failed", "retransfer_failed",
  ].includes(rideDetail?.settlement_route ?? "");

  // Keep the open ride-detail modal in sync with realtime updates to the
  // underlying `rides` array (e.g. a driver declining) instead of only
  // reflecting the snapshot taken at the moment the card was clicked.
  useEffect(() => {
    if (!rideDetail) return;
    const updated = rides.find((r) => r.id === rideDetail.id);
    if (updated && updated !== rideDetail) setRideDetail(updated);
  }, [rides, rideDetail]);
  const [editingRide, setEditingRide] = useState(false);
  const [editPickup, setEditPickup] = useState("");
  const [editPickupCoords, setEditPickupCoords] = useState<{
    lat: number;
    lng: number;
  } | null>(null);
  const [editDropoff, setEditDropoff] = useState("");
  const [editDropoffCoords, setEditDropoffCoords] = useState<{
    lat: number;
    lng: number;
  } | null>(null);
  const [editFare, setEditFare] = useState("");
  const [editFareLoading, setEditFareLoading] = useState(false);
  const [editAddressChanged, setEditAddressChanged] = useState(false);
  // Whether the dispatcher typed the fare themselves. Only a typed fare is sent
  // as an override; otherwise the box is a preview and the server prices.
  const [editFareTouched, setEditFareTouched] = useState(false);
  // A typed fare is a custom price (booking-fee-design.md): it needs a reason,
  // which edit-ride records with who set it and the usual fare.
  const [editCustomReason, setEditCustomReason] = useState("");
  const [editUsualFare, setEditUsualFare] = useState<number | null>(null);
  const [editVehicleClassId, setEditVehicleClassId] = useState("");
  const [editWheelchair, setEditWheelchair] = useState(false);
  const [editVehicleClassTouched, setEditVehicleClassTouched] = useState(false);
  const [editDistanceMetres, setEditDistanceMetres] = useState<number | null>(null);
  const [editPayment, setEditPayment] = useState("");
  const [editScheduled, setEditScheduled] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const editPickupInputRef = useRef<HTMLInputElement>(null);
  const editDropoffInputRef = useRef<HTMLInputElement>(null);
  const editPickupAutocompleteRef = useRef<any>(null);
  const editDropoffAutocompleteRef = useRef<any>(null);
  const [flaggedReviews, setFlaggedReviews] = useState(0);
  const [openReports, setOpenReports] = useState(0);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [alertSound, setAlertSound] = useState(
    () => localStorage.getItem("db-alert-sound") !== "off",
  );
  const [navExpanded, setNavExpanded] = useState(false);
  const [coverageToast, setCoverageToast] = useState<string | null>(null);
  const coverageToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    let attempts = 0;
    const tryInit = () => {
      if (cancelled || mapInitialized.current) return;
      if (!mapRef.current || mapRef.current.offsetHeight === 0) {
        setTimeout(tryInit, 150);
        return;
      }
      if ((window as any).google?.maps) {
        initMap();
        return;
      }
      // A script tag already exists — it's still loading. Poll for google to appear
      // rather than giving up forever (the old code returned and never retried).
      if (document.getElementById("gmaps")) {
        setTimeout(tryInit, 300);
        return;
      }
      attempts += 1;
      const s = document.createElement("script");
      s.id = "gmaps";
      s.src = mapsScriptUrl();
      s.async = true;
      s.onload = () => {
        if (!cancelled) initMap();
      };
      // Without this, any transient failure (network blip, quota, CSP) leaves a dead
      // <script id="gmaps"> in the DOM and the map is stranded until a full page reload.
      // Drop the dead tag and retry with backoff so it self-heals.
      s.onerror = () => {
        s.remove();
        if (!cancelled && attempts < 8) {
          setTimeout(tryInit, Math.min(1000 * attempts, 8000));
        }
      };
      document.head.appendChild(s);
    };
    // Frame the board the moment it is both known and visible, whichever
    // happens last — clientWidth is the direct test for "this div is really on
    // screen", which beats reproducing the six show* booleans.
    function maybeApplyCompanyFrame() {
      const map = googleMapRef.current;
      const frame = companyFrameRef.current;
      if (!map || !frame || frameAppliedRef.current) return;
      if (mapUserMovedRef.current) return;
      // A saved view is this dispatcher's answer to the same question, and it
      // was already applied in initMap. The company frame is the default, and a
      // default does not get to overrule a preference.
      if (savedViewRef.current) { frameAppliedRef.current = true; return; }
      if (!mapRef.current || mapRef.current.clientWidth === 0) return;
      frameAppliedRef.current = true;
      // Floor the zoom at 11 — the fixed zoom this board opened at before it
      // was framed per-company. Fitting the whole service area is right for the
      // editor and wrong here: a dispatch board is for watching cars move down
      // streets, and a company whose areas reach out to an airport or the next
      // county would open on a view where the actual work is a few pixels wide.
      //
      // The CENTRE no longer comes from the union of their areas either, which
      // is what made that case genuinely bad rather than merely wide: the
      // midpoint of {town, airport 60 km out} is farmland, and the floor then
      // held the map there. `prefer: "locality"` asks for the city instead (see
      // fetchCompanyFrame), so the floor now tightens a view that was already
      // pointed at the right place.
      applyFrame(map, frame, { minZoom: 11 });
    }
    applyCompanyFrameRef.current = maybeApplyCompanyFrame;

    function initMap() {
      if (mapInitialized.current || !mapRef.current) return;
      mapInitialized.current = true;
      const home = savedViewRef.current;
      googleMapRef.current = new google.maps.Map(mapRef.current, {
        // A saved view opens exactly where its owner left it, with no
        // intermediate frame. Otherwise: opening values only, and deliberately
        // a wide continental view rather than any particular city — the real
        // frame (this company's city, or their areas) lands a moment later, and
        // a map of the WRONG city in the meantime reads as a bug where a
        // zoomed-out one reads as loading.
        center: home ? { lat: home.lat, lng: home.lng } : NEUTRAL_CENTER,
        zoom: home ? home.zoom : NEUTRAL_ZOOM,
        styles: mapStyle(themeRef.current),
        disableDefaultUI: true,
        zoomControl: true,
      });

      googleMapRef.current.addListener("dragstart", () => {
        mapUserMovedRef.current = true;
      });

      // Frame on the company's own territory rather than on a constant. Unlike
      // the phone apps there is no GPS here to correct a wrong guess, so this
      // is the only thing standing between a dispatcher in another province and
      // a permanent view of the Annapolis Valley.
      if (profile.company_id) {
        fetchCompanyFrame(profile.company_id, { prefer: "locality" })
          .then(frame => {
            // Don't yank the map out from under someone who has already started
            // panning — framing is a starting position, not a leash.
            if (cancelled) return;
            companyFrameRef.current = frame;
            maybeApplyCompanyFrame();
          })
          .catch(() => { /* fallback centre already applied */ });
      }
      // fetchDrivers() commonly resolves before the Maps script/map finish loading,
      // so it has nowhere to draw markers. Flush whatever it last computed now that
      // the map exists, instead of waiting for the next poll/Realtime tick.
      if (latestDriversForMapRef.current) {
        renderDriverMarkers(latestDriversForMapRef.current);
      }
    }
    tryInit();
    return () => {
      cancelled = true;
      if (driverRafRef.current != null) {
        cancelAnimationFrame(driverRafRef.current);
        driverRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (
      !showAnalytics &&
      !showReports &&
      !showDiscounts &&
      !showSettings &&
      !showAnnouncements &&
      !showMessages &&
      !showAi && !showAccounts &&
      !selectedDriver &&
      googleMapRef.current
    ) {
      setTimeout(() => {
        if (googleMapRef.current)
          google.maps.event.trigger(googleMapRef.current, "resize");
        // The board just became visible. If the frame resolved while it was
        // hidden it has not been applied yet — this is the moment it can be.
        applyCompanyFrameRef.current?.();
      }, 50);
    }
  }, [showAnalytics, showReports, showDiscounts, showSettings, showAnnouncements, showMessages, showAi, showAccounts, selectedDriver]);

  // --- the dispatcher's own opening view -------------------------------------
  const flashTimerRef = useRef<number | null>(null);
  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); }, []);

  function saveMapView() {
    const map = googleMapRef.current;
    const c = map?.getCenter();
    const z = map?.getZoom();
    if (!map || !c || z == null) return;
    const view: SavedMapView = { lat: c.lat(), lng: c.lng(), zoom: z };
    try {
      localStorage.setItem(savedViewKey(profile.id), JSON.stringify(view));
    } catch {
      // Private-mode / quota. The view still applies for this session; it just
      // won't survive a reload, which is better than throwing at a click.
    }
    savedViewRef.current = view;
    setSavedView(view);
    setViewJustSaved(true);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setViewJustSaved(false), 1800);
  }

  // Back to the opening view: theirs if they have saved one, the company's
  // otherwise. Re-arming both guards is what lets the company frame run a
  // second time — it is normally once-per-load on purpose.
  function recenterMap(frame: CompanyFrame | null = companyFrameRef.current) {
    const map = googleMapRef.current;
    if (!map) return;
    const home = savedViewRef.current;
    if (home) {
      map.panTo({ lat: home.lat, lng: home.lng });
      map.setZoom(home.zoom);
      return;
    }
    if (!frame) {
      // The frame fetch at init can fail (its .catch is deliberately quiet, so
      // a dead network doesn't strand the board). Without this the crosshair
      // would be a permanent no-op for the rest of the session.
      if (profile.company_id) {
        fetchCompanyFrame(profile.company_id, { prefer: "locality" })
          .then(f => {
            companyFrameRef.current = f;
            frameAppliedRef.current = false;
            mapUserMovedRef.current = false;
            applyCompanyFrameRef.current?.();
          })
          .catch(() => { /* still nothing to centre on */ });
      }
      return;
    }
    frameAppliedRef.current = false;
    mapUserMovedRef.current = false;
    applyCompanyFrameRef.current?.();
  }

  // Mirror the active view into the URL path so a refresh restores it. The first
  // sync (normalizing e.g. "/" to "/rides", or a no-op on a matching deep link)
  // uses replaceState; genuine navigations pushState so back/forward get entries.
  useEffect(() => {
    const view = viewFromState();
    if (segment(0) !== view) {
      // Only on a genuine top-level move — dropping the old page's sub-segment
      // is correct there, and doing nothing when segment 0 already matches is
      // what leaves the sub-segment alone the rest of the time. The page's own
      // useSubView appends its section once it sees this write land.
      navigate(`/${view}`, urlSynced.current ? "push" : "replace");
    }
    urlSynced.current = true;
  }, [
    tab,
    showAnalytics,
    showReports,
    showDiscounts,
    showSettings,
    showAnnouncements,
    showMessages,
    showAi,
    showAccounts,
  ]);

  function openBilling() {
    navigate("/settings/vellon-billing", "push");
    navigateTo("settings");
  }

  // Browser back/forward: apply whatever view the path now points at.
  useEffect(() => {
    const onPop = () => applyView(readViewPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [isAdmin]);

  useEffect(() => {
    fetchAll();
    const i = setInterval(fetchAll, 15000);
    return () => clearInterval(i);
  }, []);

  useEffect(() => {
    fetchStaticConfig();
    const i = setInterval(fetchStaticConfig, 300_000);
    return () => clearInterval(i);
  }, []);

  useEffect(() => {
    const load = () =>
      supabase.rpc("ba_list_applications").then(({ data, error }) => {
        if (error) return;
        setPendingApplications(((data ?? []) as { status: string }[]).filter((a) => a.status === "pending").length);
      });
    load();
    const i = setInterval(load, 60_000);
    return () => clearInterval(i);
  }, []);

  useEffect(() => {
    if (!profile?.company_id) return;
    // rides UPDATE / INSERT are filtered to this company, so Realtime does not
    // check every other tenant's ride writes against this tab. DELETE is left
    // unfiltered: with the DEFAULT replica identity a deleted row carries only
    // its id, so a filtered subscription would never receive one.
    const rideFilter = `company_id=eq.${profile.company_id}`;
    const ch = supabase
      .channel("dashboard-rt")
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "rides", filter: rideFilter },
        (payload) => {
          if (payload.new) {
            setRides((prev) => {
              const existing = prev.find((r) => r.id === (payload.new as any).id);
              const next = prev.map((r) =>
                r.id === (payload.new as any).id
                  ? { ...r, ...(payload.new as any) }
                  : r,
              );
              computeStats(next);
              updateMapMarkers(next);
              if (["completed", "cancelled"].includes((payload.new as any).status)) fetchStats();
              const driverChanged =
                existing && existing.driver_id !== (payload.new as any).driver_id;
              if (!existing || driverChanged) fetchRides();

              // Coverage degradation toast — only for rides within 24 h
              const COV_SEV: Record<string, number> = { covered: 0, at_risk: 1, uncovered: 2 };
              const prevCov    = (existing as any)?.coverage_status ?? "covered";
              const newCov     = (payload.new as any).coverage_status;
              const schedAt    = (payload.new as any).scheduled_at;
              const minsUntil  = schedAt ? (new Date(schedAt).getTime() - Date.now()) / 60_000 : Infinity;
              if (newCov && minsUntil < 24 * 60 && COV_SEV[newCov] > (COV_SEV[prevCov] ?? 0)) {
                // The company's clock, like the ride card beside it (fmtTime
                // defaults to it). Was pinned to Halifax, an hour off for an
                // Ontario company.
                const when = (payload.new as any).scheduled_at
                  ? fmtTime((payload.new as any).scheduled_at, {
                      hour: "numeric", minute: "2-digit",
                    })
                  : null;
                const msg = newCov === "uncovered"
                  ? (when
                      ? t("dispatch.covUncoveredAt", { when })
                      : t("dispatch.covUncovered"))
                  : (when
                      ? t("dispatch.covAtRiskAt", { when })
                      : t("dispatch.covAtRisk"));
                setCoverageToast(msg);
                if (coverageToastTimerRef.current) clearTimeout(coverageToastTimerRef.current);
                coverageToastTimerRef.current = setTimeout(() => setCoverageToast(null), 6000);
              }

              return next;
            });
          }
        },
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "rides", filter: rideFilter },
        () => fetchRides(),
      )
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "rides" },
        () => fetchRides(),
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "ride_reviews" },
        fetchReviewsBadge,
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "ride_reviews" },
        fetchReviewsBadge,
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [profile?.company_id]);

  // Driver changes arrive on the company's private Broadcast topic, sent by
  // the database (mgcj-app trigger drivers_realtime_fanout; design in
  // mgcj-app/.claude/notes/realtime-fanout-design.md). This replaced a
  // postgres_changes watch on every drivers write that answered each GPS fix
  // and heartbeat with fetchDrivers() — four queries, every profile and phone.
  //   position: patch that driver in place, no fetch.
  //   roster:   online/offline, vehicle, numbers, a driver added or removed —
  //             refetch, debounced. Rare.
  // Heartbeats send nothing; the 15s fetchAll keeps last_seen_at fresh.
  useEffect(() => {
    if (!profile?.company_id) return;
    const topic = `fleet:${profile.company_id}`;
    let rosterTimer: ReturnType<typeof setTimeout> | null = null;
    const ch = supabase
      .channel(topic, { config: { private: true } })
      .on("broadcast", { event: "position" }, ({ payload }) => {
        const p = payload as {
          driver_id: string;
          lat: number | null;
          lng: number | null;
          heading: number | null;
          eta_s: number | null;
        };
        // Every position write stamps last_seen_at server-side too.
        const seen = new Date().toISOString();
        const patch = (d: any) =>
          d.id === p.driver_id
            ? {
                ...d,
                current_lat: p.lat,
                current_lng: p.lng,
                heading: p.heading,
                active_ride_eta_seconds: p.eta_s,
                last_seen_at: seen,
              }
            : d;
        setDrivers((prev: any[]) => prev.map(patch));
        setSelectedDriver((prev: any) => (prev ? patch(prev) : prev));
        // The map is drawn from this ref, not from `drivers` state — without
        // the redraw a dot would sit still until the next 15s fetchAll.
        // null until the first fetchDrivers; nothing is drawn yet then.
        if (latestDriversForMapRef.current) {
          const next = latestDriversForMapRef.current.map(patch);
          latestDriversForMapRef.current = next;
          renderDriverMarkers(next);
        }
      })
      .on("broadcast", { event: "roster" }, () => {
        if (rosterTimer) clearTimeout(rosterTimer);
        rosterTimer = setTimeout(fetchDrivers, 400);
      })
      .subscribe((status) => {
        // Broadcast has no replay: refetch on every (re)connect.
        if (status === "SUBSCRIBED") fetchDrivers();
        // An unauthorized private channel fails LOUDLY here and silently
        // everywhere else.
        if (status === "CHANNEL_ERROR") {
          console.warn(
            `[DashboardPage] private channel rejected for ${topic} — ` +
              `check the fleet_broadcast_read policy on realtime.messages`,
          );
        }
      });
    return () => {
      if (rosterTimer) clearTimeout(rosterTimer);
      supabase.removeChannel(ch);
    };
  }, [profile?.company_id]);

  // Keep ref in sync so the polling interval always sees current active ride IDs
  // without needing to be in the dependency array (avoids restarting the interval).
  useEffect(() => {
    activeRideIdsRef.current = rides
      .filter((r) =>
        ["pending", "offered", "assigned", "driver_arriving", "in_progress"].includes(r.status),
      )
      .map((r) => r.id);
  }, [rides]);

  // Poll active ride statuses every 5 s — guarantees bounded updates regardless
  // of Supabase Realtime CDC latency. Was 2s; raised 2026-09-10 because at 2s
  // this one effect was 30 requests/minute per open tab, more than the entire
  // 15s refresh loop, to shave latency nobody was measuring.
  useEffect(() => {
    const interval = setInterval(async () => {
      const ids = activeRideIdsRef.current;
      if (ids.length === 0) return;
      const { data } = await supabase
        .from("rides")
        .select("id, status, driver_id, confirmed_by_driver, fare_final")
        .in("id", ids);
      if (!data) return;
      setRides((prev) => {
        let changed = false;
        const next = prev.map((r) => {
          const fresh = data.find((d: any) => d.id === r.id);
          if (!fresh) return r;
          const driverChanged = fresh.driver_id !== r.driver_id;
          if (driverChanged) fetchRides();
          if (
            fresh.status === r.status &&
            fresh.confirmed_by_driver === (r as any).confirmed_by_driver &&
            fresh.fare_final === r.fare_final &&
            !driverChanged
          )
            return r;
          changed = true;
          return { ...r, ...fresh };
        });
        if (!changed) return prev;
        computeStats(next);
        updateMapMarkers(next);
        return next;
      });
    }, 5000);
    return () => clearInterval(interval);
  }, []);


  // Split in two on purpose (2026-09-10, after the free-tier CPU-credit
  // exhaustion). Everything here used to run every 15s, which meant refetching
  // company pricing, vehicle classes, discount codes and unused invite codes
  // four times a minute forever — config that changes maybe weekly. That is
  // roughly half of the ~14 HTTP requests each cycle made, spent re-reading
  // rows that had not changed since the tab was opened.
  //
  // driver_invites used to carry a note here saying it "also has its own
  // realtime subscription, so its slow poll is a backstop, not the delivery
  // mechanism". That was backwards: the table is not in the supabase_realtime
  // publication, so the subscription never fired once and this poll has always
  // been the only delivery mechanism. Subscription removed rather than the
  // table published — an invite code is the only gate on driver registration,
  // and broadcasting the unused ones to every admin session buys a second
  // dispatcher a 4-minute head start on a list they did not change.
  //
  // Nobody actually waits: createInvite and revokeInvite both refetch straight
  // away, so the admin who made the change sees it immediately. Only another
  // admin's already-open tab is on the 5-minute cadence.
  async function fetchAll() {
    await Promise.all([
      fetchRides(),
      fetchStats(),
      fetchDrivers(),
      fetchReviewsBadge(),
      fetchReportsBadge(),
    ]);
    setLoading(false);
  }

  /** Slow-changing config. Fetched on mount and rarely after. */
  async function fetchStaticConfig() {
    await Promise.all([
      fetchInvites(),
      fetchDiscountCodes(),
      fetchVehicleClasses(),
      fetchCompanyPricing(),
    ]);
  }

  async function fetchCompanyPricing() {
    if (!profile?.company_id) return;
    const { data } = await supabase
      .from("companies")
      .select("driver_number_prefix, driver_number_pad")
      .eq("id", profile.company_id)
      .maybeSingle();
    setDriverNumFormat({
      prefix: data?.driver_number_prefix ?? "",
      pad: data?.driver_number_pad ?? 0,
    });
  }

  // The booking form's dropdown is reloaded each time the form opens: loaded
  // once at sign-in, a code made since on the Discounts page was missing from
  // it until the page was refreshed.
  useEffect(() => {
    if (bookingOpen) fetchDiscountCodes();
  }, [bookingOpen]);

  // Courier on/off, read each time the form opens (an admin may have just
  // switched it in Settings). Its own query: on a project without the courier
  // migration it errors, and that must only mean "no delivery switch".
  useEffect(() => {
    if (!bookingOpen || !profile?.company_id) return;
    let cancelled = false;
    void supabase
      .from("companies")
      .select("courier_enabled")
      .eq("id", profile.company_id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        const on = !error && (data as { courier_enabled?: boolean } | null)?.courier_enabled === true;
        setCourierEnabled(on);
        if (!on) setBookService("ride");
      });
    return () => {
      cancelled = true;
    };
  }, [bookingOpen, profile?.company_id]);

  async function fetchDiscountCodes() {
    if (!profile?.company_id) return;
    const { data } = await supabase
      .from("discount_codes")
      .select("id, code, label, amount_type, amount, starts_at, ends_at, active")
      .eq("company_id", profile.company_id)
      .eq("active", true)
      .order("code", { ascending: true });
    setDiscountCodes(data ?? []);
  }

  async function fetchVehicleClasses() {
    if (!profile?.company_id) return;
    const { data } = await supabase
      .from("vehicle_classes")
      .select("id, name, capacity, surcharge_percent, is_active, display_order, restricted")
      .eq("company_id", profile.company_id)
      .eq("is_active", true)
      .order("display_order", { ascending: true });
    setVehicleClasses(data ?? []);
  }

  async function fetchStats() {
    const monthStart = startOfMonth().toISOString();
    const { data } = await supabase
      .from("rides")
      .select("status, fare_final, fare_estimate, created_at")
      .eq("company_id", profile.company_id)
      .gte("created_at", monthStart);
    if (!data) return;
    const now = new Date();
    const todayStart = startOfToday(now);
    const weekStart = new Date(now.getTime() - 7 * 86_400_000);
    const fare = (r: any) => r.fare_final ?? r.fare_estimate ?? 0;
    const sum = (arr: any[]) => arr.reduce((s, r) => s + fare(r), 0);
    const completedToday = data.filter((r) => r.status === "completed" && new Date(r.created_at) >= todayStart);
    const completedWeek = data.filter((r) => r.status === "completed" && new Date(r.created_at) >= weekStart);
    const completedMonth = data.filter((r) => r.status === "completed");
    const total = data.filter((r) => ["completed", "cancelled"].includes(r.status));
    const cancelled = data.filter((r) => r.status === "cancelled");
    setStats((prev) => ({
      ...prev,
      completedToday: completedToday.length,
      revenueToday: sum(completedToday),
      revenueWeek: sum(completedWeek),
      revenueMonth: sum(completedMonth),
      avgFare: completedMonth.length ? sum(completedMonth) / completedMonth.length : 0,
      cancelRate: total.length ? (cancelled.length / total.length) * 100 : 0,
    }));
  }

  async function batchProfiles(
    ids: string[],
  ): Promise<
    Map<string, { name: string; phone: string; avatar_url: string | null }>
  > {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map();

    // Two calls, not one: 20260765 withholds `phone` from the client roles
    // entirely, so naming it in the select would fail the whole query rather
    // than omit the column. Numbers come from profile_phones(), a definer
    // function that re-checks entitlement per id — dispatch reading a
    // passenger's number is real work, but only for their OWN company's people.
    // Batched rather than per-row because this feeds a live board that refreshes.
    const [rowsRes, phonesRes] = await Promise.all([
      supabase.from("profiles").select("id, name, avatar_url").in("id", unique),
      supabase.rpc("profile_phones", { p_profile_ids: unique }),
    ]);
    if (phonesRes.error) {
      console.error("[batchProfiles] phone lookup failed:", phonesRes.error);
    }
    const phoneById = new Map<string, string>();
    (phonesRes.data ?? []).forEach((r: any) => {
      if (r?.phone) phoneById.set(r.id, r.phone);
    });

    const map = new Map<
      string,
      { name: string; phone: string; avatar_url: string | null }
    >();
    (rowsRes.data ?? []).forEach((p: any) =>
      map.set(p.id, {
        name: p.name ?? "—",
        // "" when the RPC declines: a dispatcher who may not see this person
        // gets a blank field, not a broken board.
        phone: phoneById.get(p.id) ?? "",
        avatar_url: p.avatar_url ?? null,
      }),
    );
    return map;
  }

  /** Open a ride's detail by id: from the board, or fetched (a delivery's
   *  linked return ride may be older than the board's 150). */
  async function openRideById(id: string) {
    const onBoard = rides.find((r) => r.id === id);
    if (onBoard) {
      setRideDetail(onBoard);
      return;
    }
    const { data } = await supabase.from("rides").select("*").eq("id", id).maybeSingle();
    if (!data) return;
    const [profileMap, deliveryMap] = await Promise.all([
      batchProfiles([data.passenger_id, data.driver_id].filter(Boolean)),
      fetchDeliveries([data]),
    ]);
    setRideDetail({
      ...data,
      delivery: deliveryMap.get(data.id) ?? null,
      passenger: profileMap.get(data.passenger_id) ?? null,
      driver: data.driver_id ? { profile: profileMap.get(data.driver_id) ?? null } : null,
    } as Ride);
  }

  /** Courier: each delivery's ride_deliveries row, by ride id. Queried only
   *  when there is a delivery, so a project without the courier tables never
   *  sees the call. A failure leaves `delivery` unset (the panel says
   *  loading) rather than breaking the board. */
  async function fetchDeliveries(rows: any[]): Promise<Map<string, RideDelivery>> {
    const ids = rows.filter((r) => r.service_type === "delivery").map((r) => r.id);
    const map = new Map<string, RideDelivery>();
    if (ids.length === 0) return map;
    const { data, error } = await supabase.from("ride_deliveries").select(RIDE_DELIVERY_COLUMNS).in("ride_id", ids);
    if (error) console.error("[fetchDeliveries]", error.message);
    ((data ?? []) as unknown as RideDelivery[]).forEach((d) => map.set(d.ride_id, d));
    return map;
  }

  async function fetchRides() {
    const { data } = await supabase
      .from("rides")
      .select("*")
      .eq("company_id", profile.company_id)
      .order("created_at", { ascending: false })
      .limit(150);
    if (!data) return;
    const passengerIds = data.map((r: any) => r.passenger_id).filter(Boolean);
    const driverIds = data.map((r: any) => r.driver_id).filter(Boolean);
    const [profileMap, deliveryMap] = await Promise.all([
      batchProfiles([...passengerIds, ...driverIds]),
      fetchDeliveries(data),
    ]);
    const enriched = data.map((ride: any) => ({
      ...ride,
      delivery: deliveryMap.get(ride.id) ?? null,
      passenger: profileMap.get(ride.passenger_id) ?? null,
      driver: ride.driver_id
        ? { profile: profileMap.get(ride.driver_id) ?? null }
        : null,
    }));
    setRides(enriched);
    updateMapMarkers(enriched);
    computeStats(enriched);
  }

  async function fetchDrivers() {
    const { data } = await supabase
      .from("drivers")
      .select("*")
      .order("is_active", { ascending: false });
    if (!data) return;
    const driverIds = data.map((d: any) => d.id);
    const [profileMap, classesRes] = await Promise.all([
      batchProfiles(driverIds),
      profile?.company_id
        ? supabase.from("vehicle_classes").select("id, name").eq("company_id", profile.company_id)
        : Promise.resolve({ data: [] }),
    ]);
    const classNameMap = new Map<string, string>(
      ((classesRes as any).data ?? []).map((c: any) => [c.id, c.name])
    );

    // Fetch account-status fields separately so a schema-cache miss on new columns
    // can't break the name/phone/avatar lookups in batchProfiles.
    const { data: statusRows, error: statusError } = await supabase
      .from("profiles")
      .select("id, is_active, deactivation_pending, deleted_at")
      .in("id", driverIds);
    if (statusError) console.error("[fetchDrivers] status query failed:", statusError);
    const statusMap = new Map<string, { is_active: boolean; deactivation_pending: boolean; deleted_at: string | null }>();
    statusRows?.forEach((p: any) =>
      statusMap.set(p.id, {
        is_active: p.is_active ?? true,
        deactivation_pending: p.deactivation_pending ?? false,
        deleted_at: p.deleted_at ?? null,
      }),
    );

    const enriched = data.map((d: any) => ({
      ...d,
      vehicle_class_name: d.vehicle_class_id ? (classNameMap.get(d.vehicle_class_id) ?? null) : null,
      profile: profileMap.get(d.id)
        ? { ...profileMap.get(d.id), ...(statusMap.get(d.id) ?? { is_active: true, deactivation_pending: false, deleted_at: null }) }
        : null,
    }));

    // If the status query failed entirely, preserve whatever is_active state
    // is already in local state rather than overwriting with the true fallback.
    const statusQueryFailed = !!statusError || statusMap.size === 0;

    setDrivers((prevDrivers: any[]) => {
      if (!statusQueryFailed) return enriched;
      const prevMap = new Map(prevDrivers.map((d: any) => [d.id, d]));
      return enriched.map((d: any) => {
        const prev = prevMap.get(d.id);
        if (prev?.profile && d.profile) {
          return { ...d, profile: { ...d.profile, is_active: prev.profile.is_active ?? true, deactivation_pending: prev.profile.deactivation_pending ?? false, deleted_at: prev.profile.deleted_at ?? null } };
        }
        return d;
      });
    });
    setStats((s) => ({
      ...s,
      // Every online driver, including "away" (app backgrounded, car parked):
      // dispatch offers to them like anyone else since 2026-10-23 (mgcj-app
      // _shared/presence.ts), so leaving them out undercounted a fleet waiting
      // at its stands. A driver who has really gone is set offline by offer
      // strikes or shift auto-end, which is what takes them off this number.
      driversOnline: enriched.filter((d: any) => driverPresence(d) !== "offline").length,
    }));
    setSelectedDriver((prev: any) => {
      if (!prev) return null;
      const next = enriched.find((d: any) => d.id === prev.id);
      if (!next) return prev;
      // If status query failed, preserve the optimistic is_active we already have
      if (statusQueryFailed && next.profile && prev.profile) {
        return { ...next, profile: { ...next.profile, is_active: prev.profile.is_active ?? true, deactivation_pending: prev.profile.deactivation_pending ?? false } };
      }
      return next;
    });
    latestDriversForMapRef.current = enriched;
    renderDriverMarkers(enriched);
  }

  // --- Driver car icons ----------------------------------------------------
  // Cars are drawn as an SVG puck (data-URI icon rather than a Symbol path so
  // the ring/shadow/glyph can each carry their own colour). Green = free,
  // amber = on a live ride; deliberately outside the pickup-blue/dropoff-brand
  // ride-endpoint palette so a car never reads as a ride marker.
  // Fixed across themes (the dark palette's values): a white-ringed puck reads
  // on both maps, and a theme change would otherwise have to rebuild every car.
  const DRIVER_COLOR_FREE = "#1EA379";
  const DRIVER_COLOR_BUSY = "#F59E0B";

  // Material "directions_car", 24x24 viewBox — centred by the wrapping
  // transform below.
  // An SVG path, not copy.
  const CAR_GLYPH_PATH = // i18n-ok
    "M18.92 6.01C18.72 5.42 18.16 5 17.5 5h-11c-.66 0-1.21.42-1.42 1.01L3 12v8c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h12v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-8l-2.08-5.99zM6.5 16c-.83 0-1.5-.67-1.5-1.5S5.67 13 6.5 13s1.5.67 1.5 1.5S7.33 16 6.5 16zm11 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zM5 11l1.5-4.5h11L19 11H5z";

  function buildCarIcon(
    color: string,
    bearing: number | null,
    focused: boolean,
  ): google.maps.Icon {
    const size = focused ? 52 : 42;
    const cacheKey = `${color}|${bearing ?? "x"}|${size}`;
    const hit = driverIconCacheRef.current.get(cacheKey);
    if (hit) return hit;

    // Heading wedge rides on the outside of the ring; omitted entirely until
    // the driver has moved far enough for a bearing to mean anything.
    const pointer =
      bearing == null
        ? ""
        : `<g transform="rotate(${bearing} 24 24)"><path d="M24 1.2 L29 8.8 L19 8.8 Z" fill="#fff"/></g>`;

    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 48 48">` +
      `<defs><filter id="ds" x="-50%" y="-50%" width="200%" height="200%">` +
      `<feDropShadow dx="0" dy="1.5" stdDeviation="1.7" flood-color="#000" flood-opacity="0.45"/>` +
      `</filter></defs>` +
      `<g filter="url(#ds)">` +
      pointer +
      `<circle cx="24" cy="24" r="12.6" fill="${color}" stroke="#fff" stroke-width="2.4"/>` +
      `</g>` +
      `<g transform="translate(24 24) scale(0.74) translate(-12 -12)" fill="#fff">` +
      `<path d="${CAR_GLYPH_PATH}"/>` +
      `</g>` +
      `</svg>`;

    const icon: google.maps.Icon = {
      url: "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg),
      scaledSize: new google.maps.Size(size, size),
      anchor: new google.maps.Point(size / 2, size / 2),
    };
    driverIconCacheRef.current.set(cacheKey, icon);
    return icon;
  }

  // Repaint one car if (and only if) its colour/heading/focus actually changed.
  function applyDriverIcon(key: string) {
    const m = markersRef.current.get(key);
    if (!m) return;
    const id = key.slice("driver-".length);
    const busy = busyDriverIdsRef.current.has(id);
    const focused = focusedDriverIdRef.current === id;
    const bearing = driverAnimRef.current.get(key)?.bearing ?? null;
    // Faded only for a driver ON A RIDE whose position has stopped (see
    // isRideSilent) — the one case where an old position is a fault. An idle
    // driver with an old position is parked, and is drawn normally.
    const away = awayDriverIdsRef.current.has(id);
    const sig = `${busy}|${focused}|${away}|${bearing ?? "x"}`;
    if (driverIconSigRef.current.get(key) === sig) return;
    driverIconSigRef.current.set(key, sig);
    m.setIcon(
      buildCarIcon(busy ? DRIVER_COLOR_BUSY : DRIVER_COLOR_FREE, bearing, focused),
    );
    m.setOpacity(away ? 0.45 : 1);
    m.setZIndex(focused ? 300 : busy ? 200 : away ? 50 : 100);
  }

  function refreshDriverIcons() {
    markersRef.current.forEach((_m, k) => {
      if (k.startsWith("driver-")) applyDriverIcon(k);
    });
  }

  function renderDriverMarkers(enriched: any[]) {
    if (!googleMapRef.current) return;
    if (trailDriverRef.current) return; // a trail owns the map; see hideLiveMarkers
    const focus = focusedDriverIdRef.current;
    awayDriverIdsRef.current = new Set(
      enriched
        .filter((d: any) => inProgressDriverIdsRef.current.has(d.id) && isRideSilent(d))
        .map((d: any) => d.id),
    );
    enriched
      .filter((d: any) => d.is_active && d.current_lat && d.current_lng)
      .forEach((d: any) => {
        const key = `driver-${d.id}`;
        const pos = { lat: d.current_lat!, lng: d.current_lng! };
        if (!markersRef.current.has(key)) {
          const m = new google.maps.Marker({
            position: pos,
            // Don't flash a car onto the map if a different driver is focused.
            map: !focus || focus === d.id ? googleMapRef.current! : null,
            title: d.profile?.name ?? t("common.driver"),
            // Recolouring/rotating icons repaint poorly in the shared optimized
            // canvas; each car gets its own element instead.
            optimized: false,
          });
          markersRef.current.set(key, m);
        }
        animateDriverTo(key, pos);
        applyDriverIcon(key);
      });
    applyDriverVisibility();
  }

  // Single place that decides which driver cars are on the map: drops markers
  // for drivers who went offline/lost their fix, and hides everyone but the
  // focused driver while an active ride is open.
  function applyDriverVisibility() {
    const focus = focusedDriverIdRef.current;
    const live = new Set(
      (latestDriversForMapRef.current ?? [])
        .filter((d: any) => d.is_active && d.current_lat && d.current_lng)
        .map((d: any) => `driver-${d.id}`),
    );
    markersRef.current.forEach((m, k) => {
      if (!k.startsWith("driver-")) return;
      if (!live.has(k)) {
        m.setMap(null);
        markersRef.current.delete(k);
        driverAnimRef.current.delete(k);
        driverIconSigRef.current.delete(k);
        return;
      }
      const visible = !focus || k === `driver-${focus}`;
      m.setMap(visible ? googleMapRef.current : null);
      applyDriverIcon(k);
    });
  }

  async function fetchInvites() {
    const { data: pending } = await supabase
      .from("driver_invites")
      .select("*")
      .eq("used", false)
      .eq("company_id", profile.company_id)
      .order("created_at", { ascending: false });
    if (pending) setPendingInvites(pending);
  }

  async function fetchReviewsBadge() {
    const { data } = await supabase
      .from("ride_reviews")
      .select("id")
      .lte("rating", 2)
      .eq("reviewed_by_dispatch", false);
    setFlaggedReviews(data?.length ?? 0);
  }

  async function fetchReportsBadge() {
    const { data } = await supabase
      .from("driver_reports")
      .select("id")
      .eq("status", "open");
    setOpenReports(data?.length ?? 0);
  }

  function computeStats(rideData: Ride[]) {
    const active = rideData.filter((r) =>
      ["pending", "offered", "assigned", "driver_arriving", "in_progress"].includes(r.status),
    );
    setStats((prev) => ({ ...prev, activeRides: active.length }));
  }

  // --- Smooth driver-marker gliding (rAF lerp) -----------------------------
  const ANIM_MIN_MS = 1500;
  const ANIM_MAX_MS = 12000;
  const ANIM_SNAP_M = 1000; // teleport / GPS spike → snap, don't glide across it
  const BEARING_MIN_M = 12; // below this a "move" is just GPS jitter

  function metersBetween(
    a: google.maps.LatLngLiteral,
    b: google.maps.LatLngLiteral,
  ): number {
    const R = 6371000;
    const dLat = ((b.lat - a.lat) * Math.PI) / 180;
    const dLng = ((b.lng - a.lng) * Math.PI) / 180;
    const lat = (((a.lat + b.lat) / 2) * Math.PI) / 180;
    const x = dLng * Math.cos(lat);
    return Math.sqrt(dLat * dLat + x * x) * R;
  }

  // Compass bearing a→b, bucketed to 15° so a turning car doesn't churn
  // through icon swaps (each one is a real DOM image change).
  function bearingBetween(
    a: google.maps.LatLngLiteral,
    b: google.maps.LatLngLiteral,
  ): number {
    const rad = Math.PI / 180;
    const p1 = a.lat * rad;
    const p2 = b.lat * rad;
    const dl = (b.lng - a.lng) * rad;
    const y = Math.sin(dl) * Math.cos(p2);
    const x =
      Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    const deg = (Math.atan2(y, x) / rad + 360) % 360;
    return (Math.round(deg / 15) * 15) % 360;
  }

  function tickDriverAnims() {
    const now = performance.now();
    let active = false;
    driverAnimRef.current.forEach((a, key) => {
      const marker = markersRef.current.get(key);
      if (!marker) return;
      const t = a.dur <= 0 ? 1 : Math.min(1, (now - a.startT) / a.dur);
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // easeInOutQuad
      a.render = {
        lat: a.from.lat + (a.to.lat - a.from.lat) * e,
        lng: a.from.lng + (a.to.lng - a.from.lng) * e,
      };
      marker.setPosition(a.render);
      if (t < 1) active = true;
    });
    driverRafRef.current = active
      ? requestAnimationFrame(tickDriverAnims)
      : null;
  }

  // Move a driver marker to `pos`, gliding from its current on-screen position.
  function animateDriverTo(key: string, pos: google.maps.LatLngLiteral) {
    const now = performance.now();
    const a = driverAnimRef.current.get(key);
    if (!a) {
      driverAnimRef.current.set(key, {
        from: pos,
        to: pos,
        render: pos,
        startT: now,
        dur: 0,
        lastT: now,
        bearing: null,
      });
      return;
    }
    // A parked car's GPS wanders a few metres every tick — only re-aim the
    // heading wedge on real movement, and keep the last heading otherwise
    // (including across a snap, where the direction is meaningless).
    const moved = metersBetween(a.to, pos);
    if (moved > BEARING_MIN_M && moved < ANIM_SNAP_M) {
      a.bearing = bearingBetween(a.to, pos);
    }
    if (metersBetween(a.render, pos) > ANIM_SNAP_M) {
      a.from = pos;
      a.to = pos;
      a.render = pos;
      a.startT = now;
      a.dur = 0;
    } else {
      a.from = { ...a.render }; // restart from where it visibly is right now
      a.to = pos;
      a.startT = now;
      a.dur = Math.min(ANIM_MAX_MS, Math.max(ANIM_MIN_MS, now - a.lastT));
    }
    a.lastT = now;
    applyDriverIcon(key);
    if (driverRafRef.current == null) {
      driverRafRef.current = requestAnimationFrame(tickDriverAnims);
    }
  }

  function updateMapMarkers(rideData: Ride[]) {
    if (trailDriverRef.current) return; // a trail owns the map; see hideLiveMarkers
    // Computed above the map guard: rides commonly load before the map does,
    // and the map-init flush of renderDriverMarkers needs this to already be
    // right or every car paints green until the next rides tick.
    inProgressDriverIdsRef.current = new Set(
      rideData
        .filter((r) => r.driver_id && r.status === "in_progress")
        .map((r) => r.driver_id as string),
    );
    busyDriverIdsRef.current = new Set(
      rideData
        .filter(
          (r) =>
            r.driver_id &&
            ["assigned", "driver_arriving", "in_progress"].includes(r.status),
        )
        .map((r) => r.driver_id as string),
    );
    if (!googleMapRef.current) return;
    refreshDriverIcons();
    markersRef.current.forEach((m, k) => {
      if (!k.startsWith("driver-")) {
        m.setMap(null);
        markersRef.current.delete(k);
      }
    });
    rideData
      .filter(
        (r) =>
          r.id === selectedRideIdRef.current &&
          [
            "pending",
            "offered",
            "assigned",
            "driver_arriving",
            "in_progress",
          ].includes(r.status),
      )
      .forEach((ride) => {
        const mk1 = new google.maps.Marker({
          position: { lat: ride.pickup_lat, lng: ride.pickup_lng },
          map: googleMapRef.current!,
          title: `${t("analytics.col.pickup")}: ${ride.pickup_address}`,
          icon: ridePinIcon("pickup"),
        });
        const mk2 = new google.maps.Marker({
          position: { lat: ride.dropoff_lat, lng: ride.dropoff_lng },
          map: googleMapRef.current!,
          title: `${t("analytics.col.dropoff")}: ${ride.dropoff_address}`,
          icon: ridePinIcon("dropoff"),
        });
        markersRef.current.set(`pickup-${ride.id}`, mk1);
        markersRef.current.set(`dropoff-${ride.id}`, mk2);
      });
  }

  // Pickup in the status blue, drop-off in the brand colour, matching the
  // live card's stop dots and the route line. Read through colorsRef so a
  // theme change can repaint the pins already on the map.
  function ridePinIcon(kind: "pickup" | "dropoff") {
    const c = colorsRef.current;
    return {
      path: google.maps.SymbolPath.CIRCLE,
      scale: 7,
      fillColor: kind === "pickup" ? c.blue : c.brandFill,
      fillOpacity: 1,
      strokeColor: "#fff",
      strokeWeight: 1.5,
    };
  }

  // A theme change restyles what is already drawn: the map is never
  // unmounted, so nothing else would repaint it.
  useEffect(() => {
    const map = googleMapRef.current;
    if (!map || typeof google === "undefined") return;
    map.setOptions({ styles: mapStyle(theme) });
    routePolylineRef.current?.setOptions({ strokeColor: colors.brandFill });
    markersRef.current.forEach((m, key) => {
      if (key.startsWith("pickup-")) m.setIcon(ridePinIcon("pickup"));
      else if (key.startsWith("dropoff-")) m.setIcon(ridePinIcon("dropoff"));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

  function clearRouteOverlay() {
    if (routePolylineRef.current) {
      routePolylineRef.current.setMap(null);
      routePolylineRef.current = null;
    }
  }

  function drawRouteOverlay(path: google.maps.LatLng[] | google.maps.LatLngLiteral[]) {
    if (!googleMapRef.current) return;
    clearRouteOverlay();
    routePolylineRef.current = new google.maps.Polyline({
      path,
      map: googleMapRef.current,
      strokeColor: colorsRef.current.brandFill,
      strokeOpacity: 0.9,
      strokeWeight: 4,
    });
  }

  function copyPhone(phone: string) {
    navigator.clipboard?.writeText(phone).then(() => {
      setCopiedPhone(phone);
      setTimeout(
        () => setCopiedPhone((p) => (p === phone ? null : p)),
        1500,
      );
    });
  }

  function focusRideOnMap(ride: Ride) {
    if (!googleMapRef.current) return;
    setSelectedRide(ride.id);
    setRideDetail(ride);

    const map = googleMapRef.current;
    const pickup = { lat: ride.pickup_lat, lng: ride.pickup_lng };
    const dropoff = { lat: ride.dropoff_lat, lng: ride.dropoff_lng };
    // Live driver position (if this ride has an assigned, located driver).
    const drv = ride.driver_id
      ? drivers.find((d) => d.id === ride.driver_id)
      : null;
    const driverPos =
      drv && (drv as any).current_lat && (drv as any).current_lng
        ? { lat: (drv as any).current_lat, lng: (drv as any).current_lng }
        : null;

    // Phase-aware geometry: for a ride in progress the pickup is history — the
    // relevant leg is the car's live position → drop-off. Before pickup, show
    // driver → pickup → drop-off (or just pickup → drop-off if no driver yet).
    const inProgress = ride.status === "in_progress";
    const origin = driverPos ?? pickup;
    const dest = dropoff;

    // Frame the relevant points.
    const bounds = new google.maps.LatLngBounds();
    bounds.extend(origin);
    bounds.extend(dest);
    if (!inProgress) bounds.extend(pickup);
    if (driverPos) bounds.extend(driverPos);
    map.fitBounds(bounds, 80);

    // Road-snapped line (lib/rideRoute.ts): the ride's stored route, plus one
    // Routes call for driver → pickup per (ride, driver). Straight-line
    // fallback if the key isn't authorized for Routes or the request fails.
    const fallbackPath = inProgress
      ? [origin, dest]
      : driverPos
        ? [origin, pickup, dest]
        : [pickup, dest];
    const token = ++routeSnapshotToken.current;
    void routeSnapshot(ride, inProgress, driverPos, pickup, dropoff).then((path) => {
      if (token !== routeSnapshotToken.current) return; // another ride was opened
      drawRouteOverlay(path ?? fallbackPath);
    });
  }

  async function routeSnapshot(
    ride: Ride,
    inProgress: boolean,
    driverPos: google.maps.LatLngLiteral | null,
    pickup: google.maps.LatLngLiteral,
    dropoff: google.maps.LatLngLiteral,
  ): Promise<google.maps.LatLngLiteral[] | null> {
    try {
      const stored = await loadStoredRoute(ride.id, dropoff);
      if (inProgress) {
        if (stored) return driverPos ? cutAt(stored, driverPos).path : stored;
        return driverPos ? await computePath(driverPos, dropoff) : null;
      }
      if (!driverPos || !ride.driver_id) return stored ?? (await computePath(pickup, dropoff));
      if (!stored) return await computePath(driverPos, dropoff, [pickup]);
      const leg = await pickupLeg(ride.id, ride.driver_id, driverPos, pickup);
      return leg ? [...leg, ...stored] : stored;
    } catch (e) {
      // A REQUEST_DENIED here means the dashboard's Maps key isn't authorized
      // for the Routes API — enable "Routes API" and add it to the key.
      console.warn("[route] route snapshot failed; drawing straight line", e);
      return null;
    }
  }

  // The route overlay only belongs to an open *active*-ride detail. Drop it when
  // the panel closes or switches to a Recent (completed/cancelled) ride.
  useEffect(() => {
    const active =
      rideDetail &&
      ["pending", "offered", "assigned", "driver_arriving", "in_progress"].includes(
        rideDetail.status,
      );
    if (!active) {
      clearRouteOverlay();
      if (!rideDetail) setSelectedRide(null);
    }
    // Solo the assigned driver while an active ride is open. A ride with no
    // driver yet keeps every car visible — dispatch is about to pick one.
    focusedDriverIdRef.current = active ? (rideDetail!.driver_id ?? null) : null;
    applyDriverVisibility();
    // Endpoint dots follow the open ride, so the selection change itself has to
    // repaint them — the fetch/Realtime path that normally calls this may not
    // fire again for seconds.
    selectedRideIdRef.current = active ? rideDetail!.id : null;
    updateMapMarkers(rides);
  }, [rideDetail]);

  // Drivers who ride, slice 6: the code is made by the server
  // (create_driver_invite: unambiguous alphabet, 7-day expiry), never here.
  // driver_invites.phone is what the driver's sign-in is matched against, so
  // the country on the phone field has to be the one they will sign in with.
  async function createInvite(e: React.FormEvent) {
    e.preventDefault();
    const first = inviteFirst.trim(), last = inviteLast.trim();
    if (!first || !last || !inviteField.national.trim()) {
      alert(t("drivers.inviteNeedsName"));
      return;
    }
    const e164Phone = inviteField.e164;
    if (!e164Phone) {
      alert(t("drivers.inviteInvalidPhone"));
      return;
    }
    setInviteLoading(true);
    const { data, error } = await supabase.rpc("create_driver_invite", {
      p_first_name: first, p_last_name: last, p_phone: e164Phone,
    });
    setInviteLoading(false);
    if (error) {
      alert(error.message);
      return;
    }
    const res = data as { ok: boolean; reason?: string; invite?: DriverInvite };
    if (!res?.ok) {
      if (res?.reason === "invite_pending" && res.invite) {
        setInviteNote({ id: res.invite.id, text: t("drivers.invitePending"), ok: false });
        fetchInvites();
        return;
      }
      alert(t(`drivers.createRefusal.${res?.reason ?? "failed"}`, { defaultValue: t("drivers.createRefusal.failed") }));
      return;
    }
    setInviteFirst("");
    setInviteLast("");
    inviteField.clear();
    fetchInvites();
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "invite.created",
      details: { code: res.invite!.code, name: `${first} ${last}`, phone: e164Phone },
    });
  }

  // Text the invite link (send-driver-invite). An expired invite is renewed
  // first (new code, new 7 days; the old code dies), then texted: "Resend".
  async function textInvite(invite: DriverInvite) {
    setInviteBusy(invite.id);
    setInviteNote(null);
    let target = invite;
    const expired = new Date(invite.expires_at).getTime() <= Date.now();
    if (expired) {
      const { data, error } = await supabase.rpc("renew_driver_invite", { p_invite_id: invite.id });
      const res = data as { ok: boolean; reason?: string; invite?: DriverInvite } | null;
      if (error || !res?.ok || !res.invite) {
        setInviteBusy(null);
        setInviteNote({ id: invite.id, text: t(`drivers.textRefusal.${res?.reason ?? "failed"}`, { defaultValue: t("drivers.textRefusal.failed") }), ok: false });
        fetchInvites();
        return;
      }
      target = res.invite;
      logDispatchEvent({
        companyId: profile.company_id!,
        dispatcherId: profile.id,
        eventType: "invite.renewed",
        details: { code: target.code, old_code: invite.code, name: invite.name, phone: invite.phone },
      });
    }
    const { data, error } = await invokeFunction<{ ok?: boolean; reason?: string }>(
      "send-driver-invite", { invite_id: target.id },
    );
    setInviteBusy(null);
    fetchInvites();
    if (error || !data?.ok) {
      const reason = data?.reason ?? "failed";
      setInviteNote({ id: invite.id, text: t(`drivers.textRefusal.${reason}`, { defaultValue: t("drivers.textRefusal.failed") }), ok: false });
      return;
    }
    setInviteNote({ id: invite.id, text: t("drivers.textSent", { phone: formatPhoneDisplay(target.phone) }), ok: true });
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "invite.sent",
      details: { code: target.code, name: target.name, phone: target.phone },
    });
  }

  async function revokeInvite(id: string) {
    const invite = pendingInvites.find((i) => i.id === id);
    await supabase.from("driver_invites").delete().eq("id", id);
    fetchInvites();
    if (invite) {
      logDispatchEvent({
        companyId: profile.company_id!,
        dispatcherId: profile.id,
        eventType: "invite.revoked",
        details: { code: invite.code, name: invite.name, phone: invite.phone },
      });
    }
  }

  useEffect(() => {
    if (!bookingOpen) return;
    const tryInit = () => {
      if (!(window as any).google?.maps?.places) {
        setTimeout(tryInit, 150);
        return;
      }
      const valleyBounds = new google.maps.LatLngBounds(
        new google.maps.LatLng(44.7, -65.2),
        new google.maps.LatLng(45.4, -63.8),
      );
      const opts = {
        bounds: valleyBounds,
        componentRestrictions: { country: "ca" },
        fields: ["formatted_address", "geometry"],
      };
      if (pickupInputRef.current && !pickupAutocompleteRef.current) {
        pickupAutocompleteRef.current = new google.maps.places.Autocomplete(
          pickupInputRef.current,
          opts,
        );
        pickupAutocompleteRef.current.addListener("place_changed", () => {
          const place = pickupAutocompleteRef.current.getPlace();
          if (place?.geometry?.location) {
            setBookPickup(place.formatted_address ?? "");
            setBookPickupCoords({
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
            });
          }
        });
      }
      if (dropoffInputRef.current && !dropoffAutocompleteRef.current) {
        dropoffAutocompleteRef.current = new google.maps.places.Autocomplete(
          dropoffInputRef.current,
          opts,
        );
        dropoffAutocompleteRef.current.addListener("place_changed", () => {
          const place = dropoffAutocompleteRef.current.getPlace();
          if (place?.geometry?.location) {
            setBookDropoff(place.formatted_address ?? "");
            setBookDropoffCoords({
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
            });
          }
        });
      }
    };
    setTimeout(tryInit, 100);
    return () => {
      pickupAutocompleteRef.current = null;
      dropoffAutocompleteRef.current = null;
    };
  }, [bookingOpen]);

  useEffect(() => {
    if (!editingRide) return;
    const tryInit = () => {
      if (!(window as any).google?.maps?.places) {
        setTimeout(tryInit, 150);
        return;
      }
      const valleyBounds = new google.maps.LatLngBounds(
        new google.maps.LatLng(44.7, -65.2),
        new google.maps.LatLng(45.4, -63.8),
      );
      const opts = {
        bounds: valleyBounds,
        componentRestrictions: { country: "ca" },
        fields: ["formatted_address", "geometry"],
      };
      if (editPickupInputRef.current && !editPickupAutocompleteRef.current) {
        editPickupAutocompleteRef.current = new google.maps.places.Autocomplete(
          editPickupInputRef.current,
          opts,
        );
        editPickupAutocompleteRef.current.addListener("place_changed", () => {
          const place = editPickupAutocompleteRef.current.getPlace();
          if (place?.geometry?.location) {
            setEditPickup(place.formatted_address ?? "");
            setEditPickupCoords({
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
            });
            setEditAddressChanged(true);
          }
        });
      }
      if (editDropoffInputRef.current && !editDropoffAutocompleteRef.current) {
        editDropoffAutocompleteRef.current = new google.maps.places.Autocomplete(
          editDropoffInputRef.current,
          opts,
        );
        editDropoffAutocompleteRef.current.addListener(
          "place_changed",
          () => {
            const place = editDropoffAutocompleteRef.current.getPlace();
            if (place?.geometry?.location) {
              setEditDropoff(place.formatted_address ?? "");
              setEditDropoffCoords({
                lat: place.geometry.location.lat(),
                lng: place.geometry.location.lng(),
              });
              setEditAddressChanged(true);
            }
          },
        );
      }
    };
    setTimeout(tryInit, 100);
    return () => {
      editPickupAutocompleteRef.current = null;
      editDropoffAutocompleteRef.current = null;
    };
  }, [editingRide]);

  useEffect(() => {
    // The trip's price comes from quote-fare: one server measurement of the
    // route, priced with the company's current rates. It replaces the
    // browser's Distance Matrix call, which measured with a different Google
    // API than the server's cash completion, so the driver's "collect" amount
    // routinely differed from what dispatch quoted. Re-quoted every
    // QUOTE_REFRESH_MS while the form is open, so a rate change shows here.
    if (!bookingOpen || !bookPickupCoords || !bookDropoffCoords) return;
    const pickup = bookPickupCoords;
    const dropoff = bookDropoffCoords;
    let cancelled = false;
    const load = async (first: boolean) => {
      if (first) {
        setBookFareLoading(true);
        setBookFareError(false);
      }
      let refusal: string | null = null;
      const q = await requestFareQuote(pickup, dropoff, undefined, undefined, {
        serviceType: bookService,
        onRefusal: (r) => { refusal = r; },
      });
      if (cancelled) return;
      if (first) {
        setBookFareLoading(false);
        setBookQuoteRefusal(refusal);
      }
      if (!q) {
        // A failed refresh keeps the quote on screen; submit renews it.
        if (first) {
          bookFareQuoteRef.current = null;
          setBookFareQuote(null);
          setBookFareError(true);
        }
        return;
      }
      bookFareQuoteRef.current = q;
      setBookFareQuote(q);
    };
    void load(true);
    const timer = setInterval(() => {
      if (!bookLoadingRef.current) void load(false);
    }, QUOTE_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [bookingOpen, bookPickupCoords, bookDropoffCoords, bookService]);

  useEffect(() => {
    // The selected class's fare, straight from the quote (it prices every
    // class at once): switching class makes no call. Pre-discount and
    // unrounded; cash is rounded once, on fare + booking fee (bookQuote).
    if (!bookFareQuote) return;
    if ((bookFareQuote.service_type ?? "ride") !== bookService) return;
    setBookFareError(false);
    // A delivery's fare is its size's; no size picked yet = no price yet.
    setBookBaseFare(
      bookService === "delivery"
        ? bookItemSize ? quotedSizeFare(bookFareQuote, bookItemSize) : null
        : quotedFare(bookFareQuote, bookVehicleClassId || null),
    );
  }, [bookFareQuote, bookVehicleClassId, bookService, bookItemSize]);

  useEffect(() => {
    // Switching Ride | Delivery: the other service's quote and price are not
    // this one's. A delivery drops what it cannot have (no discount, class,
    // wheelchair or account).
    bookFareQuoteRef.current = null;
    setBookFareQuote(null);
    setBookBaseFare(null);
    setBookQuoteRefusal(null);
    if (bookService === "delivery") {
      setBookDiscountCode("");
      setBookVehicleClassId("");
      setBookWheelchair(false);
      setBookBillTo("cash");
    }
  }, [bookService]);

  useEffect(() => {
    // A recalculated trip price replaces whatever is in the box, as it always
    // has: a new route or vehicle class is a new fare. Not a custom price the
    // dispatcher typed: the 15 s re-quote must never overwrite that.
    if (bookBaseFare == null || bookCustom) return;
    setBookFare(bookBaseFare.toFixed(2));
  }, [bookBaseFare, bookCustom]);

  useEffect(() => {
    // What the passenger will pay: the same discount call submit makes, on the
    // fare that will be booked (the usual price, or the custom one), for this
    // passenger (their student discount, their own limits on the code). A
    // saved app offer never applies to a dispatch booking (20261025010000);
    // the dispatcher picks the code. Then the booking fee on the result, so
    // dispatch quotes the caller the full price.
    // Re-run on every quote refresh too (bookFareQuote), so a booking-fee
    // change shows; clear the lines only when what is being priced changed,
    // or they would blink every 15 s.
    const fare = bookCustom ? parseFloat(bookFare) : (bookBaseFare ?? NaN);
    const previewKey = `${fare}|${bookDiscountCode.trim()}|${bookPassengerId ?? ""}|${bookPickupCoords?.lat},${bookPickupCoords?.lng}`;
    if (previewKey !== bookPreviewKeyRef.current) {
      bookPreviewKeyRef.current = previewKey;
      setBookDiscountLine(null);
      setBookQuote(null);
    }
    if (!profile.company_id || !bookPickupCoords || !Number.isFinite(fare) || fare <= 0) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      // No discounts on a delivery (mgcj-app 20261207000000): only the fee.
      const { data, error } = bookService === "delivery"
        ? { data: null, error: null }
        : await supabase
        .rpc("compute_discount_for_booking", {
          // No profile yet (a new number): nobody to have a student discount,
          // so the all-zero id prices the code alone.
          p_user_id: bookPassengerId ?? "00000000-0000-0000-0000-000000000000",
          p_company_id: profile.company_id,
          p_fare: fare,
          p_code: bookDiscountCode.trim() || null,
        })
        .maybeSingle();
      if (cancelled) return;
      const d = error ? null : (data as { discounted_fare: number; discount_amount: number; discount_type: string | null; code_status: string } | null);
      if (d && bookDiscountCode.trim() && d.code_status !== "ok") {
        setBookDiscountLine({ kind: "refused", text: t(DISCOUNT_STATUS_KEYS[d.code_status] ?? "booking.discountFailed") });
        return;
      }
      const discounted = d ? Number(d.discounted_fare) : fare;
      const { data: q } = await supabase.rpc("booking_quote_many", {
        p_company_id: profile.company_id,
        p_fares: [discounted],
        p_pickup_lat: bookPickupCoords.lat,
        p_pickup_lng: bookPickupCoords.lng,
        // Sent only for a delivery (the courier fee, never waived by an
        // area); a ride's call stays the four-argument one.
        ...(bookService === "delivery" ? { p_service_type: "delivery" } : {}),
      });
      if (cancelled) return;
      const quote = Array.isArray(q) ? (q[0] as { booking_fee: number; cash_total: number } | null) : null;
      const pays = quote ? Number(quote.cash_total) : Math.ceil(discounted);
      setBookQuote({ fare: discounted, fee: quote ? Number(quote.booking_fee) : 0, pays });
      if (!d || !(Number(d.discount_amount) > 0)) return;
      setBookDiscountLine({
        kind: "ok",
        text: t("booking.discountLine", {
          what: d.discount_type === "student" ? t("booking.studentDiscount") : bookDiscountCode.trim(),
          amount: Number(d.discount_amount).toFixed(2),
          pays: pays.toFixed(2),
        }),
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [bookFare, bookBaseFare, bookCustom, bookDiscountCode, bookPassengerId, bookPickupCoords, bookFareQuote, bookService, profile.company_id, t]);

  useEffect(() => {
    // Fetches the distance for the current pickup/dropoff unconditionally
    // (including on initial edit-form load) so it's cached and ready for
    // the recalculation effect below — without needing to re-fetch it
    // separately just because the vehicle class changed. From quote-fare,
    // which records the measurement: edit-ride reuses it on save, so a
    // relocate saves at the price previewed here (it used to preview with
    // Distance Matrix and save with Directions). Mid-ride the save prices
    // driven + remaining from the car's position, which no preview can know.
    if (!editPickupCoords || !editDropoffCoords) return;
    let cancelled = false;
    setEditFareLoading(true);
    void requestFareQuote(editPickupCoords, editDropoffCoords).then((q) => {
      if (cancelled) return;
      setEditFareLoading(false);
      setEditDistanceMetres(q?.metres ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [editPickupCoords, editDropoffCoords]);

  // Courier: the delivery being edited (null for a ride), so its preview is
  // priced on the courier tariff by size, as edit-ride saves it.
  const editDeliveryId = editingRide && rideDetail?.service_type === "delivery" ? rideDetail.id : null;

  useEffect(() => {
    // Recalculates the fare when the dispatcher changed the pickup/dropoff,
    // or explicitly picked a different vehicle class — but not on the
    // initial values populated from the ride when the edit form opens,
    // which would otherwise silently overwrite a manually-set fare.
    if (editDistanceMetres == null || !editPickupCoords || !editDropoffCoords || !profile.company_id) return;
    if (!editAddressChanged && !editVehicleClassTouched) return;
    // Priced by price_trip(), the server's own formula (lib/priceTrip.ts). On
    // a failure the box keeps what it had; edit-ride re-prices on save anyway.
    let cancelled = false;
    setEditFareLoading(true);
    priceTrip({
      companyId: profile.company_id,
      pickup: editPickupCoords,
      dropoff: editDropoffCoords,
      metres: editDistanceMetres,
      vehicleClassId: editVehicleClassId || null,
      paymentMethod: editPayment,
      deliveryRideId: editDeliveryId,
    }).then((fare) => {
      if (cancelled) return;
      setEditFareLoading(false);
      if (fare == null) return;
      setEditFare(fare.toFixed(2));
      // This just overwrote whatever was in the box, so it is a preview again —
      // not a dispatcher's chosen price.
      setEditFareTouched(false);
    });
    return () => {
      cancelled = true;
    };
  }, [editDistanceMetres, editAddressChanged, editVehicleClassTouched, editVehicleClassId, editPayment, editPickupCoords, editDropoffCoords, profile.company_id, editDeliveryId]);

  // One definition of "close the booking modal", shared by Cancel and Escape.
  // They were a copy of each other for about a minute, which is how a Cancel
  // that clears the phone field and an Escape that doesn't get born: the chip
  // would stay on the last country used, and `clear()` resetting it is the
  // whole reason this field's copy differs from the app's.
  // ── Booking on a business account ──────────────────────────────
  const bookAccount =
    bookBillTo !== "cash" && !isDelivery ? bookAccounts.find((a) => a.account_id === bookBillTo) ?? null : null;
  const bookAccountTrip =
    bookAccount && bookPassengerId && bookPickupCoords && bookDropoffCoords
      ? {
          business_account_id: bookAccount.account_id,
          passenger_id: bookPassengerId,
          pickup: { lat: bookPickupCoords.lat, lng: bookPickupCoords.lng, address: bookPickup.trim() },
          dropoff: { lat: bookDropoffCoords.lat, lng: bookDropoffCoords.lng, address: bookDropoff.trim() },
          vehicle_class_id: bookVehicleClassId || null,
          requires_wheelchair: bookWheelchair,
        }
      : null;
  const bookAccountKey = bookAccountTrip
    ? JSON.stringify([
        bookAccountTrip.business_account_id, bookAccountTrip.passenger_id,
        bookAccountTrip.pickup.lat, bookAccountTrip.pickup.lng,
        bookAccountTrip.dropoff.lat, bookAccountTrip.dropoff.lng,
        bookAccountTrip.vehicle_class_id,
      ])
    : null;
  const shownAccountQuote =
    bookAccountQuote && bookAccountQuote.key === bookAccountKey ? bookAccountQuote : null;

  useEffect(() => {
    // The price of this trip on the account: the form's locked quote (mgcj-app
    // fare-quote-lock-design.md §9) with no discount and the account's fee,
    // which book-account-ride answers from the quote without measuring. What
    // the business is billed; sent back as expected_total_cents so nobody
    // bills a figure dispatch did not quote the caller.
    setBookAccountQuoteError(null);
    const quoteId = bookFareQuote?.quote_id;
    if (!bookingOpen || !bookAccountTrip || !bookAccountKey || !quoteId) return;
    let cancelled = false;
    const key = bookAccountKey;
    const timer = setTimeout(async () => {
      const { data, error } = await invokeFunction("book-account-ride", {
        ...bookAccountTrip,
        quote_id: quoteId,
        quote_only: true,
      });
      if (cancelled) return;
      // The quote lapsed between refreshes: the next one re-runs this.
      if (data?.code === "fare_quote_invalid") return;
      if (error || !data?.ok) {
        setBookAccountQuoteError(data?.code ?? "error");
        return;
      }
      setBookAccountQuote({
        key,
        fare: Number(data.fare),
        fee: Number(data.booking_fee),
        total: Number(data.total),
        totalCents: Number(data.total_cents),
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // bookAccountTrip is rebuilt every render; the key carries what it holds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingOpen, bookAccountKey, bookFareQuote?.quote_id]);

  /** book-account-ride's refusals (and the trigger's), as one sentence each. */
  function accountRefusal(code: string | null | undefined, name: string): string {
    const key: Record<string, string> = {
      "account.notMember": "booking.acctNotMember",
      "account.notFound": "booking.acctNotMember",
      "account.suspended": "booking.acctSuspended",
      "account.noBilling": "booking.acctNoBilling",
      "account.cardModeUnavailable": "booking.acctNoBilling",
      "account.limitRide": "booking.acctLimitRide",
      "account.limitMonthly": "booking.acctLimitMonthly",
      "schedule.past": "booking.acctSchedulePast",
      "schedule.tooFar": "booking.acctScheduleTooFar",
      "fare.noRoute": "booking.noPrice",
      "driver.notFound": "booking.errDriverUnavailable",
      "passenger.notFound": "booking.acctNotMember",
    };
    return t(key[code ?? ""] ?? "booking.acctFailed", { name });
  }

  async function createAccountBooking() {
    if (!bookAccount || !bookAccountTrip) {
      setBookError(t("booking.acctNotMember", { name: bookAccount?.account_name ?? "" }));
      return;
    }
    const quote = shownAccountQuote;
    if (!quote) {
      setBookError(bookAccountQuoteError
        ? accountRefusal(bookAccountQuoteError, bookAccount.account_name)
        : t("booking.noPrice"));
      return;
    }
    setBookLoading(true);
    setBookError(null);
    try {
      // The form's locked quote, renewed first if about to run out (capped at
      // the shown price, so the total can only stay or go down).
      let fareQuote = bookFareQuoteRef.current;
      if (fareQuote && !sameTrip(fareQuote, bookPickupCoords!, bookDropoffCoords!)) fareQuote = null;
      if (fareQuote && fareQuote.expiresAt - Date.now() < QUOTE_MARGIN_MS) {
        fareQuote = await requestFareQuote(fareQuote.pickup, fareQuote.dropoff, fareQuote.quote_id);
        if (fareQuote) {
          bookFareQuoteRef.current = fareQuote;
          setBookFareQuote(fareQuote);
        }
      }
      if (!fareQuote) {
        setBookError(t("booking.noPrice"));
        return;
      }
      const scheduledAt = bookScheduled ? fromDateTimeLocal(bookScheduled).toISOString() : null;
      const { data, error } = await invokeFunction("book-account-ride", {
        ...bookAccountTrip,
        quote_id: fareQuote.quote_id,
        scheduled_at: scheduledAt,
        driver_id: bookDriver || null,
        expected_total_cents: quote.totalCents,
      });
      if (error) {
        setBookError(error);
        return;
      }
      if (!data?.ok) {
        // The quote lapsed or the trip moved: a fresh one, then book again.
        if (data?.code === "fare_quote_invalid") {
          const fresh = await requestFareQuote(fareQuote.pickup, fareQuote.dropoff);
          bookFareQuoteRef.current = fresh;
          setBookFareQuote(fresh);
          setBookError(t("booking.acctPriceChanged"));
          return;
        }
        if (data?.code === "fare.changed" && bookAccountKey) {
          setBookAccountQuote({
            key: bookAccountKey,
            fare: Number(data.fare),
            fee: Number(data.booking_fee),
            total: Number(data.total),
            totalCents: Number(data.total_cents),
          });
          setBookError(t("booking.acctPriceChanged"));
          return;
        }
        setBookError(accountRefusal(data?.code, bookAccount.account_name));
        return;
      }
      const rideId = data.ride_id as string;
      // Same as a cash booking with a driver: the ride was inserted already
      // offered to them, and dispatch-assign-ride pushes them and stamps
      // offered_at.
      if (bookDriver) {
        const { error: notifyError } = await invokeFunction("dispatch-assign-ride", {
          ride_id: rideId,
          driver_id: bookDriver,
          confirm_mismatch: true,
        });
        if (notifyError) {
          console.error("[booking] dispatch-assign-ride", notifyError);
          alert(t("booking.errDriverNotNotified"));
        }
      }
      logDispatchEvent({
        companyId: profile.company_id!,
        dispatcherId: profile.id,
        eventType: "ride.created",
        details: {
          passenger_name: bookPassengerName,
          pickup_address: bookPickup,
          dropoff_address: bookDropoff,
          fare: Number(data.fare),
          scheduled: !!bookScheduled,
          driver_id: bookDriver || null,
          business_account: bookAccount.account_name,
        },
      });
      resetBookingForm();
      fetchRides();
    } finally {
      setBookLoading(false);
    }
  }

  const closeBooking = useCallback(() => {
    setBookLookedUp(false);
    setBookingOpen(false);
    setBookError(null);
    setBookFareError(false);
    bookField.clear();
    setBookPassengerRegistered(false);
    setBookPassengerId(null);
    setBookPassengerAccount(null);
    setBookAccounts([]);
    setBookBillTo("cash");
    setBookService("ride");
    setBookItemDesc("");
    setBookItemSize("");
    setBookHandling("");
    setBookRecipientName("");
    recipientField.clear();
    setBookPickupContactName("");
    pickupContactField.clear();
    setBookPin(true);
    setBookProhibitedAck(false);
    setBookQuoteRefusal(null);
    // `bookField` itself is a fresh object every render; `clear` is the only
    // part of it this touches and it is stable (the same for the two below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookField.clear]);

  // Escape closes whichever modal is open. Two rules:
  //  * The ride detail wins, because it renders after the booking overlay and
  //    so sits on top of it if both are somehow open.
  //  * A country picker inside a modal gets the key first — it is the inner
  //    layer, and its own listener is already closing it, so without this
  //    check one Escape would shut the popover AND the modal underneath it.
  // Mirrors the modal's own render condition: a rideDetail in a LIVE status
  // renders as the inline side panel, not as this modal, and Escape there is
  // not the thing being asked for.
  const rideDetailIsModal =
    !!rideDetail && (editingRide || !LIVE_STATUSES.has(rideDetail.status));

  useEffect(() => {
    if (!bookingOpen && !rideDetailIsModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector(".db-tel-pop")) return;
      if (rideDetailIsModal) {
        setRideDetail(null);
        setEditingRide(false);
        return;
      }
      closeBooking();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [bookingOpen, rideDetailIsModal, closeBooking]);

  // Everything the booking form holds, back to empty, after a booking.
  function resetBookingForm() {
    setBookLookedUp(false);
    setBookingOpen(false);
    bookField.clear();
    setBookPassengerName("");
    setBookPickup("");
    setBookPickupCoords(null);
    setBookDropoff("");
    setBookDropoffCoords(null);
    setBookFare("");
    setBookFareError(false);
    setBookCustom(false);
    setBookCustomReason("");
    setBookQuote(null);
    setBookPassengerRegistered(false);
    setBookDiscountCode("");
    setBookVehicleClassId("");
    bookFareQuoteRef.current = null;
    setBookFareQuote(null);
    setBookBaseFare(null);
    setBookDiscountLine(null);
    setBookPassengerId(null);
    setBookPassengerAccount(null);
    setBookDriver("");
    setBookScheduled("");
    setBookAccounts([]);
    setBookBillTo("cash");
    setBookAccountQuote(null);
    setBookAccountQuoteError(null);
    setBookService("ride");
    setBookItemDesc("");
    setBookItemSize("");
    setBookHandling("");
    setBookRecipientName("");
    recipientField.clear();
    setBookPickupContactName("");
    pickupContactField.clear();
    setBookPin(true);
    setBookProhibitedAck(false);
    setBookQuoteRefusal(null);
  }

  async function createManualBooking(e: React.FormEvent) {
    e.preventDefault();
    if (!bookPickupCoords) {
      setBookError(t("booking.errPickupFromList"));
      return;
    }
    if (!bookDropoffCoords) {
      setBookError(t("booking.errDropoffFromList"));
      return;
    }
    if (bookDriver) {
      const chosen = bookRanked.find((r) => r.driver.id === bookDriver);
      // The list is ranked off the form as it stands now, so switching a
      // scheduled booking to immediate can leave an off-shift driver selected.
      if (!chosen) {
        setBookError(t("booking.errDriverUnavailable"));
        return;
      }
      // This insert writes driver_id directly rather than going through
      // dispatch-assign-ride (an insert-then-assign would sit 'pending' long
      // enough for auto-dispatch to take an immediate ride), so it raises the
      // same vehicle-mismatch confirmation that function would.
      if (chosen.issues.includes("vehicle")) {
        const cls = vehicleClasses.find((c) => c.id === bookVehicleClassId);
        const reason =
          bookWheelchair && !chosen.driver.wheelchair_accessible
            ? t("dispatch.mismatchWheelchair")
            : t("dispatch.mismatchSeats", { needs: cls?.capacity ?? "?", has: chosen.driver.seats ?? "?" });
        if (!confirm(t("dispatch.confirmMismatch", { reason }))) return;
      }
    }
    if (bookBillTo !== "cash" && !isDelivery) {
      await createAccountBooking();
      return;
    }
    if (isDelivery) {
      // The database checks all of this too (ride_deliveries CHECKs,
      // book_delivery); here it becomes a sentence before anything is made.
      if (!bookItemSize) return setBookError(t("courier.errSize"));
      if (!bookItemDesc.trim()) return setBookError(t("courier.errItem"));
      if (!bookRecipientName.trim()) return setBookError(t("courier.errRecipientName"));
      if (!recipientField.e164) return setBookError(t("courier.errPhone"));
      if (pickupContactField.national.trim() && !pickupContactField.e164) return setBookError(t("courier.errPhone"));
      if (!bookProhibitedAck) return setBookError(t("courier.errProhibitedAck"));
    }
    if (bookCustom) {
      const custom = parseFloat(bookFare);
      if (!Number.isFinite(custom) || custom <= 0) {
        setBookError(t("booking.customFareRequired"));
        return;
      }
      if (!bookCustomReason.trim()) {
        setBookError(t("booking.customReasonRequired"));
        return;
      }
      // A missing decimal point, not a quote: ask once when the custom fare is
      // more than 50% away from the usual one.
      if (bookBaseFare != null && Math.abs(custom - bookBaseFare) / bookBaseFare > 0.5 &&
          !confirm(t("booking.customConfirm", { usual: bookBaseFare.toFixed(2), custom: custom.toFixed(2) }))) {
        return;
      }
    } else if (bookBaseFare == null) {
      setBookError(t("booking.noPrice"));
      return;
    }
    setBookLoading(true);
    setBookError(null);
    try {
      const phone = bookField.e164;
      // `bookField.e164` is STRICT and is null for anything unparseable, where
      // the old formatter handed back a bare "+<digits>". The only thing that stood
      // between that and a booked ride was create-guest-passenger's own 400.
      if (!phone) {
        setBookLoading(false);
        setBookError(t("booking.errInvalidPhone"));
        return;
      }
      // role filter matters: a driver or admin sharing this number would
      // otherwise be returned and booked as the passenger.
      // Via the RPC: column privileges apply to WHERE as well as the select
      // list, so `.eq("phone", ...)` is not readable by the client role after
      // 20260765. find_passenger_by_phone is staff-gated, returns id/name and
      // never a number, normalizes to E.164 itself, and keeps the null-tolerant
      // role filter inside (profiles_role_check is a CHECK and NULL satisfies a
      // CHECK, so a role-less guest row predating it exists; missing it mints a
      // duplicate guest for a number that already has one). It deliberately
      // does NOT match guest_phone — a retired guest must never resolve as a
      // booking target again.
      let { data: passengerProfile, error: passengerLookupError } =
        (await supabase
          .rpc("find_passenger_by_phone", { p_phone: phone })
          // `any` matches how this variable was typed before the RPC swap: it
          // is reassigned below from create-guest-passenger's response, and
          // narrowing it here would only push casts onto three call sites.
          .maybeSingle()) as { data: any; error: any };
      // maybeSingle() errors (rather than throwing) when more than one row
      // matches, and returns data: null. Swallowing that sent us into the
      // guest-creation branch below, minting a fresh anon user and yet another
      // duplicate profile on this number — on every booking, forever.
      if (passengerLookupError) {
        setBookError(t("booking.errDuplicateProfile"));
        setBookLoading(false);
        return;
      }
      if (!passengerProfile) {
        // Server-side since 2026-08-23. This used to save the dispatcher's
        // access/refresh tokens into local variables, call signInAnonymously()
        // in THIS tab to satisfy the profiles RLS WITH CHECK, insert the guest
        // row as that anonymous user, then restore the dispatcher's session.
        // If anything interrupted that window — a dropped request, a refresh, a
        // closed tab — the dispatcher was left in an anonymous session inside
        // the dispatch console; and since `supabase` is a module singleton, any
        // other in-flight query in the tab ran as the guest meanwhile.
        // create-guest-passenger does it with the service role instead, and
        // re-checks for an existing profile authoritatively so two dispatchers
        // booking the same new number can't both mint one.
        const { data: { session } } = await supabase.auth.getSession();
        const res = await fetch(
          `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/create-guest-passenger`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${session?.access_token}`,
            },
            body: JSON.stringify({
              phone,
              // Deliberately NOT translated: this is the `profiles.name` written
              // for a new guest passenger, read back by drivers in the app and
              // printed on receipts. A translated default makes the stored name
              // depend on the language of whoever happened to take the call —
              // "Invité" on one booking, "Guest" on the next, for the same kind
              // of passenger. A value that lands in a row is a sentinel, not
              // copy; translate it where it is DISPLAYED, if anywhere.
              name: bookPassengerName.trim() || "Guest",
            }),
          },
        );
        const guestResult = await res
          .json()
          .catch(() => ({ error: res.statusText }));
        if (!res.ok || !guestResult?.id) {
          setBookError(
            t("booking.errGuestProfile", {
              reason: guestResult?.error ?? res.statusText,
            }),
          );
          setBookLoading(false);
          return;
        }
        passengerProfile = { id: guestResult.id, name: guestResult.name };
      }
      // The locked quote this ride is booked on: the one on screen, renewed
      // first if it is about to run out (the renewal is capped at the shown
      // price, so it can only stay or go down). The database copies the fare
      // from it at insert; without one (quote-fare unreachable) the ride books
      // as before and is priced again at completion.
      let quote = bookFareQuoteRef.current;
      if (quote && !sameTrip(quote, bookPickupCoords, bookDropoffCoords)) quote = null;
      if (quote && (quote.service_type ?? "ride") !== bookService) quote = null;
      if (bookCustom) {
        // A custom price rides on its own quote and is written at insert.
        // It used to be set by an edit-ride call after the insert, which an
        // immediate ride lost to auto-dispatch (the status moved under it)
        // and which let the offered driver see the usual price first.
        quote = await requestFareQuote(bookPickupCoords, bookDropoffCoords, undefined, {
          fare: parseFloat(bookFare),
          reason: bookCustomReason.trim(),
        }, { serviceType: bookService });
        if (!quote) {
          setBookError(t("booking.customQuoteFailed"));
          setBookLoading(false);
          return;
        }
      } else if (quote && quote.expiresAt - Date.now() < QUOTE_MARGIN_MS) {
        quote = await requestFareQuote(quote.pickup, quote.dropoff, quote.quote_id, undefined, { serviceType: bookService });
        if (quote) {
          bookFareQuoteRef.current = quote;
          setBookFareQuote(quote);
        }
      }
      // A delivery is never booked without a quote: nothing else prices it
      // by size (apply_fare_quote refuses fare_quote_invalid:required).
      if (isDelivery && !quote) {
        setBookError(t(bookQuoteRefusal === "no_price" ? "courier.errNoRates" : bookQuoteRefusal === "courier_off" ? "courier.errDisabled" : "courier.errQuote"));
        setBookLoading(false);
        return;
      }
      // The pre-discount fare: the quote's usual price, or the custom one.
      // The discount is applied here, once (the trigger applies the same).
      const baseFare = bookCustom
        ? parseFloat(bookFare) || null
        : quote
          ? isDelivery
            ? quotedSizeFare(quote, bookItemSize)
            : quotedFare(quote, bookVehicleClassId || null)
          : bookBaseFare;
      let finalFare = baseFare;
      let preDiscountFare: number | null = null;
      let discountAmount: number | null = null;
      let discountType: string | null = null;
      let discountCodeId: string | null = null;

      // No discounts on deliveries (mgcj-app 20261207000000).
      if (baseFare != null && baseFare > 0 && !isDelivery) {
        const { data: discountRaw, error: discountError } = await supabase
          .rpc("compute_discount_for_booking", {
            p_user_id: passengerProfile.id,
            p_company_id: profile.company_id,
            p_fare: baseFare,
            p_code: bookDiscountCode.trim() || null,
          })
          .maybeSingle();
        const discount = discountRaw as {
          discounted_fare: number;
          discount_amount: number;
          discount_type: string | null;
          code_id: string | null;
          code_status: string;
        } | null;

        if (bookDiscountCode.trim() && discount?.code_status && discount.code_status !== "ok") {
          // Keys, not prose: the server returns a code and this is the one
          // place that turns it into words.
          setBookError(
            t(DISCOUNT_STATUS_KEYS[discount.code_status] ?? "booking.discountFailed"),
          );
          setBookLoading(false);
          return;
        }

        if (!discountError && discount) {
          finalFare = discount.discounted_fare ?? baseFare;
          discountAmount = discount.discount_amount ?? 0;
          discountType = discount.discount_type ?? null;
          discountCodeId = discount.code_id ?? null;
          preDiscountFare = (discountAmount ?? 0) > 0 ? baseFare : null;
        }
      }

      // Manual bookings are always cash. With a booking fee, cash is rounded
      // once, on fare + fee, and the round-up is part of the fee; without one
      // the fare is rounded up, as before. apply_fare_quote applies the same
      // rule to the quote's fare at insert, and the driver collects that.
      if (finalFare != null && !(bookQuote && bookQuote.fee > 0)) {
        finalFare = Math.ceil(finalFare);
      }

      const rideData: any = {
        passenger_id: passengerProfile.id,
        company_id: profile.company_id,
        status: "pending",
        pickup_address: bookPickup.trim(),
        pickup_lat: bookPickupCoords.lat,
        pickup_lng: bookPickupCoords.lng,
        dropoff_address: bookDropoff.trim(),
        dropoff_lat: bookDropoffCoords.lat,
        dropoff_lng: bookDropoffCoords.lng,
        fare_estimate: finalFare,
        pre_discount_fare: preDiscountFare,
        discount_amount: discountAmount,
        discount_type: discountType,
        discount_code_id: discountCodeId,
        payment_method: "cash",
        vehicle_class_id: bookVehicleClassId || null,
        requires_wheelchair: bookWheelchair,
        fare_quote_id: quote?.quote_id ?? null,
      };
      if (bookScheduled) {
        rideData.status = "scheduled";
        rideData.scheduled_at = fromDateTimeLocal(bookScheduled).toISOString();
      }
      if (bookDriver) {
        rideData.driver_id = bookDriver;
        rideData.status = bookScheduled ? "scheduled" : "offered";
      }
      let inserted: { id: string } | null = null;
      let error: { message: string; code?: string } | null = null;
      if (isDelivery) {
        // One call writes the ride and its details (book_delivery); the price
        // comes from the quote by size, never a discount, no class.
        for (const k of ["pre_discount_fare", "discount_amount", "discount_type", "discount_code_id"]) delete rideData[k];
        rideData.vehicle_class_id = null;
        rideData.requires_wheelchair = false;
        const res = await supabase.rpc("book_delivery", {
          ride: rideData,
          delivery: {
            item_description: bookItemDesc.trim(),
            item_size: bookItemSize,
            handling_notes: bookHandling.trim() || null,
            pickup_contact_name: bookPickupContactName.trim() || null,
            pickup_contact_phone: pickupContactField.e164 || null,
            recipient_name: bookRecipientName.trim(),
            recipient_phone: recipientField.e164,
            proof_mode: bookPin ? "pin" : "none",
            prohibited_ack: bookProhibitedAck,
          },
        });
        inserted = (res.data as { id: string } | null) ?? null;
        error = res.error;
      } else {
        const res = await supabase
          .from("rides")
          .insert(rideData)
          .select("id")
          .single();
        inserted = res.data;
        error = res.error;
      }
      if (error) {
        // Drivers who ride: the guard_own_ride trigger refuses a ride given to
        // a driver account of its own passenger's person.
        const courierKey = isDelivery ? courierErrorKey(error.message) : null;
        // Paused since this form was opened: read again, so the form locks and says why.
        if (error.code === CASH_PAUSED_CODE) reloadCash();
        setBookError(
          error.code === CASH_PAUSED_CODE ? `${t("billing.cashPausedTitle")}. ${t("booking.cashPausedThis")}`
          : /\bown_ride\b/.test(error.message) ? t("dispatch.ownRide")
          : courierKey ? t(courierKey)
          : error.message,
        );
        setBookLoading(false);
        return;
      }
      // The insert carries driver_id itself (insert-then-assign would leave an
      // immediate ride 'pending' long enough for auto-dispatch to take it), so
      // dispatch-assign-ride is called afterwards with the SAME driver. It
      // rewrites the same values and is the one place that pushes the driver;
      // for an immediate ride it also stamps offered_at, which the insert never
      // set, so an ignored offer could not time out. The vehicle mismatch was
      // already confirmed above. A failure here leaves a booked, assigned ride
      // whose driver was not told, so it is reported but does not undo the booking.
      if (bookDriver && inserted) {
        const { error: notifyError } = await invokeFunction("dispatch-assign-ride", {
          ride_id: inserted.id,
          driver_id: bookDriver,
          confirm_mismatch: true,
        });
        if (notifyError) {
          console.error("[booking] dispatch-assign-ride", notifyError);
          alert(t("booking.errDriverNotNotified"));
        }
      }
      logDispatchEvent({
        companyId: profile.company_id!,
        dispatcherId: profile.id,
        eventType: "ride.created",
        details: {
          passenger_name: passengerProfile.name,
          pickup_address: bookPickup,
          dropoff_address: bookDropoff,
          fare: finalFare,
          scheduled: !!bookScheduled,
          driver_id: bookDriver || null,
        },
      });
      resetBookingForm();
      fetchRides();
    } catch (e: any) {
      setBookError(e.message);
    } finally {
      setBookLoading(false);
    }
  }

  async function assignDriver(rideId: string, driverId: string, confirmMismatch = false) {
    const ride = rides.find((r) => r.id === rideId);
    // (the scheduled-vs-immediate branch now lives in dispatch-assign-ride)
    const prevDriverId = ride?.driver_id ?? null;
    const prevDriver = prevDriverId ? drivers.find((d) => d.id === prevDriverId) : null;
    const newDriver = drivers.find((d) => d.id === driverId);
    // Server-side since 2026-08-15: a driver can soft-claim a scheduled ride
    // (preferred_driver_id + claimed_at, driver_id still null). A direct write
    // here set driver_id but left the claim behind, and scheduled-release would
    // then hand the ride back to the old claimant on its next tick, silently
    // undoing this assignment. dispatch-assign-ride clears the claim in the same
    // write and pushes the displaced driver.
    const { data: { session } } = await supabase.auth.getSession();
    const res = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/dispatch-assign-ride`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({
          ride_id: rideId,
          driver_id: driverId,
          ...(confirmMismatch ? { confirm_mismatch: true } : {}),
        }),
      },
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      // A capability mismatch is a warning for dispatch, not a refusal — same
      // shape as the commitment clash in saveRideEdits, and for the same
      // reason: a dispatcher may know something the seat count does not. The
      // server refuses once and accepts on the confirmed retry, so the override
      // is a deliberate act rather than a silent one.
      if (res.status === 409 && body.error === "vehicle_mismatch") {
        const reason = body.requires_wheelchair
          ? t("dispatch.mismatchWheelchair")
          : t("dispatch.mismatchSeats", {
              needs: body.needs_seats ?? "?",
              has: body.driver_seats ?? "?",
            });
        if (confirm(t("dispatch.confirmMismatch", { reason }))) {
          return assignDriver(rideId, driverId, true);
        }
        setAssigningRide(null);
        return;
      }
      // Drivers who ride: this driver is the ride's passenger (another of
      // their accounts). A refusal, not a confirmable warning.
      if (res.status === 409 && body.error === "own_ride") {
        alert(t("dispatch.ownRide"));
        setAssigningRide(null);
        return;
      }
      // Courier: a driver not allowed deliveries, or who opted out. A refusal
      // (Victor, 2026-12-07); the picker hides them, so this is a stale list.
      if (res.status === 409 && body.error === "delivery_driver_ineligible") {
        alert(t("courier.errDriverIneligible"));
        setAssigningRide(null);
        return;
      }
      alert(t("dispatch.errAssignFailed", { reason: body.error }));
      setAssigningRide(null);
      return;
    }
    setAssigningRide(null);
    fetchRides();
    if (prevDriverId) {
      logDispatchEvent({
        companyId: profile.company_id!,
        dispatcherId: profile.id,
        eventType: "ride.reassigned",
        rideId,
        details: {
          from_driver_name: prevDriver?.profile?.name ?? null,
          from_driver_id: prevDriverId,
          to_driver_name: newDriver?.profile?.name ?? null,
          to_driver_id: driverId,
        },
      });
    } else {
      logDispatchEvent({
        companyId: profile.company_id!,
        dispatcherId: profile.id,
        eventType: "ride.assigned",
        rideId,
        details: {
          driver_name: newDriver?.profile?.name ?? null,
          driver_id: driverId,
        },
      });
    }
  }

  async function cancelRide(rideId: string) {
    const ride = rides.find((r) => r.id === rideId);
    // settle-ride, not a direct .update(): a card ride carries a live Stripe
    // authorization, and a bare status write left the passenger's money held
    // until Stripe expired it ~7 days later.
    const { error } = await invokeFunction(
      "settle-ride",
      { ride_id: rideId, action: "cancel" },
      t("dispatch.errCancelFailed"),
    );
    if (error) {
      alert(error);
      return;
    }
    fetchRides();
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "ride.cancelled",
      rideId,
      details: {
        passenger_name: (ride as any)?.passenger?.name ?? null,
        pickup_address: ride?.pickup_address ?? null,
        dropoff_address: ride?.dropoff_address ?? null,
        scheduled_at: (ride as any)?.scheduled_at ?? null,
      },
    });
  }

  // Resolving keeps the flag and stamps it, rather than clearing it: an
  // escalation that can be erased is one dispatch can lose track of mid-triage.
  async function resolveFlag(rideId: string) {
    const { error } = await supabase
      .from("rides")
      .update({ passenger_flag_resolved_at: new Date().toISOString() })
      .eq("id", rideId);
    if (error) { alert(error.message); return; }
    fetchRides();
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "ride.flag_resolved",
      rideId,
    });
  }

  function startEditRide(ride: Ride) {
    setEditPickup(ride.pickup_address);
    setEditPickupCoords({ lat: ride.pickup_lat, lng: ride.pickup_lng });
    setEditDropoff(ride.dropoff_address);
    setEditDropoffCoords({ lat: ride.dropoff_lat, lng: ride.dropoff_lng });
    // Pre-discount, deliberately. The auto-recalc effect below writes a
    // pre-discount `priceTrip` value into this same box, and edit-ride
    // treats `fare_override` as pre-discount and applies the discount itself.
    // Seeding it from the post-discount `fare_estimate` would make the field
    // mean two different things depending on whether an address was touched,
    // and would subtract the discount a second time on save.
    const prefillFare = ride.pre_discount_fare ?? ride.fare_estimate;
    setEditFare(prefillFare != null ? String(prefillFare) : "");
    setEditUsualFare(prefillFare != null ? Number(prefillFare) : null);
    setEditCustomReason("");
    setEditPayment(ride.payment_method);
    setEditVehicleClassId(ride.vehicle_class_id ?? "");
    setEditVehicleClassTouched(false);
    setEditDistanceMetres(null);
    setEditScheduled(
      // The input has no zone; it is filled and read on the company's clock.
      ride.scheduled_at ? toDateTimeLocal(ride.scheduled_at) : "",
    );
    setEditAddressChanged(false);
    setEditFareTouched(false);
    setEditWheelchair(ride.requires_wheelchair ?? false);
    setEditError(null);
    setEditingRide(true);
  }

  // Dispatch edits go through edit-ride, not a direct `.update()`.
  //
  // The direct write was legal — both freeze triggers exempt is_staff() — and
  // it did re-price client-side, so the fare was never stale. What it could not
  // do is move the Stripe authorization. capture-payment captures the
  // PaymentIntent's authorized amount and writes THAT back over the fare, so a
  // dispatcher changing a destination produced a charge and a receipt that
  // agreed with each other and disagreed with the ride. It also skipped the
  // soft-claim release, the notified_*/leave_by resets on a time change, and
  // the commitment guard.
  async function saveRideEdits(rideId: string, confirmConflict = false) {
    const ride = rideDetail;
    if (!ride) return;

    // The address inputs null their coords on any keystroke, so text that
    // wasn't picked from the autocomplete leaves them null. Writing that would
    // send a new address string with stale coordinates — the exact fare/route
    // mismatch this whole path exists to prevent.
    if (!editPickupCoords || !editDropoffCoords) {
      setEditError(t("rideEdit.errPickFromList"));
      return;
    }

    const moved = (
      coords: { lat: number; lng: number },
      address: string,
      oldLat: number,
      oldLng: number,
      oldAddress: string,
    ) =>
      coords.lat !== oldLat ||
      coords.lng !== oldLng ||
      address.trim() !== (oldAddress ?? "").trim();

    const pickupMoved = moved(
      editPickupCoords, editPickup, ride.pickup_lat, ride.pickup_lng, ride.pickup_address,
    );
    const dropoffMoved = moved(
      editDropoffCoords, editDropoff, ride.dropoff_lat, ride.dropoff_lng, ride.dropoff_address,
    );

    // No pricing consequence, deliberately — accessible service carries no
    // surcharge — but it does change which vehicles qualify, so edit-ride
    // detaches an assigned or claiming driver whose vehicle cannot serve it.
    const accessMoved = editWheelchair !== !!ride.requires_wheelchair;

    const newScheduledISO = editScheduled
      ? fromDateTimeLocal(editScheduled).toISOString()
      : null;
    const scheduledMoved =
      !!newScheduledISO &&
      !!ride.scheduled_at &&
      new Date(ride.scheduled_at).getTime() !== new Date(newScheduledISO).getTime();

    const classMoved = (editVehicleClassId || null) !== (ride.vehicle_class_id ?? null);

    // Only send a typed fare. An untouched box holds the client-side preview,
    // and forwarding that as an override would defeat the server pricing —
    // mid-ride especially, where the preview is a naive pickup -> dropoff
    // figure and the server charges driven + remaining.
    const fareOverride =
      editFareTouched && editFare !== "" ? parseFloat(editFare) : null;
    if (fareOverride != null && !confirmConflict) {
      if (!editCustomReason.trim()) {
        setEditError(t("booking.customReasonRequired"));
        return;
      }
      // Same typo check as the booking form: ask once when the typed fare is
      // more than 50% away from the fare the ride had.
      if (editUsualFare != null && editUsualFare > 0 &&
          Math.abs(fareOverride - editUsualFare) / editUsualFare > 0.5 &&
          !window.confirm(t("booking.customConfirm", { usual: editUsualFare.toFixed(2), custom: fareOverride.toFixed(2) }))) {
        return;
      }
    }

    if (
      !pickupMoved && !dropoffMoved && !scheduledMoved &&
      !classMoved && !accessMoved && fareOverride == null
    ) {
      setEditingRide(false);
      return;
    }

    setEditSaving(true);
    setEditError(null);

    if (pickupMoved || dropoffMoved || scheduledMoved || classMoved || accessMoved || fareOverride != null) {
      const body: Record<string, unknown> = { ride_id: rideId, action: "relocate" };
      if (pickupMoved)
        body.pickup = { ...editPickupCoords, address: editPickup.trim() };
      if (dropoffMoved)
        body.dropoff = { ...editDropoffCoords, address: editDropoff.trim() };
      if (scheduledMoved) body.scheduled_at = newScheduledISO;
      if (classMoved) body.vehicle_class_id = editVehicleClassId || null;
      if (accessMoved) body.requires_wheelchair = editWheelchair;
      if (fareOverride != null) {
        body.fare_override = fareOverride;
        body.fare_custom_reason = editCustomReason.trim();
      }
      if (confirmConflict) body.confirm_conflict = true;

      const { data, error } = await invokeFunction(
        "edit-ride",
        body,
        t("rideEdit.errSaveFailed"),
      );

      if (error) {
        setEditSaving(false);
        // A commitment clash is a warning for dispatch, not a refusal — they
        // are the escape hatch the passenger-facing version points at. Confirm
        // and re-send. (assignDriver / check-ride-conflicts behave the same.)
        if ((data as any)?.requires_confirmation) {
          const short = (data as any)?.conflict?.minutes_short;
          if (
            window.confirm(
              `${error}` +
                (short ? ` ${t("rideEdit.minutesShort", { count: Math.round(short) })}` : "") +
                `\n\n${t("rideEdit.saveAnyway")}`,
            )
          ) {
            saveRideEdits(rideId, true);
          }
          return;
        }
        setEditError(error);
        return;
      }

      // Report the change against the fare the ride actually HAD, not against
      // the box. The box holds a pre-discount preview and the server returns a
      // post-discount figure, so comparing those two would fire on almost every
      // edit and train dispatch to dismiss it.
      const serverFare = (data as any)?.fare_estimate;
      const previousFare = (data as any)?.previous_fare ?? ride.fare_estimate;
      if (
        serverFare != null &&
        previousFare != null &&
        Math.abs(Number(serverFare) - Number(previousFare)) >= 0.01
      ) {
        alert(
          t("rideEdit.fareChanged", {
            from: Number(previousFare).toFixed(2),
            to: Number(serverFare).toFixed(2),
          }),
        );
      }
    }

    setEditSaving(false);
    setEditingRide(false);
    setRideDetail(null);
    fetchRides();
  }

  function patchDriverProfile(driverId: string, patch: Record<string, unknown>) {
    setSelectedDriver((prev: any) =>
      prev?.id === driverId
        ? { ...prev, profile: { ...prev.profile, ...patch } }
        : prev,
    );
    setDrivers((prev: any[]) =>
      prev.map((d: any) =>
        d.id === driverId ? { ...d, profile: { ...d.profile, ...patch } } : d,
      ),
    );
  }

  async function deactivateDriver(driverId: string, hasActiveRide: boolean) {
    const driverName = selectedDriver?.profile?.name ?? null;
    if (hasActiveRide) {
      const { data: updated, error } = await supabase.from("profiles").update({ deactivation_pending: true }).eq("id", driverId).select("id, is_active, deactivation_pending");
      if (error) { console.error("[deactivate] pending update failed:", error); alert(t("drivers.errDeactivate", { reason: error.message })); return; }
      if (!updated?.length) { alert(t("drivers.errDeactivateNoRows")); return; }
      patchDriverProfile(driverId, { deactivation_pending: true });
    } else {
      const { data: updated, error } = await supabase.from("profiles").update({ is_active: false, deactivation_pending: false }).eq("id", driverId).select("id, is_active, deactivation_pending");
      if (error) { console.error("[deactivate] direct update failed:", error); alert(t("drivers.errDeactivate", { reason: error.message })); return; }
      if (!updated?.length) { alert(t("drivers.errDeactivateNoRows")); return; }
      patchDriverProfile(driverId, { is_active: false, deactivation_pending: false });
    }
    fetchDrivers();
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "driver.suspended",
      details: { driver_id: driverId, driver_name: driverName, pending: hasActiveRide },
    });
  }

  async function activateDriver(driverId: string) {
    const driverName = selectedDriver?.profile?.name ?? null;
    const { error } = await supabase.from("profiles").update({ is_active: true, deactivation_pending: false }).eq("id", driverId);
    if (error) { console.error("[activate] update failed:", error); alert(t("drivers.errActivate", { reason: error.message })); return; }
    patchDriverProfile(driverId, { is_active: true, deactivation_pending: false });
    fetchDrivers();
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "driver.reactivated",
      details: { driver_id: driverId, driver_name: driverName },
    });
  }

  async function deleteDriver(driverId: string) {
    const driverName = selectedDriver?.profile?.name ?? null;
    const { data: { session } } = await supabase.auth.getSession();
    const res = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/delete-driver`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({ driver_id: driverId }),
      },
    );
    if (!res.ok) {
      const { error } = await res.json();
      alert(t("drivers.errRemoveFailed", { reason: error }));
      return;
    }
    setSelectedDriver(null);
    fetchDrivers();
    // "Remove from <Company>" since drivers who ride, slice 6: this company's
    // driver account only; the name stays on its rides.
    logDispatchEvent({
      companyId: profile.company_id!,
      dispatcherId: profile.id,
      eventType: "driver.removed",
      details: { driver_id: driverId, driver_name: driverName },
    });
  }

  function navigateTo(dest: "analytics" | "reports" | "discounts" | "settings" | "announcements" | "messages" | "ai" | "accounts" | "main") {
    setShowAnalytics(dest === "analytics");
    setShowReports(dest === "reports");
    setShowDiscounts(dest === "discounts");
    setShowSettings(dest === "settings");
    setShowAnnouncements(dest === "announcements");
    setShowMessages(dest === "messages");
    setShowAi(dest === "ai");
    setShowAccounts(dest === "accounts");
  }

  // Collapse the current tab/overlay state into the single active view. Overlay
  // priority mirrors `topbarTitle` below so the hash round-trips consistently.
  function viewFromState(): View {
    if (showAnalytics) return "analytics";
    if (showReports) return "reports";
    if (showDiscounts) return "discounts";
    if (showSettings) return "settings";
    if (showAnnouncements) return "announcements";
    if (showMessages) return "messages";
    if (showAi) return "ai";
    if (showAccounts) return "accounts";
    return tab;
  }

  // Drive the tab/overlay state from a view id (used by the hashchange listener
  // for browser back/forward). Runs unconditionally — React bails on identical
  // setter values, so re-applying the current view is a no-op and can't loop.
  function applyView(v: View) {
    if (v === "discounts" && !isAdmin) v = "rides";
    if (v === "rides" || v === "drivers") {
      setTab(v);
      navigateTo("main");
    } else {
      navigateTo(v);
    }
    setSelectedDriver(null);
  }

  // A scheduled ride is "live" once the driver is actually working it, which
  // can be well before its scheduled_at — they head out early, or dispatch
  // released it ahead of time. Keying purely off `scheduled_at > now` used to
  // drop a driver_arriving/in_progress scheduled ride out of Active *and* out
  // of Scheduled, so it vanished from the dashboard entirely.
  const isLiveNow = (r: any) => {
    if (["driver_arriving", "in_progress"].includes(r.status)) return true;
    if (r.en_route_at) return true; // driver tapped "On my way"
    return !(r.scheduled_at && new Date(r.scheduled_at) > new Date());
  };

  const alerts = buildAlerts(rides);

  // Toast + auto-open live here, NOT inside the setRides updater where they
  // started. React invokes an updater during render and may discard or
  // double-run side effects in it, so the auto-open silently never fired. The
  // coverage toast below still uses that pattern and is likely just as
  // unreliable — worth moving next time it is touched.
  const seenFlagsRef = useRef<Map<string, string>>(new Map());
  const flagsSeededRef = useRef(false);

  useEffect(() => {
    const current = new Map<string, string>();
    for (const r of rides as any[]) {
      if (isOpenFlag(r)) {
        current.set(r.id, r.passenger_flag_updated_at ?? r.passenger_flagged_at);
      }
    }

    // First pass seeds silently, same discipline as the driver digest's NULL
    // watermark: otherwise every page load pops the panel for escalations
    // dispatch has already dealt with.
    if (!flagsSeededRef.current) {
      // Wait for rides to actually load. The effect's first run happens with an
      // empty array — before fetchRides resolves — and seeding THAT made every
      // existing flag look new a moment later, so a refresh re-announced
      // escalations dispatch had already seen.
      if (rides.length === 0) return;
      seenFlagsRef.current = current;
      flagsSeededRef.current = true;
      // Open on load if anything is already outstanding — but silently. The
      // panel is the DURABLE state ("these things are unresolved"), so it
      // should be visible after a refresh; the toast and chime are the EVENT
      // signal ("this just happened") and would be lying if they repeated for
      // an escalation dispatch has already seen.
      if (current.size > 0) setAlertsOpen(true);
      return;
    }

    // A changed stamp counts as new — that is how an added reason on a ride
    // already flagged re-announces itself.
    const fresh = [...current].filter(
      ([id, stamp]) => seenFlagsRef.current.get(id) !== stamp,
    );
    seenFlagsRef.current = current;
    if (fresh.length === 0) return;

    setAlertsOpen(true);
    if (alertSound) playAlertChime();

    const ride = (rides as any[]).find((r) => r.id === fresh[0][0]);
    const codes: string[] = [...(ride?.passenger_flag_reasons ?? [])].sort(
      (a, b) => FLAG_REASON_ORDER.indexOf(a) - FLAG_REASON_ORDER.indexOf(b),
    );
    const label =
      flagLabel(codes[0]) +
      (codes.length > 1 ? ` ${t("dispatch.plusMore", { n: codes.length - 1 })}` : "");
    setCoverageToast(
      current.size > 1
        ? t("dispatch.manyFlagged", { count: current.size })
        : t("dispatch.oneFlagged", { label }),
    );
    if (coverageToastTimerRef.current) clearTimeout(coverageToastTimerRef.current);
    coverageToastTimerRef.current = setTimeout(() => setCoverageToast(null), 12000);
  }, [rides, alertSound]);

  const activeRides = rides.filter(
    (r) =>
      [
        "pending",
        "offered",
        "assigned",
        "driver_arriving",
        "in_progress",
      ].includes(r.status) && isLiveNow(r),
  );
  // Asked once per picker-open, not per render: the answer needs live drive
  // times, so it costs Distance Matrix elements. It's a human-initiated action,
  // so once each time dispatch looks is the right cadence.
  useEffect(() => {
    if (!assigningRide) {
      setConflicts(new Map());
      setDriveTimes(new Map());
      return;
    }
    let cancelled = false;
    setConflictsLoading(true);
    (async () => {
      const { data, error } = await invokeFunction("check-ride-conflicts", {
        ride_id: assigningRide,
      });
      if (cancelled) return;
      setConflictsLoading(false);
      if (error) {
        console.error("[conflicts]", error);
        return;
      }
      const m = new Map<string, any>();
      for (const c of data?.conflicts ?? []) m.set(c.driver_id, c);
      setConflicts(m);
      const dt = new Map<string, { mins: number; km: number }>();
      for (const d of data?.drive ?? []) dt.set(d.driver_id, { mins: d.mins, km: d.km });
      setDriveTimes(dt);
    })();
    return () => {
      cancelled = true;
    };
  }, [assigningRide]);

  const scheduledRides = rides
    .filter(
      (r) =>
        (r as any).scheduled_at &&
        new Date((r as any).scheduled_at) > new Date() &&
        !["completed", "cancelled"].includes(r.status) &&
        !isLiveNow(r),
    )
    .sort(
      (a, b) =>
        new Date((a as any).scheduled_at).getTime() -
        new Date((b as any).scheduled_at).getTime(),
    );
  const recentRides = rides
    .filter((r) => ["completed", "cancelled"].includes(r.status))
    .slice(0, 30);

  // Ride-list search. Filters what the board already holds (its latest 150
  // rides), so it costs nothing per keystroke. The one thing that reaches the
  // database is a complete ride reference the board does not have — the case
  // of a passenger calling about an older ride and reading it off a receipt.
  const rideQuery = rideSearch.trim().toLowerCase();
  const searchingRides = rideQuery.length > 0;
  function rideMatches(r: Ride): boolean {
    const ride = r as any;
    const qDigits = rideQuery.replace(/\D/g, "");
    const qRef = normalizeRideRef(rideQuery);
    const phone = (ride.passenger?.phone ?? "").replace(/\D/g, "");
    const car = (ride.car_number_at_assignment ?? "").toLowerCase();
    return (ride.passenger?.name ?? "").toLowerCase().includes(rideQuery)
      || (ride.pickup_address ?? "").toLowerCase().includes(rideQuery)
      || (ride.dropoff_address ?? "").toLowerCase().includes(rideQuery)
      || (ride.driver?.profile?.name ?? "").toLowerCase().includes(rideQuery)
      || (!!car && car.includes(rideQuery))
      // Digits only, so "902 555" finds "+1 902-555-…". Three digits minimum,
      // or typing a car number would also match every phone containing it.
      || (qDigits.length >= 3 && phone.includes(qDigits))
      || (qRef.length >= 3 && (ride.ride_ref ?? "").includes(qRef));
  }
  const shownActiveRides = searchingRides ? activeRides.filter(rideMatches) : activeRides;
  const shownScheduledRides = searchingRides ? scheduledRides.filter(rideMatches) : scheduledRides;
  // While searching, every loaded finished ride is searched, not just the 30
  // the list normally shows.
  const shownRecentRides = searchingRides
    ? rides.filter((r) => ["completed", "cancelled"].includes(r.status) && rideMatches(r))
    : recentRides;

  // Same alphabet as gen_short_ref() (no vowels), so a typed name never
  // looks like a reference.
  const refCandidate = normalizeRideRef(rideSearch);
  const isFullRef = /^[0-9BCDFGHJKMNPQRSTVWXYZ]{6}$/.test(refCandidate);
  // "On the board" means in one of the three lists, not merely loaded: a
  // scheduled ride whose time has just passed is loaded but in none of them,
  // and must still be reachable by its reference.
  const listedRideIds = new Set(
    [...activeRides, ...scheduledRides, ...rides.filter((r) => ["completed", "cancelled"].includes(r.status))]
      .map((r) => r.id),
  );
  const refOnBoard = isFullRef && rides.some((r) => (r as any).ride_ref === refCandidate && listedRideIds.has(r.id));
  useEffect(() => {
    if (!isFullRef || refOnBoard) {
      setRefLookup(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const { data, error } = await supabase
        .from("rides")
        .select("*")
        .eq("company_id", profile.company_id)
        .eq("ride_ref", refCandidate)
        .maybeSingle();
      if (cancelled) return;
      if (error) console.error("[ride search]", error.message);
      if (!data) {
        setRefLookup(null);
        return;
      }
      const [profileMap, deliveryMap] = await Promise.all([
        batchProfiles([data.passenger_id, data.driver_id].filter(Boolean)),
        fetchDeliveries([data]),
      ]);
      if (cancelled) return;
      setRefLookup({
        ...data,
        delivery: deliveryMap.get(data.id) ?? null,
        passenger: profileMap.get(data.passenger_id) ?? null,
        driver: data.driver_id ? { profile: profileMap.get(data.driver_id) ?? null } : null,
      } as Ride);
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refCandidate, isFullRef, refOnBoard]);

  // A finished ride's card (Recent), also used for a ride found by reference.
  const renderPastRideCard = (ride: Ride) => (
    <div
      key={ride.id}
      className="db-ride-card recent"
      onClick={() => setRideDetail(ride)}
    >
      <div className="db-ride-card-top">
        <span
          className="db-status-badge"
          style={statusDot(ride)}
        >
          {rideStatusLabel(ride)}
        </span>
        <span className="db-ride-time">
          {fmtDateTime(ride.created_at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
        </span>
      </div>
      <div className="db-ride-name">
        {(ride as any).passenger?.name ?? t("common.unknown")}
        {rideAccountName(ride) && <AccountBadge name={rideAccountName(ride)!} />}
        {ride.service_type === "delivery" && <DeliveryBadge ride={ride} />}
      </div>
      <div className="db-ride-route">
        {ride.pickup_address} → {ride.dropoff_address}
      </div>
      <div className="db-ride-foot">
        <span className="db-ride-foot-driver">{cardDriverLabel(ride)}</span>
        <span className="db-ride-foot-fare">
          {passengerTotalText(ride, "")}
        </span>
      </div>
    </div>
  );
  // Away drivers stay in the assign lists on purpose, ranked down and labelled
  // (lib/driverRanking.ts). Dispatch would rather offer a ride to a driver whose
  // phone has gone quiet than tell a passenger nobody is available — a ride
  // offer is a push notification, which reaches a locked phone fine.
  // Drivers on a ride right now (assigned through in progress).
  const busyDriverIds = new Set(
    rides
      .filter((r) => ["assigned", "driver_arriving", "in_progress"].includes(r.status) && r.driver_id)
      .map((r) => r.driver_id as string),
  );

  // Clicking a driver: a clash gets the "assign anyway?" confirmation; anything
  // else goes straight to dispatch-assign-ride, which raises its own
  // confirmation for a vehicle mismatch.
  function pickDriver(rideId: string, r: RankedDriver) {
    if (r.clash) {
      setConfirmHoldAssign({
        rideId,
        driverId: r.driver.id,
        name: r.driver.profile?.name ?? t("rideDetail.driver"),
        scheduledAt: r.clash.commitment_at,
        minutesShort: r.clash.minutes_short,
        direction: r.clash.direction === "before" ? "before" : "after",
      });
      return;
    }
    assignDriver(rideId, r.driver.id);
  }

  // The booking form ranks off what has been typed so far. No ride exists yet,
  // so there is nothing to ask check-ride-conflicts: straight-line km only.
  const bookRanked = rankDrivers({
    ride: {
      pickup_lat: bookPickupCoords?.lat ?? null,
      pickup_lng: bookPickupCoords?.lng ?? null,
      scheduled_at: bookScheduled ? fromDateTimeLocal(bookScheduled).toISOString() : null,
      vehicle_class_id: bookVehicleClassId || null,
      requires_wheelchair: bookWheelchair,
      service_type: bookService,
    },
    drivers,
    busyDriverIds,
    vehicleClasses,
  }).ranked;

  // A ride card's bottom-left line: "Car 7 · Sam P.", the driver's name if
  // they have no car number, or "Unassigned". The car is the one frozen at
  // assignment, which is what the driver was actually in.
  function cardDriverLabel(ride: { driver_id?: string | null; car_number_at_assignment?: string | null }): string {
    if (!ride.driver_id) return t("rideDetail.unassigned");
    const name = drivers.find((d) => d.id === ride.driver_id)?.profile?.name ?? t("rideDetail.driver");
    return ride.car_number_at_assignment
      ? `${t("rideDetail.carNumber", { n: ride.car_number_at_assignment })} · ${name}`
      : name;
  }

  function renderPicker(ride: any) {
    const { ranked } = rankDrivers({
      ride,
      drivers,
      busyDriverIds,
      vehicleClasses,
      conflicts,
      drive: driveTimes,
    });
    return (
      <DriverPicker
        ranked={ranked}
        loading={conflictsLoading}
        onPick={(r) => pickDriver(ride.id, r)}
        onCancel={() => setAssigningRide(null)}
      />
    );
  }

  const availableDiscountCodes = discountCodes.filter((c) => {
    const now = new Date();
    if (c.starts_at && now < new Date(c.starts_at)) return false;
    if (c.ends_at && now > new Date(c.ends_at)) return false;
    return true;
  });
  const topbarTitle = showAnalytics
    ? t("nav.analytics")
    : showReports
      ? t("nav.reports")
      : showDiscounts
        ? t("nav.discounts")
        : showSettings
          ? t("nav.settings")
          : showAnnouncements
            ? t("nav.announcements")
            : showMessages
              ? t("nav.messages")
              : showAi
                ? t("nav.ai")
              : showAccounts
                ? t("nav.accounts")
              // Was `tab.charAt(0).toUpperCase() + tab.slice(1)` — a label
              // COMPUTED from a code identifier, so the English never appeared
              // as a string anywhere and no scanner of literals could see it.
              : t(`nav.${tab}`);

  const filteredDrivers = (() => {
    const q = driverSearch.trim().toLowerCase();
    const base = drivers.filter(d => !(d as any).profile?.deleted_at);
    const matches = !q ? base : base.filter(d => {
      const name = ((d as any).profile?.name ?? "").toLowerCase();
      const phone = ((d as any).profile?.phone ?? "").replace(/\D/g, "");
      const make = (d.vehicle_make ?? "").toLowerCase();
      const model = (d.vehicle_model ?? "").toLowerCase();
      const plate = (d.plate_number ?? "").toLowerCase();
      const car = ((d as any).car_number ?? "").toLowerCase();
      const driverNum = (d as any).driver_number;
      const qDigits = q.replace(/\D/g, "");
      // Car number matches as a substring (it is free text and can be "12A").
      // Driver number matches EXACTLY on the digits of the query, so typing 7
      // finds Driver 7 rather than 7, 17, 27 and 70 — stripping non-digits
      // first is what lets a dispatcher type the number as they see it
      // written, "D-007", and still land on driver 7.
      const carDigits = car.replace(/\D/g, "");
      return name.includes(q) || make.includes(q) || model.includes(q) || plate.includes(q)
        || (!!car && car.includes(q))
        || (qDigits.length > 0 && phone.includes(qDigits))
        || (qDigits.length > 0 && (
              (driverNum != null && String(driverNum) === String(Number(qDigits)))
              || (!!carDigits && carDigits === qDigits)
            ));
    });
    // Online first, then A-Z by name, with a fixed tie-break. The order has to
    // be decided here: `drivers` arrives ordered by is_active alone, and within
    // that Postgres returns heap order, which reshuffles every time a driver
    // row is updated (location writes every 10s), so names jumped around on
    // every refetch. Collator: case- and accent-insensitive in the dashboard's
    // language, and "Driver 2" before "Driver 10". No name yet sorts last.
    const collator = new Intl.Collator(i18n.language, { sensitivity: "base", numeric: true });
    return [...matches].sort((a, b) => {
      const onA = driverPresence(a) === "online" ? 0 : 1;
      const onB = driverPresence(b) === "online" ? 0 : 1;
      if (onA !== onB) return onA - onB;
      const nameA = ((a as any).profile?.name ?? "").trim();
      const nameB = ((b as any).profile?.name ?? "").trim();
      if (!nameA !== !nameB) return nameA ? -1 : 1;
      const byName = collator.compare(nameA, nameB);
      if (byName !== 0) return byName;
      const numA = (a as any).driver_number ?? Infinity;
      const numB = (b as any).driver_number ?? Infinity;
      if (numA !== numB) return numA < numB ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  })();

  if (loading)
    return (
      <div
        style={{
          display: "flex",
          height: "100%",
          alignItems: "center",
          justifyContent: "center",
          background: "var(--c-bg)",
          color: "var(--c-text-2)",
          fontFamily: "system-ui",
        }}
      >
        {t("common.loading")}
      </div>
    );

  return (
    <>
      <style>{`
        /* Every colour here is a role from src/theme/tokens.ts (var(--c-...)).
           Read that file's header before adding one: neutrals carry the page,
           brand marks what you can act on, status colours are a dot or icon
           beside plain text, and there are no tinted washes. NOTE no backticks
           in here: the whole block is one template literal. */
        *, *::before, *::after { box-sizing: border-box; }
        .db-page { display: flex; height: 100vh; background: var(--c-bg); color: var(--c-text); font-family: system-ui, -apple-system, sans-serif; overflow: hidden; position: relative; }
        .db-nav { width: 56px; background: var(--c-surface); border-right: 1px solid var(--c-border); display: flex; flex-direction: column; align-items: center; padding: 0; flex-shrink: 0; z-index: 30; transition: width 0.18s cubic-bezier(0.4,0,0.2,1); overflow: hidden; }
        .db-nav.expanded { width: 196px; }
        .db-nav-logo { width: 100%; height: 54px; display: flex; align-items: center; padding: 0 18px; flex-shrink: 0; border-bottom: 1px solid var(--c-border); }
        .db-nav-logo-text { font-size: 14px; font-weight: 700; color: var(--c-text); letter-spacing: -0.3px; white-space: nowrap; }
        .db-nav-items { flex: 1; display: flex; flex-direction: column; padding: 8px 0; width: 100%; }
        .db-nav-item { display: flex; align-items: center; gap: 11px; width: 100%; height: 40px; padding: 0 19px; background: none; border: none; cursor: pointer; border-left: 2px solid transparent; transition: background 0.12s; white-space: nowrap; }
        .db-nav-item:hover { background: var(--c-hover); }
        .db-nav-item.active { background: var(--c-surface-sel); }
        .db-nav-icon { color: var(--c-text-2); flex-shrink: 0; transition: color 0.12s; display: flex; align-items: center; position: relative; }
        .db-nav-item:hover .db-nav-icon { color: var(--c-text); }
        .db-nav-item.active .db-nav-icon { color: var(--c-brand); }
        .db-nav-label { font-size: 13px; font-weight: 500; color: var(--c-text-2); transition: color 0.12s; }
        .db-nav-item:hover .db-nav-label, .db-nav-item.active .db-nav-label { color: var(--c-text); }
        .db-nav-item.active .db-nav-label { font-weight: 600; }
        .db-nav-count { position: absolute; top: -6px; right: -9px; min-width: 16px; height: 16px; padding: 0 4px; box-sizing: border-box; border-radius: 8px; background: var(--c-brand-fill); color: var(--c-on-brand); font-size: 10px; font-weight: 700; line-height: 16px; text-align: center; }
        .db-nav-bottom { padding: 8px 0; border-top: 1px solid var(--c-border); width: 100%; display: flex; flex-direction: column; }
        .db-nav-profile { display: flex; align-items: center; gap: 11px; width: 100%; height: 48px; padding: 0 19px; margin-bottom: 4px; padding-bottom: 8px; border-bottom: 1px solid var(--c-border); flex-shrink: 0; }
        .db-nav-avatar { flex-shrink: 0; width: 26px; height: 26px; border-radius: 50%; background: var(--c-surface-alt); color: var(--c-text); font-size: 12px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
        .db-nav-profile-info { display: flex; flex-direction: column; overflow: hidden; }
        .db-nav-profile-name { font-size: 13px; font-weight: 600; color: var(--c-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .db-nav-profile-role { font-size: 10px; color: var(--c-text-2); text-transform: capitalize; }
        /* Utility buttons share one look. They used to light up in their own
           colour on hover (purple Analytics, red Reports, blue Settings). */
        .db-nav-utility { display: flex; align-items: center; gap: 11px; width: 100%; height: 40px; padding: 0 19px; background: none; border: none; cursor: pointer; white-space: nowrap; transition: background 0.12s; }
        .db-nav-utility:hover { background: var(--c-hover); }
        .db-nav-utility .db-nav-icon, .db-nav-utility .db-nav-label { color: var(--c-text-2); }
        .db-nav-utility:hover .db-nav-icon, .db-nav-utility:hover .db-nav-label { color: var(--c-text); }
        .db-nav-utility.active-util { background: var(--c-surface-sel); }
        .db-nav-utility.active-util .db-nav-icon { color: var(--c-brand); }
        .db-nav-utility.active-util .db-nav-label { color: var(--c-text); font-weight: 600; }
        .db-nav-soon { margin-left: auto; font-size: 9px; font-weight: 700; letter-spacing: 0.6px; text-transform: uppercase; color: var(--c-text-2); background: var(--c-surface-alt); border-radius: 999px; padding: 2px 6px; }
        .ai-nav-icon { overflow: visible; }
        .ai-nav-icon .ai-nav-main { transform-box: fill-box; transform-origin: center; animation: ai-nav-turn 6s ease-in-out infinite; }
        .ai-nav-icon .ai-nav-spark { transform-box: fill-box; transform-origin: center; animation: ai-nav-twinkle 2.4s ease-in-out infinite; }
        @keyframes ai-nav-turn { 0%, 70%, 100% { transform: rotate(0deg) scale(1); } 80% { transform: rotate(45deg) scale(0.9); } 90% { transform: rotate(90deg) scale(1); } }
        @keyframes ai-nav-twinkle { 0%, 100% { opacity: 0.35; transform: scale(0.7); } 50% { opacity: 1; transform: scale(1.15); } }
        @media (prefers-reduced-motion: reduce) { .ai-nav-icon * { animation: none !important; } }
        .db-badge-dot { position: absolute; top: -3px; right: -4px; width: 7px; height: 7px; border-radius: 50%; background: var(--c-red); border: 1.5px solid var(--c-surface); }
        .db-badge-count { margin-left: auto; display: inline-flex; align-items: center; gap: 5px; font-size: 10px; font-weight: 700; background: var(--c-surface-alt); color: var(--c-text); border-radius: 10px; padding: 1px 7px; }
        .db-badge-count::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--c-red); }
        .db-main { flex: 1; display: flex; flex-direction: column; overflow: hidden; min-width: 0; }
        .db-topbar { height: 54px; background: var(--c-surface); border-bottom: 1px solid var(--c-border); display: flex; align-items: center; padding: 0 20px; gap: 20px; flex-shrink: 0; z-index: 20; }
        .db-topbar-title { font-size: 14px; font-weight: 600; color: var(--c-text); margin-right: auto; }
        .db-stat-row { display: flex; align-items: center; gap: 28px; margin-right: 20px; }
        .db-stat { display: flex; flex-direction: column; align-items: flex-end; }
        .db-stat-value { font-size: 15px; font-weight: 700; color: var(--c-text); line-height: 1; }
        .db-stat-label { font-size: 10px; color: var(--c-text-2); font-weight: 500; letter-spacing: 0.04em; text-transform: uppercase; margin-top: 2px; }
        .db-stat-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; margin-right: 5px; vertical-align: middle; position: relative; top: -1px; }
        .db-new-ride-btn { background: var(--c-brand-fill); color: var(--c-on-brand); border: none; border-radius: 7px; padding: 7px 14px; font-size: 13px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.15s; white-space: nowrap; }
        .db-new-ride-btn:hover { background: var(--c-brand-fill-hover); }
        .db-back-btn { background: transparent; color: var(--c-text-2); border: 1px solid var(--c-border); border-radius: 7px; padding: 6px 12px; font-size: 13px; cursor: pointer; font-family: system-ui, sans-serif; transition: color 0.12s, border-color 0.12s; }
        .db-back-btn:hover { color: var(--c-text); border-color: var(--c-border-strong); }
        .db-body { display: flex; flex: 1; overflow: hidden; min-height: 0; }
        .db-panel { width: 336px; background: var(--c-bg); border-right: 1px solid var(--c-border); display: flex; flex-direction: column; flex-shrink: 0; overflow: hidden; }
        .db-panel-header { padding: 14px 14px 10px; border-bottom: 1px solid var(--c-border); flex-shrink: 0; }
        .db-panel-title { font-size: 11px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.07em; text-transform: uppercase; }
        .db-panel-count { font-size: 22px; font-weight: 700; color: var(--c-text); margin-top: 2px; line-height: 1; }
        .db-panel-scroll { flex: 1; overflow-y: auto; padding: 10px; }
        .db-panel-scroll::-webkit-scrollbar { width: 3px; }
        .db-panel-scroll::-webkit-scrollbar-thumb { background: var(--c-border); border-radius: 2px; }
        .db-driver-search { width: 100%; box-sizing: border-box; margin-top: 8px; margin-bottom: 10px; background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; color: var(--c-text); font-size: 12px; padding: 6px 10px; outline: none; font-family: system-ui, sans-serif; transition: border-color 0.12s; }
        .db-driver-search::placeholder { color: var(--c-text-3); }
        .db-driver-search:focus { border-color: var(--c-brand); }
        .db-ride-search-wrap { position: relative; margin-top: 10px; }
        .db-ride-search { margin: 0; padding-right: 28px; }
        .db-ride-search-clear { position: absolute; right: 4px; top: 50%; transform: translateY(-50%); width: 22px; height: 22px; border: none; border-radius: 6px; background: transparent; color: var(--c-text-2); font-size: 16px; line-height: 1; cursor: pointer; display: flex; align-items: center; justify-content: center; }
        .db-ride-search-clear:hover { background: var(--c-hover); color: var(--c-text); }
        .db-section-divider { margin: 10px 0 8px; border-top: 1px solid var(--c-border); padding-top: 10px; display: flex; justify-content: space-between; align-items: baseline; }
        .db-section-divider-title { font-size: 11px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.07em; text-transform: uppercase; padding: 0 2px; }
        .db-section-divider-count { font-size: 13px; font-weight: 700; padding-right: 2px; color: var(--c-text-2); }
        .db-empty { font-size: 13px; color: var(--c-text-2); text-align: center; padding: 24px 0; }
        .db-ride-card { background: var(--c-surface); border-radius: 10px; padding: 12px; margin-bottom: 6px; border: 1px solid var(--c-border); cursor: pointer; transition: border-color 0.12s; }
        .db-ride-card:hover { border-color: var(--c-border-strong); }
        .db-ride-card.selected, .db-ride-card.selected:hover { border-color: var(--c-brand); }
        /* Past rides are de-emphasised by sitting below the divider, never by
           dimming: opacity on a secondary grey composited below AA. */
        .db-ride-card.recent .db-ride-addr,
        .db-ride-card.recent .db-ride-fare,
        .db-ride-card.recent .db-ride-time { color: var(--c-text-2); }
        .db-ride-card-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 7px; }
        /* A status is a dot plus plain text. The colour arrives as --dot from
           STATUS_COLORS; it was a tinted pill with coloured text. */
        .db-status-badge { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; color: var(--c-text); letter-spacing: 0.01em; font-family: system-ui, -apple-system, sans-serif; white-space: nowrap; }
        .db-status-badge::before { content: ""; width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: var(--dot, var(--c-text-2)); }
        .db-ride-time { font-size: 11px; color: var(--c-text-2); }
        .db-ride-name { font-size: 13px; font-weight: 600; color: var(--c-text); margin-bottom: 3px; }
        .db-acct-badge { display: inline-flex; align-items: center; gap: 4px; margin-left: 8px; vertical-align: 1px; max-width: 160px; border: 1px solid var(--c-border-strong); border-radius: 6px; padding: 0 6px; font-size: 11px; font-weight: 600; line-height: 17px; color: var(--c-text-2); text-transform: none; letter-spacing: 0; }
        .db-acct-badge svg { flex-shrink: 0; }
        .db-acct-badge-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .db-ride-addr { font-size: 11px; color: var(--c-text-2); margin-bottom: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .db-ride-addr.dest { color: var(--c-text); }
        .db-ride-fare { font-size: 12px; font-weight: 600; color: var(--c-text-2); margin-top: 4px; }
        /* Card body, shared by live, scheduled and recent cards: pickup → drop-off
           on one wrapping line, then driver (left) and fare (right). */
        .db-ride-route { font-size: 12px; line-height: 1.45; color: var(--c-text-2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
        .db-ride-foot { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; margin-top: 6px; font-size: 12px; }
        .db-ride-foot-driver { color: var(--c-text-2); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .db-ride-foot-fare { font-weight: 600; color: var(--c-text); white-space: nowrap; font-variant-numeric: tabular-nums; }
        .db-ride-card.recent .db-ride-foot-fare { color: var(--c-text-2); }
        .db-pending-badge { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--c-amber-text); background: var(--c-surface-alt); border-radius: 6px; padding: 4px 8px; margin-top: 6px; border: 1px solid var(--c-border); }
        .db-pending-badge.danger { color: var(--c-red); }
        .db-assign-btn { width: 100%; background: var(--c-surface-alt); color: var(--c-brand); border: 1px solid var(--c-border); border-radius: 7px; padding: 6px 0; font-size: 12px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; margin-top: 8px; transition: background 0.12s, border-color 0.12s; }
        .db-assign-btn:hover { background: var(--c-hover-strong); border-color: var(--c-border-strong); }
        .db-assign-label { font-size: 11px; color: var(--c-text-2); margin: 8px 0 4px; }
        .db-assign-driver-btn { width: 100%; background: var(--c-surface-alt); color: var(--c-text); border: 1px solid var(--c-border); border-radius: 7px; padding: 6px 0; font-size: 12px; font-weight: 500; cursor: pointer; font-family: system-ui, sans-serif; margin-bottom: 4px; transition: background 0.12s, border-color 0.12s; }
        .db-assign-driver-btn:hover { background: var(--c-hover-strong); border-color: var(--c-brand); }
        .db-pick-row { display: flex; align-items: center; gap: 8px; padding: 6px 10px; text-align: left; }
        .db-pick-row.demoted { background: transparent; color: var(--c-text-2); border-color: var(--c-border); }
        .db-pick-row.demoted:hover { background: var(--c-hover); }
        .db-pick-row.current, .db-pick-row.current:hover { cursor: default; background: transparent; }
        .db-pick-main { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: 1px; }
        .db-pick-name { display: flex; align-items: center; gap: 6px; font-weight: 600; }
        .db-pick-meta { font-size: 10.5px; color: var(--c-text-2); font-weight: 400; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .db-pick-issues { font-size: 10.5px; color: var(--c-amber-text); font-weight: 500; }
        .db-pick-dist { font-size: 11px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }
        .db-pick-tag { font-size: 9.5px; font-weight: 600; padding: 1px 6px; border-radius: 999px; background: var(--c-bg); color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.03em; }
        .db-pick-tag.best { color: var(--c-green); }
        .db-pick-divider { font-size: 10.5px; color: var(--c-text-2); margin: 8px 0 4px; padding-top: 6px; border-top: 1px dashed var(--c-border-strong); }
        .db-pick-empty { font-size: 11px; color: var(--c-text-2); margin-bottom: 6px; }
        .db-cancel-assign-btn { background: transparent; color: var(--c-text-2); border: none; font-size: 11px; cursor: pointer; padding: 4px 0; font-family: system-ui, sans-serif; transition: color 0.12s; }
        .db-cancel-assign-btn:hover { color: var(--c-text); }
        .db-cancel-ride-btn { background: var(--c-surface-alt); color: var(--c-red); border: 1px solid var(--c-border); border-radius: 7px; padding: 6px 10px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s, border-color 0.12s; white-space: nowrap; }
        .db-float-actions { display: flex; flex-wrap: wrap; gap: 8px; }
        .db-float-actions > button { flex: 1 1 auto; }
        .db-float-primary { flex-basis: 100% !important; background: var(--c-brand-fill); color: var(--c-on-brand); border: none; border-radius: 7px; padding: 8px 0; font-size: 13px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; }
        .db-float-primary:hover { background: var(--c-brand-fill-hover); }
        .db-cancel-ride-btn:hover { background: var(--c-hover-strong); border-color: var(--c-red); }
        /* Scheduled rides: an ordinary card. Purple is kept to the calendar
           icon and the pickup time (Victor 2026-10-26) — it was a purple
           border, a purple left bar and a purple-washed header. */
        .db-sched-card { background: var(--c-surface); border-radius: 10px; padding: 12px; margin-bottom: 6px; border: 1px solid var(--c-border); cursor: pointer; transition: border-color 0.12s; }
        .db-sched-card:hover { border-color: var(--c-border-strong); }
        .db-sched-when { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--c-purple); }
        .db-sched-date { font-size: 11px; font-weight: 600; color: var(--c-text-2); white-space: nowrap; }
        .db-sched-time-val { font-size: 12px; font-weight: 700; color: var(--c-purple); white-space: nowrap; }
        .db-sched-driver { display: inline-flex; align-items: center; gap: 6px; color: var(--c-text); }
        .db-sched-driver-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--c-green); flex-shrink: 0; }
        .db-sched-assign-btn { flex: 1; background: var(--c-surface-alt); color: var(--c-brand); border: 1px solid var(--c-border); border-radius: 7px; padding: 6px 0; font-size: 12px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s, border-color 0.12s; }
        .db-sched-assign-btn:hover { background: var(--c-hover-strong); border-color: var(--c-border-strong); }
        /* Coverage: a dot plus plain text, colour as --dot. */
        .db-cov-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; font-weight: 600; color: var(--c-text-2); margin-left: auto; flex-shrink: 0; letter-spacing: 0.02em; }
        .db-cov-pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--dot, var(--c-text-2)); }
        .db-cov-bar { display: flex; align-items: center; gap: 7px; margin: 0 0 8px; padding: 7px 10px; border-radius: 8px; background: var(--c-surface-alt); }
        .db-cov-bar-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
        .db-cov-bar-text { font-size: 11px; font-weight: 600; color: var(--c-text); }
        .db-cov-toast { position: fixed; bottom: 24px; right: 24px; display: flex; align-items: center; gap: 10px; background: var(--c-surface-float); border: 1px solid var(--c-border-strong); border-radius: 10px; padding: 12px 16px; box-shadow: 0 4px 20px var(--c-shadow); font-size: 13px; color: var(--c-text); z-index: 9999; max-width: 320px; animation: db-toast-in 0.2s ease; }
        .db-cov-toast-icon { color: var(--c-amber); font-size: 15px; flex-shrink: 0; }
        .db-cov-toast-close { background: none; border: none; color: var(--c-text-2); cursor: pointer; font-size: 13px; padding: 0 0 0 6px; line-height: 1; flex-shrink: 0; }
        .db-cov-toast-close:hover { color: var(--c-text); }
        @keyframes db-toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        .db-driver-card { background: var(--c-surface); border-radius: 10px; padding: 12px; margin-bottom: 6px; border: 1px solid var(--c-border); cursor: pointer; transition: border-color 0.12s; }
        .db-driver-card:hover { border-color: var(--c-border-strong); }
        .db-driver-card-top { display: flex; align-items: center; gap: 10px; margin-bottom: 4px; }
        .db-driver-avatar { width: 34px; height: 34px; border-radius: 17px; background: var(--c-surface-alt); display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; color: var(--c-text); flex-shrink: 0; }
        .db-driver-avatar-photo { width: 34px; height: 34px; border-radius: 17px; object-fit: cover; flex-shrink: 0; border: 1px solid var(--c-border); }
        .db-driver-name { font-size: 13px; font-weight: 600; color: var(--c-text); display: flex; align-items: baseline; gap: 8px; }
        .db-driver-name-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .db-car-num { margin-left: auto; flex-shrink: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.08em; }
        .db-driver-sub { font-size: 11px; color: var(--c-text-2); margin-top: 1px; }
        .db-online-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; margin-left: auto; }
        .db-driver-status-on-ride, .db-driver-status-available { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--c-text); margin-top: 3px; font-weight: 500; }
        .db-driver-status-on-ride::before, .db-driver-status-available::before { content: ""; width: 6px; height: 6px; border-radius: 50%; }
        .db-driver-status-on-ride::before { background: var(--c-amber); }
        .db-driver-status-available::before { background: var(--c-green); }
        .db-invite-form { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
        .db-invite-input { background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; padding: 10px 12px; font-size: 13px; color: var(--c-text); outline: none; font-family: system-ui, sans-serif; transition: border-color 0.15s; }
        .db-invite-input:focus { border-color: var(--c-brand); }
        .db-invite-input::placeholder { color: var(--c-text-3); }
        .db-phone-hint { font-size: 11px; color: var(--c-text-2); font-family: system-ui, -apple-system, sans-serif; margin-top: 6px; line-height: 1.45; }
        /* Country chip + national number. db-tel is position:relative so the
           search popover anchors to the field; it must stay above the modal's
           own stacking context, hence the z-index. */
        .db-tel { position: relative; }
        .db-tel-row { display: flex; align-items: stretch; background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; overflow: hidden; transition: border-color 0.15s; }
        .db-tel-row:focus-within { border-color: var(--c-brand); }
        .db-tel-modal .db-tel-row { background: var(--c-input); }
        .db-tel-chip { display: flex; align-items: center; gap: 5px; background: var(--c-surface-alt); border: none; border-right: 1px solid var(--c-border); padding: 0 10px; cursor: pointer; color: var(--c-text); font-family: system-ui, sans-serif; }
        .db-tel-chip:hover { background: var(--c-hover-strong); }
        .db-tel-flag { font-size: 15px; }
        .db-tel-dial { font-size: 13px; font-weight: 600; }
        .db-tel-caret { font-size: 9px; color: var(--c-text-2); }
        .db-tel-input { flex: 1; min-width: 0; background: transparent; border: none; padding: 10px 12px; font-size: 13px; color: var(--c-text); outline: none; font-family: system-ui, sans-serif; }
        .db-tel-input::placeholder { color: var(--c-text-3); }
        .db-tel-pop { position: absolute; z-index: 60; top: calc(100% + 4px); left: 0; width: 280px; max-width: 90vw; background: var(--c-surface); border: 1px solid var(--c-border-strong); border-radius: 10px; box-shadow: 0 12px 32px var(--c-shadow); padding: 8px; }
        .db-tel-search { width: 100%; box-sizing: border-box; background: var(--c-input); border: 1px solid var(--c-border); border-radius: 7px; padding: 8px 10px; font-size: 13px; color: var(--c-text); outline: none; font-family: system-ui, sans-serif; }
        .db-tel-search::placeholder { color: var(--c-text-3); }
        .db-tel-list { max-height: 260px; overflow-y: auto; margin-top: 6px; }
        /* .db-modal is overflow-y:auto, so a popover tall enough to pass its
           bottom edge gets clipped and has to be scrolled to. Shorter list in
           that variant instead. */
        .db-tel-modal .db-tel-list { max-height: 180px; }
        .db-tel-item { display: flex; align-items: center; gap: 9px; width: 100%; background: none; border: none; padding: 8px 8px; cursor: pointer; text-align: left; border-radius: 6px; font-family: system-ui, sans-serif; }
        .db-tel-item:hover { background: var(--c-hover-strong); }
        .db-tel-item-on { background: var(--c-surface-sel); }
        .db-tel-name { flex: 1; font-size: 13px; color: var(--c-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .db-tel-dial-muted { font-size: 12px; color: var(--c-text-2); }
        .db-tel-empty { padding: 14px 8px; font-size: 12px; color: var(--c-text-2); text-align: center; font-family: system-ui, sans-serif; }
        .db-invite-btn { background: var(--c-brand-fill); color: var(--c-on-brand); border: none; border-radius: 8px; padding: 10px; font-size: 13px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.15s; }
        .db-invite-btn:hover { background: var(--c-brand-fill-hover); }
        .db-invite-btn:disabled { opacity: 0.5; }
        .db-invite-success { background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 10px; padding: 16px; text-align: center; margin-bottom: 12px; }
        .db-invite-card { background: var(--c-surface); border-radius: 10px; padding: 12px; margin-bottom: 6px; border: 1px solid var(--c-border); }
        .db-invite-card-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
        .db-invite-name { font-size: 13px; font-weight: 600; color: var(--c-text); }
        .db-invite-phone { font-size: 11px; color: var(--c-text-2); margin-bottom: 8px; }
        .db-invite-code-row { display: flex; align-items: center; justify-content: space-between; }
        .db-invite-code { font-size: 15px; font-weight: 700; color: var(--c-text); letter-spacing: 0.18em; font-variant-numeric: tabular-nums; }
        .db-revoke-btn { background: var(--c-surface-alt); color: var(--c-red); border: 1px solid var(--c-border); border-radius: 6px; padding: 3px 10px; font-size: 11px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: border-color 0.12s; }
        .db-revoke-btn:hover { border-color: var(--c-red); }
        .db-copy-btn { background: var(--c-surface-alt); color: var(--c-text); border: 1px solid var(--c-border); border-radius: 6px; padding: 3px 10px; font-size: 11px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: border-color 0.12s; }
        .db-copy-btn:hover { border-color: var(--c-text-3); }
        .db-copy-icon { padding: 3px 7px; display: inline-flex; align-items: center; }
        .db-copy-btn:disabled, .db-revoke-btn:disabled { opacity: 0.5; cursor: default; }
        .db-map-wrap { flex: 1; position: relative; min-height: 0; overflow: hidden; }
        .db-map { position: absolute; top: 0; left: 0; right: 0; bottom: 0; }
        .db-overlay { flex: 1; overflow: hidden; background: var(--c-bg); display: flex; flex-direction: column; }
        .db-modal-overlay { position: fixed; inset: 0; background: var(--c-scrim); display: flex; align-items: center; justify-content: center; z-index: 1000; backdrop-filter: blur(3px); }
        .db-modal { background: var(--c-surface); border-radius: 14px; padding: 26px; width: 100%; max-width: 440px; border: 1px solid var(--c-border); max-height: 90vh; overflow-y: auto; box-shadow: 0 20px 60px var(--c-shadow); color: var(--c-text); font-family: system-ui, -apple-system, sans-serif; }
        .db-modal-title { font-size: 17px; font-weight: 700; color: var(--c-text); margin-bottom: 20px; font-family: system-ui, -apple-system, sans-serif; }
        .db-modal-label { font-size: 11px; color: var(--c-text-2); font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; display: block; margin-bottom: 6px; font-family: system-ui, -apple-system, sans-serif; }
        .db-modal-input { background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; padding: 10px 12px; font-size: 14px; color: var(--c-text); outline: none; width: 100%; font-family: system-ui, -apple-system, sans-serif; transition: border-color 0.15s; }
        .db-modal-input:focus { border-color: var(--c-brand); }
        .db-modal-input::placeholder { color: var(--c-text-3); }
        .db-billto { display: flex; border: 1px solid var(--c-border); border-radius: 8px; overflow: hidden; }
        .db-billto button { flex: 1; padding: 8px 6px; background: none; border: none; font-size: 13px; color: var(--c-text-2); cursor: pointer; font-family: system-ui, -apple-system, sans-serif; }
        .db-billto button + button { border-left: 1px solid var(--c-border); }
        .db-billto button:disabled { cursor: not-allowed; }
        .db-billto button.on { background: var(--c-surface-sel); box-shadow: inset 0 0 0 1.5px var(--c-brand); color: var(--c-brand); font-weight: 600; }
        .db-modal-select { background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; padding: 10px 12px; font-size: 14px; color: var(--c-text); outline: none; width: 100%; cursor: pointer; font-family: system-ui, -apple-system, sans-serif; }
        .db-modal-select:disabled { opacity: 0.55; cursor: not-allowed; }
        .db-modal-hint { font-size: 11px; color: var(--c-text-2); margin-top: 4px; font-family: system-ui, -apple-system, sans-serif; }
        .pac-container { background: var(--c-surface); border: 1px solid var(--c-border-strong); border-radius: 8px; margin-top: 4px; font-family: system-ui, -apple-system, sans-serif; box-shadow: 0 8px 32px var(--c-shadow); }
        .pac-item { padding: 8px 12px; color: var(--c-text-2); font-size: 13px; border-top: 1px solid var(--c-border-subtle); cursor: pointer; }
        .pac-item:first-child { border-top: none; }
        .pac-item:hover, .pac-item-selected { background: var(--c-surface-sel); color: var(--c-text); }
        .pac-item-query { color: var(--c-text); font-size: 13px; }
        .pac-matched { color: var(--c-brand); font-weight: 600; }
        .pac-icon { display: none; }
        .pac-logo:after { display: none; }
        .db-modal-cancel-btn { flex: 1; background: transparent; color: var(--c-text-2); border: 1px solid var(--c-border); border-radius: 8px; padding: 10px; font-size: 14px; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; }
        .db-modal-cancel-btn:hover { background: var(--c-hover); color: var(--c-text); }
        .db-modal-submit-btn { flex: 2; background: var(--c-brand-fill); color: var(--c-on-brand); border: none; border-radius: 8px; padding: 10px; font-size: 14px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.15s; }
        .db-modal-submit-btn:hover { background: var(--c-brand-fill-hover); }
        .db-modal-submit-btn:disabled { opacity: 0.5; }
        /* Floating live-ride card: sits over the top-left of the map, list + map stay visible. */
        .db-ride-float { position: absolute; left: 16px; top: 72px; z-index: 60; width: 300px; max-height: calc(100% - 88px); overflow-y: auto; background: var(--c-surface-float); backdrop-filter: blur(6px); border: 1px solid var(--c-border); border-radius: 14px; box-shadow: 0 12px 40px var(--c-shadow); padding: 14px 16px; display: flex; flex-direction: column; gap: 14px; color: var(--c-text); font-family: system-ui, -apple-system, sans-serif; animation: dbFloatIn 0.16s ease-out; }
        @keyframes dbFloatIn { from { transform: translateY(10px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
        .db-ride-float-head { display: flex; align-items: center; gap: 8px; }
        .db-ride-float-time { font-size: 12px; color: var(--c-text-2); }
        .db-ride-float-close { margin-left: auto; background: var(--c-surface-alt); border: 1px solid var(--c-border); color: var(--c-text-2); border-radius: 7px; width: 26px; height: 26px; font-size: 16px; line-height: 1; cursor: pointer; flex-shrink: 0; transition: background 0.12s; }
        .db-ride-float-close:hover { background: var(--c-hover-strong); color: var(--c-text); }
        .db-ride-float-pax { font-size: 17px; font-weight: 700; color: var(--c-text); margin-top: -2px; }
        .db-ride-float-contacts { display: flex; flex-direction: column; gap: 8px; }
        .db-phone-row { display: flex; align-items: center; gap: 8px; }
        .db-phone-role { font-size: 11px; color: var(--c-text-2); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; width: 62px; flex-shrink: 0; }
        .db-phone-num { font-size: 13px; color: var(--c-text); font-weight: 500; font-variant-numeric: tabular-nums; flex: 1; }
        /* Attention panel: an OVERLAY, not a layout column. A column would
           resize db-map-wrap, and the live-ride map.fitBounds framing was
           computed at the old width. Sits right; db-ride-float is left:16px so
           they never collide. */
        .db-alerts { position: absolute; right: 16px; top: 72px; z-index: 62; width: 312px; max-height: calc(100% - 88px); display: flex; flex-direction: column; background: var(--c-surface-float); backdrop-filter: blur(6px); border: 1px solid var(--c-border); border-radius: 14px; box-shadow: 0 12px 40px var(--c-shadow); color: var(--c-text); font-family: system-ui, -apple-system, sans-serif; animation: dbFloatIn 0.16s ease-out; overflow: hidden; }
        .db-alerts-head { display: flex; align-items: center; gap: 8px; padding: 13px 14px 11px; border-bottom: 1px solid var(--c-border); flex-shrink: 0; }
        .db-alerts-title { font-size: 11px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.07em; text-transform: uppercase; }
        .db-alerts-count { font-size: 10px; font-weight: 700; background: var(--c-surface-alt); color: var(--c-text); border-radius: 10px; padding: 1px 7px; }
        .db-alerts-close { margin-left: auto; background: none; border: none; color: var(--c-text-2); font-size: 15px; cursor: pointer; line-height: 1; padding: 2px 4px; }
        .db-alerts-close:hover { color: var(--c-text); }
        .db-alerts-scroll { overflow-y: auto; padding: 8px; }
        .db-alerts-scroll::-webkit-scrollbar { width: 3px; }
        .db-alerts-scroll::-webkit-scrollbar-thumb { background: var(--c-border); border-radius: 2px; }
        .db-alert-row { width: 100%; text-align: left; display: flex; gap: 9px; align-items: flex-start; padding: 9px 10px; border-radius: 9px; background: var(--c-surface); border: 1px solid var(--c-border); cursor: pointer; margin-bottom: 6px; font-family: inherit; color: var(--c-text); transition: border-color 0.12s; }
        .db-alert-row:hover { border-color: var(--c-border-strong); }
        .db-alert-row.flag { border-color: var(--c-red); }
        .db-alert-glyph { font-size: 13px; line-height: 16px; flex-shrink: 0; }
        .db-alert-body { display: block; flex: 1; min-width: 0; }
        .db-alert-title { display: block; font-size: 12px; font-weight: 700; color: var(--c-text); line-height: 16px; }
        .db-alert-row.flag .db-alert-title { color: var(--c-red); }
        .db-alert-detail { display: block; font-size: 11px; color: var(--c-text-2); line-height: 15px; margin-top: 2px; overflow-wrap: anywhere; }
        .db-alert-meta { display: block; font-size: 10px; color: var(--c-text-2); margin-top: 3px; }
        .db-alerts-empty { padding: 22px 16px; text-align: center; color: var(--c-text-2); font-size: 12px; }
        .db-alert-btn { position: relative; display: inline-flex; align-items: center; gap: 6px; background: transparent; border: 1px solid var(--c-border); border-radius: 7px; padding: 6px 11px; font-size: 13px; font-weight: 600; color: var(--c-text-2); cursor: pointer; font-family: system-ui, sans-serif; transition: color 0.12s, border-color 0.12s; white-space: nowrap; }
        .db-alert-btn:hover { color: var(--c-text); border-color: var(--c-border-strong); }
        .db-alert-btn.hot { color: var(--c-red); border-color: var(--c-red); }
        .db-flag-box { margin-top: 8px; padding: 8px 10px; border-radius: 8px; background: var(--c-surface-alt); border: 1px solid var(--c-red); display: flex; gap: 8px; align-items: flex-start; }
        .db-flag-glyph { color: var(--c-red); font-size: 13px; line-height: 16px; flex-shrink: 0; }
        .db-flag-body { flex: 1; min-width: 0; }
        .db-flag-head { color: var(--c-red); font-size: 12px; font-weight: 700; line-height: 16px; }
        /* Reasons hang off the same left edge as the heading; the icon lives in
           its own column, so nothing is faked with padding or spaces. */
        .db-flag-list { list-style: none; margin: 3px 0 0; padding: 0; }
        .db-flag-item { color: var(--c-text); font-size: 11.5px; font-weight: 600; line-height: 16px; display: flex; gap: 6px; }
        .db-flag-item::before { content: "•"; color: var(--c-red); flex-shrink: 0; }
        .db-flag-note { color: var(--c-text-2); font-size: 11px; line-height: 15px; margin-top: 4px; overflow-wrap: anywhere; }
        .db-flag-resolve { background: var(--c-surface); border: 1px solid var(--c-border-strong); color: var(--c-text); border-radius: 7px; padding: 4px 10px; font-size: 11px; font-weight: 600; cursor: pointer; font-family: system-ui, -apple-system, sans-serif; }
        .db-flag-resolve:hover { background: var(--c-hover-strong); }
        .db-phone-copy { background: var(--c-surface-alt); border: 1px solid var(--c-border); color: var(--c-text); border-radius: 7px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer; flex-shrink: 0; transition: background 0.12s; font-family: system-ui, -apple-system, sans-serif; }
        .db-phone-copy:hover { background: var(--c-hover-strong); }
        .db-live-driver { display: flex; align-items: center; justify-content: space-between; gap: 10px; background: var(--c-surface-alt); border: 1px solid var(--c-border-subtle); border-radius: 10px; padding: 12px 14px; }
        .db-live-driver-name { font-size: 14px; font-weight: 600; color: var(--c-text); }
        .db-live-driver-veh { font-size: 12px; color: var(--c-text-2); margin-top: 2px; }
        .db-live-track { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; white-space: nowrap; color: var(--c-text-2); }
        .db-live-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
        .db-live-route { display: flex; flex-direction: column; gap: 12px; position: relative; }
        .db-live-route::before { content: ""; position: absolute; left: 5px; top: 14px; bottom: 14px; width: 2px; background: var(--c-border-strong); }
        .db-live-stop { display: flex; gap: 12px; align-items: flex-start; position: relative; }
        .db-live-stop-dot { width: 12px; height: 12px; border-radius: 50%; margin-top: 2px; flex-shrink: 0; border: 2px solid var(--c-surface); box-shadow: 0 0 0 1px var(--c-border-strong); z-index: 1; }
        .db-live-stop-label { font-size: 11px; color: var(--c-text-2); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
        .db-live-stop-addr { font-size: 13px; color: var(--c-text); margin-top: 2px; line-height: 1.35; }
        .db-live-chips { display: flex; gap: 8px; }
        .db-live-chip { background: var(--c-surface-alt); border: 1px solid var(--c-border-subtle); border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 600; color: var(--c-text); }
        .db-live-contact { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
        .db-detail-row { display: flex; justify-content: space-between; align-items: flex-start; padding: 9px 0; border-bottom: 1px solid var(--c-border-subtle); }
        .db-detail-label { font-size: 12px; color: var(--c-text-2); font-weight: 500; font-family: system-ui, -apple-system, sans-serif; }
        .db-detail-value { font-size: 13px; color: var(--c-text); font-weight: 500; max-width: 60%; text-align: right; font-family: system-ui, -apple-system, sans-serif; }
        .db-detail-row-warning { background: var(--c-surface-alt); border-radius: 6px; padding: 9px 8px; margin: 2px 0; border-bottom: none; }
        .db-detail-value-warning { color: var(--c-red); font-weight: 700; }
        .dd-panel { position: absolute; inset: 0; background: var(--c-bg); color: var(--c-text); display: flex; flex-direction: column; overflow: hidden; }
        .dd-header { height: 48px; background: var(--c-surface); border-bottom: 1px solid var(--c-border); display: flex; align-items: center; padding: 0 16px; flex-shrink: 0; }
        .dd-back { display: flex; align-items: center; gap: 7px; background: none; border: none; color: var(--c-text-2); font-size: 13px; cursor: pointer; font-family: system-ui, sans-serif; padding: 0; transition: color 0.12s; }
        .dd-back:hover { color: var(--c-text); }
        .dd-scroll { flex: 1; overflow-y: auto; padding: 16px; }
        .dd-scroll::-webkit-scrollbar { width: 3px; }
        .dd-scroll::-webkit-scrollbar-thumb { background: var(--c-border); border-radius: 2px; }
        .dd-profile { display: flex; align-items: center; gap: 14px; margin-bottom: 14px; }
        .dd-avatar-photo { width: 52px; height: 52px; border-radius: 26px; object-fit: cover; border: 2px solid var(--c-border); flex-shrink: 0; }
        .dd-avatar-initials { width: 52px; height: 52px; border-radius: 26px; background: var(--c-surface-alt); display: flex; align-items: center; justify-content: center; font-size: 16px; font-weight: 700; color: var(--c-text); flex-shrink: 0; }
        .dd-profile-info { flex: 1; min-width: 0; }
        .dd-driver-num { font-size: 12px; font-weight: 600; color: var(--c-text-2); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.02em; flex-shrink: 0; }
        .dd-profile-name { font-size: 16px; font-weight: 700; color: var(--c-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dd-profile-sub { font-size: 12px; color: var(--c-text-2); }
        .dd-profile-phone { font-size: 12px; color: var(--c-text-2); margin-top: 2px; }
        .dd-status-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
        .dd-status-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
        /* Driver status chips: a neutral chip with a status dot. */
        .dd-pill { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; border-radius: 20px; padding: 3px 10px; background: var(--c-surface-alt); color: var(--c-text); }
        .dd-pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--dot, var(--c-text-2)); }
        /* A chip that carries its own icon needs no dot as well. */
        .dd-pill:has(svg)::before { display: none; }
        .dd-pill-green { --dot: var(--c-green); }
        .dd-pill-orange { --dot: var(--c-amber); }
        .dd-pill-gray { --dot: var(--c-text-3); color: var(--c-text-2); }
        .dd-pill-red { --dot: var(--c-red); }
        .dd-pill-amber { --dot: var(--c-amber); }
        .dd-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 18px; }
        .dd-stat-box { background: var(--c-surface); border-radius: 10px; padding: 12px; text-align: center; border: 1px solid var(--c-border); }
        .dd-stat-val { font-size: 18px; font-weight: 700; color: var(--c-text); }
        .dd-stat-lbl { font-size: 10px; color: var(--c-text-2); font-weight: 500; text-transform: uppercase; letter-spacing: 0.06em; margin-top: 3px; }
        .dd-trail-btn { width: 100%; text-align: left; background: var(--c-surface); border: 1px solid var(--c-border); border-radius: 10px; padding: 11px 13px; cursor: pointer; font-size: 13px; font-weight: 600; color: var(--c-text); margin-bottom: 18px; display: block; }
        .dd-trail-btn:hover { border-color: var(--c-border-strong); }
        .dd-trail-hint { display: block; font-size: 11px; font-weight: 400; color: var(--c-text-2); margin-top: 2px; }

        /* The dispatcher's view controls. Bottom-LEFT at 34px up: bottom-right
           is Google's zoom control and terms link, and bottom-0 is their logo,
           which must not be covered. */
        .db-map-view-ctl { position: absolute; left: 12px; bottom: 34px; z-index: 5; display: flex; align-items: center; gap: 2px; padding: 4px; border-radius: 12px; background: var(--c-surface-float); backdrop-filter: blur(12px) saturate(150%); -webkit-backdrop-filter: blur(12px) saturate(150%); border: 1px solid var(--c-border); box-shadow: 0 8px 24px var(--c-shadow); font-family: system-ui, -apple-system, sans-serif; }
        .db-map-view-btn { width: 30px; height: 30px; display: grid; place-items: center; padding: 0; border: none; background: transparent; color: var(--c-text-2); border-radius: 8px; cursor: pointer; transition: background 0.12s, color 0.12s, transform 0.12s; }
        .db-map-view-btn:hover { background: var(--c-hover-strong); color: var(--c-text); }
        .db-map-view-btn:active { transform: scale(0.92); }
        .db-map-view-btn:focus-visible { outline: 2px solid var(--c-brand); outline-offset: 1px; }
        .db-map-view-sep { width: 1px; height: 16px; background: var(--c-border-strong); margin: 0 2px; }
        .db-map-view-flash { font-size: 11px; font-weight: 600; color: var(--c-green); padding: 0 8px 0 4px; white-space: nowrap; animation: dbViewFlash 0.18s ease-out; }
        @keyframes dbViewFlash { from { opacity: 0; transform: translateX(-4px); } to { opacity: 1; transform: none; } }
        /* Trail overlay: floats over the always-mounted map, never replaces it. */
        .db-trail { position: absolute; top: 16px; left: 16px; width: 300px; max-height: calc(100% - 32px); overflow-y: auto; background: var(--c-surface-float); border: 1px solid var(--c-border); border-radius: 12px; box-shadow: 0 8px 24px var(--c-shadow); padding: 14px; z-index: 5; color: var(--c-text); }
        .db-trail-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 12px; }
        .db-trail-name { font-size: 14px; font-weight: 700; color: var(--c-text); }
        .db-trail-sub { font-size: 11px; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.08em; margin-top: 2px; }
        .db-trail-close { background: none; border: none; color: var(--c-text-2); font-size: 12px; cursor: pointer; padding: 2px 4px; }
        .db-trail-close:hover { color: var(--c-text); }
        .db-trail-dates { display: flex; align-items: center; gap: 6px; margin-bottom: 12px; }
        .db-trail-dates input { flex: 1; border: 1px solid var(--c-border); background: var(--c-input); color: var(--c-text); border-radius: 8px; padding: 6px 8px; font-size: 12px; font-family: inherit; }
        .db-trail-dates button { width: 28px; height: 28px; border: 1px solid var(--c-border); background: var(--c-surface-alt); border-radius: 8px; cursor: pointer; font-size: 15px; line-height: 1; color: var(--c-text); }
        .db-trail-dates button:disabled { opacity: 0.35; cursor: default; }
        .db-trail-empty { font-size: 12px; color: var(--c-text-2); padding: 10px 0; }
        .db-trail-note { font-size: 11px; color: var(--c-text-2); margin-top: 6px; line-height: 1.45; }
        .db-trail-stats { display: flex; gap: 8px; margin-bottom: 14px; }
        .db-trail-stats > div { flex: 1; background: var(--c-surface-alt); border-radius: 8px; padding: 8px 6px; text-align: center; font-size: 10px; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.05em; }
        .db-trail-stats span { display: block; font-size: 15px; font-weight: 700; color: var(--c-text); letter-spacing: 0; text-transform: none; margin-bottom: 1px; }
        .db-trail-scrub { margin-bottom: 12px; }
        .db-trail-scrub-head { display: flex; justify-content: space-between; align-items: baseline; font-size: 10px; color: var(--c-text-2); margin-bottom: 4px; }
        .db-trail-scrub-head strong { font-size: 12px; color: var(--c-text); }
        .db-trail-scrub input[type=range] { width: 100%; accent-color: var(--c-brand-fill); }
        .db-trail-reset { background: none; border: none; color: var(--c-brand); font-size: 11px; font-weight: 600; cursor: pointer; padding: 2px 0; }
        .db-trail-legend { display: flex; gap: 12px; font-size: 11px; color: var(--c-text-2); margin-bottom: 12px; }
        .db-trail-legend span { display: flex; align-items: center; gap: 5px; }
        .db-trail-legend i { width: 14px; height: 3px; border-radius: 2px; display: inline-block; }
        .db-trail-legend i.fare { background: var(--c-brand-fill); }
        .db-trail-legend i.idle { background: var(--c-text-3); }
        .db-trail-stops { display: flex; flex-direction: column; gap: 4px; }
        .db-trail-shifts { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; }
        .db-trail-shift { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 9px; border: 1px solid var(--c-border-subtle); border-radius: 8px; background: var(--c-surface); }
        .db-trail-shift-reason { width: 100%; font-size: 11px; color: var(--c-text-2); }
        .db-trail-stop { display: flex; align-items: center; gap: 8px; width: 100%; background: var(--c-surface); border: 1px solid var(--c-border-subtle); border-radius: 8px; padding: 7px 9px; cursor: pointer; text-align: left; color: var(--c-text); }
        .db-trail-stop:hover { border-color: var(--c-border-strong); }
        .db-trail-stop-n { width: 18px; height: 18px; border-radius: 9px; background: var(--c-text); color: var(--c-surface); font-size: 10px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
        .db-trail-stop-time { flex: 1; font-size: 12px; color: var(--c-text); }
        .db-trail-stop-dur { font-size: 11px; font-weight: 600; color: var(--c-text-2); }

        .dd-section-label { font-size: 10px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.09em; text-transform: uppercase; margin-bottom: 8px; }
        .dd-empty { font-size: 13px; color: var(--c-text-2); text-align: center; padding: 24px 0; }
        .dd-ride-row { background: var(--c-surface); border-radius: 10px; padding: 11px 12px; margin-bottom: 6px; border: 1px solid var(--c-border); display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
        .dd-ride-row-left { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
        .dd-ride-passenger { font-size: 12px; font-weight: 600; color: var(--c-text); margin-top: 4px; }
        .dd-ride-addr { font-size: 11px; color: var(--c-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dd-ride-time { font-size: 10px; color: var(--c-text-2); }
        .dd-ride-fare { font-size: 13px; font-weight: 600; color: var(--c-text-2); white-space: nowrap; padding-top: 2px; }
        /* Driver actions: neutral buttons; the label colour says what kind. */
        .dd-action-deactivate, .dd-action-activate, .dd-action-delete, .dd-action-edit { background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 7px; padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: border-color 0.12s, background 0.12s; }
        .dd-action-deactivate { color: var(--c-amber-text); }
        .dd-action-activate { color: var(--c-green); }
        .dd-action-delete { color: var(--c-red); }
        .dd-action-edit { color: var(--c-brand); }
        .dd-action-deactivate:hover, .dd-action-activate:hover, .dd-action-edit:hover, .dd-action-delete:hover:not(:disabled) { background: var(--c-hover-strong); border-color: var(--c-border-strong); }
        .dd-action-delete:disabled { opacity: 0.35; cursor: not-allowed; }
        .dd-confirm-overlay { position: absolute; inset: 0; background: var(--c-scrim); display: flex; align-items: center; justify-content: center; z-index: 50; backdrop-filter: blur(2px); }
        .dd-confirm-box { background: var(--c-surface); border-radius: 14px; padding: 24px; max-width: 300px; width: calc(100% - 32px); border: 1px solid var(--c-border); box-shadow: 0 16px 48px var(--c-shadow); }
        .dd-confirm-title { font-size: 16px; font-weight: 700; color: var(--c-text); margin-bottom: 10px; }
        .dd-confirm-body { font-size: 13px; color: var(--c-text-2); line-height: 1.5; margin-bottom: 10px; }
        .dd-confirm-warning { font-size: 12px; color: var(--c-red); background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 8px; padding: 8px 12px; margin-bottom: 18px; }
        .dd-confirm-actions { display: flex; gap: 8px; }
        .dd-confirm-cancel { flex: 1; background: transparent; color: var(--c-text-2); border: 1px solid var(--c-border); border-radius: 8px; padding: 9px; font-size: 13px; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; }
        .dd-confirm-cancel:hover:not(:disabled) { background: var(--c-hover); color: var(--c-text); }
        /* Confirm buttons are solid: brand by default, red for a destructive
           one. They used to be amber/red/green washes. */
        .dd-confirm-ok { flex: 1; background: var(--c-brand-fill); color: var(--c-on-brand); border: 1px solid transparent; border-radius: 8px; padding: 9px; font-size: 13px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; }
        .dd-confirm-ok:hover:not(:disabled) { background: var(--c-brand-fill-hover); }
        .dd-confirm-ok.danger { background: var(--c-red-fill); color: #FFFFFF; }
        .dd-confirm-ok.danger:hover:not(:disabled) { filter: brightness(1.08); background: var(--c-red-fill); }
        .dd-confirm-ok.green { background: var(--c-brand-fill); }
        .dd-confirm-ok.green:hover:not(:disabled) { background: var(--c-brand-fill-hover); }
        .dd-vehicle-card { background: var(--c-surface); border-radius: 10px; padding: 13px; margin-bottom: 4px; border: 1px solid var(--c-border); }
        .db-ride-ref { margin-left: 10px; font-size: 12px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.08em; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; user-select: all; }
        .dd-vehicle-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        .dd-vehicle-field { display: flex; flex-direction: column; gap: 4px; }
        .dd-vehicle-field-label { font-size: 10px; font-weight: 600; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.07em; }
        .dd-vehicle-input { background: var(--c-input); border: 1px solid var(--c-border); border-radius: 7px; color: var(--c-text); font-size: 13px; font-family: system-ui, sans-serif; padding: 6px 10px; outline: none; width: 100%; box-sizing: border-box; }
        .dd-vehicle-input:focus { border-color: var(--c-brand); }
        .dd-class-picker { display: flex; gap: 6px; flex-wrap: wrap; }
        .dd-class-option { background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; padding: 7px 12px; cursor: pointer; text-align: left; font-family: system-ui, sans-serif; transition: border-color 0.12s, background 0.12s; }
        .dd-class-option.selected { border-color: var(--c-brand); background: var(--c-surface-sel); }
        .dd-class-name { font-size: 13px; font-weight: 600; color: var(--c-text); }
        .dd-class-cap { font-size: 11px; color: var(--c-text-2); margin-top: 1px; }
        .dd-class-hint { display: block; font-size: 11px; color: var(--c-text-2); margin-top: 6px; }
        .db-access-toggle { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 9px 11px; border: 1px solid var(--c-border); border-radius: 8px; cursor: pointer; font-size: 13px; color: var(--c-text); }
        .db-access-toggle:has(input:checked) { border-color: var(--c-brand); background: var(--c-surface-sel); }
        .db-access-hint { font-size: 11px; color: var(--c-text-2); }
        .dd-vehicle-error { font-size: 12px; color: var(--c-red); margin-top: 8px; }
        .dd-vehicle-actions { display: flex; gap: 8px; margin-top: 12px; }
        .dd-vehicle-cancel { flex: 1; background: transparent; color: var(--c-text-2); border: 1px solid var(--c-border); border-radius: 8px; padding: 8px; font-size: 13px; cursor: pointer; font-family: system-ui, sans-serif; }
        .dd-vehicle-cancel:hover { background: var(--c-hover); color: var(--c-text); }
        .dd-vehicle-save { flex: 1; background: var(--c-brand-fill); color: var(--c-on-brand); border: none; border-radius: 8px; padding: 8px; font-size: 13px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; }
        .dd-vehicle-save:hover:not(:disabled) { background: var(--c-brand-fill-hover); }
        .dd-vehicle-save:disabled { opacity: 0.5; cursor: not-allowed; }
        .dd-confirm-ok:disabled, .dd-confirm-cancel:disabled { opacity: 0.45; cursor: not-allowed; }
        /* Sun/moon toggle in the nav's bottom group. */
        .db-nav-theme .db-nav-icon svg { display: block; }
      `}</style>

      <div className="db-page">
        <nav
          className={`db-nav${navExpanded ? " expanded" : ""}`}
          onMouseEnter={() => setNavExpanded(true)}
          onMouseLeave={() => setNavExpanded(false)}
        >
          <div className="db-nav-logo">
            {navExpanded ? (
              <span className="db-nav-logo-text">{companyName ?? 'M&G C&J'}</span>
            ) : (
              <IconMenu />
            )}
          </div>
          <div className="db-nav-items">
            {/* `tab: navTab`, NOT the original `tab: t` — that destructuring
                shadowed the translation function inside this block, so t() here
                resolved to a Tab string. Caught by tsc the moment the label
                became a t() call; it would have been a runtime crash. */}
            {NAV_ITEMS.map(({ tab: navTab, labelKey }) => (
              <button
                key={navTab}
                className={`db-nav-item${tab === navTab && !showAnalytics && !showReports && !showDiscounts && !showSettings && !showAnnouncements && !showMessages && !showAi && !showAccounts ? " active" : ""}`}
                onClick={() => {
                  setTab(navTab);
                  navigateTo("main");
                  setSelectedDriver(null);
                }}
              >
                <span className="db-nav-icon">{NAV_ICONS[navTab]}</span>
                {navExpanded && <span className="db-nav-label">{t(labelKey)}</span>}
              </button>
            ))}
            <button
              className={`db-nav-item${showAccounts ? " active" : ""}`}
              aria-label={
                pendingApplications > 0
                  ? `${t("nav.accounts")}, ${t("nav.applicationsWaiting", { count: pendingApplications })}`
                  : undefined
              }
              onClick={() => {
                navigateTo("accounts");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconAccounts />
                {pendingApplications > 0 && (
                  <span className="db-nav-count" aria-hidden="true">
                    {pendingApplications > 9 ? "9+" : pendingApplications}
                  </span>
                )}
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.accounts")}</span>}
            </button>
            <button
              className={`db-nav-item${showAnnouncements ? " active" : ""}`}
              onClick={() => {
                navigateTo("announcements");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconAnnouncements />
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.announcements")}</span>}
            </button>
            <button
              className={`db-nav-item${showMessages ? " active" : ""}`}
              onClick={() => {
                navigateTo("messages");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconMessages />
                {driverChatUnreadCount > 0 && !showMessages && <span className="db-badge-dot" />}
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.messages")}</span>}
              {navExpanded && driverChatUnreadCount > 0 && (
                <span className="db-badge-count">{driverChatUnreadCount}</span>
              )}
            </button>
            <button
              className={`db-nav-item db-nav-ai${showAi ? " active" : ""}`}
              onClick={() => {
                navigateTo("ai");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconAi />
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.ai")}</span>}
              {navExpanded && <span className="db-nav-soon">{t("nav.soon")}</span>}
            </button>
          </div>
          <div className="db-nav-bottom">
            <div className="db-nav-profile" title={profile.name ?? t("settings.role.dispatcher")}>
              <span className="db-nav-avatar">
                {/* i18n-ok — an AVATAR INITIAL, not a label. */}
                {(profile.name ?? "?").trim().charAt(0).toUpperCase()}
              </span>
              {navExpanded && (
                <span className="db-nav-profile-info">
                  <span className="db-nav-profile-name">
                    {profile.name ?? t("settings.role.dispatcher")}
                  </span>
                  <span className="db-nav-profile-role">
                    {t(`settings.role.${profile.role}`)}
                  </span>
                </span>
              )}
            </div>
            <button
              className={`db-nav-utility db-nav-analytics${showAnalytics ? " active-util" : ""}`}
              onClick={() => {
                navigateTo("analytics");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconAnalytics />
                {flaggedReviews > 0 && !showAnalytics && (
                  <span className="db-badge-dot" />
                )}
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.analytics")}</span>}
              {navExpanded && flaggedReviews > 0 && (
                <span className="db-badge-count">{flaggedReviews}</span>
              )}
            </button>
            <button
              className={`db-nav-utility db-nav-reports${showReports ? " active-util" : ""}`}
              onClick={() => {
                navigateTo("reports");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconReports />
                {openReports > 0 && !showReports && (
                  <span className="db-badge-dot" />
                )}
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.reports")}</span>}
              {navExpanded && openReports > 0 && (
                <span className="db-badge-count">{openReports}</span>
              )}
            </button>
            {isAdmin && (
              <button
                className={`db-nav-utility db-nav-discounts${showDiscounts ? " active-util" : ""}`}
                onClick={() => {
                  navigateTo("discounts");
                  setSelectedDriver(null);
                }}
              >
                <span className="db-nav-icon">
                  <IconDiscounts />
                </span>
                {navExpanded && <span className="db-nav-label">{t("nav.discounts")}</span>}
              </button>
            )}
            <button
              className={`db-nav-utility db-nav-applink${showAppLink ? " active-util" : ""}`}
              onClick={() => setShowAppLink(true)}
              title={t("nav.appLink")}
            >
              <span className="db-nav-icon">
                <IconQr />
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.appLink")}</span>}
            </button>
            <button
              className={`db-nav-utility db-nav-settings${showSettings ? " active-util" : ""}`}
              onClick={() => {
                navigateTo("settings");
                setSelectedDriver(null);
              }}
            >
              <span className="db-nav-icon">
                <IconSettings />
              </span>
              {navExpanded && <span className="db-nav-label">{t("nav.settings")}</span>}
            </button>
            {/* Shows what a click switches TO: a sun in dark mode, a moon in
                light. Remembered per browser (ThemeContext.tsx). */}
            <button
              className="db-nav-utility db-nav-theme"
              onClick={toggleTheme}
              title={theme === "dark" ? t("nav.lightMode") : t("nav.darkMode")}
              aria-label={theme === "dark" ? t("nav.lightMode") : t("nav.darkMode")}
            >
              <span className="db-nav-icon">
                {theme === "dark" ? <IconSun /> : <IconMoon />}
              </span>
              {navExpanded && (
                <span className="db-nav-label">
                  {theme === "dark" ? t("nav.lightMode") : t("nav.darkMode")}
                </span>
              )}
            </button>
            <button
              className="db-nav-utility db-nav-signout"
              onClick={onSignOut}
            >
              <span className="db-nav-icon">
                <IconSignOut />
              </span>
              {navExpanded && <span className="db-nav-label">{t("common.signOut")}</span>}
            </button>
          </div>
        </nav>

        <div className="db-main">
          <div className="db-topbar">
            <span className="db-topbar-title">
              {selectedDriver
                ? (selectedDriver.profile?.name ?? t("rideDetail.driver"))
                : topbarTitle}
            </span>
            {!showAnalytics && !showReports && !showDiscounts && !showSettings && !showAnnouncements && !showMessages && !showAi && !showAccounts && !selectedDriver && (
              <div className="db-stat-row">
                <div className="db-stat">
                  <span className="db-stat-value">
                    <span
                      className="db-stat-dot"
                      style={{ background: "var(--c-amber)" }}
                    />
                    {stats.activeRides}
                  </span>
                  <span className="db-stat-label">{t("stats.active")}</span>
                </div>
                <div className="db-stat">
                  <span className="db-stat-value">
                    <span
                      className="db-stat-dot"
                      style={{ background: "var(--c-green)" }}
                    />
                    {stats.driversOnline}
                  </span>
                  <span className="db-stat-label">{t("stats.online")}</span>
                </div>
                <div className="db-stat">
                  <span className="db-stat-value">{stats.completedToday}</span>
                  <span className="db-stat-label">{t("stats.today")}</span>
                </div>
                <div className="db-stat">
                  <span className="db-stat-value" style={{ color: "var(--c-green)" }}>
                    {currencySymbol()}{stats.revenueToday.toFixed(2)}
                  </span>
                  <span className="db-stat-label">{t("stats.revenue")}</span>
                </div>
              </div>
            )}
            {!showAnalytics && !showReports && !showDiscounts && !showSettings && !showAnnouncements && !showMessages && !showAi && !showAccounts && !selectedDriver ? (
              <>
                {/* Always present, so "nothing needs me" is a readable state
                    rather than an absence. Turns red only for act_now. */}
                <button
                  className={
                    "db-alert-btn" +
                    (alerts.some((a) => a.tier === "act_now") ? " hot" : "")
                  }
                  onClick={() => setAlertsOpen((v) => !v)}
                  title={t("attention.title")}
                >
                  <Icon name="flag" size={13} /> {alerts.length}
                </button>
                <button
                  className="db-new-ride-btn"
                  onClick={() => { reloadCash(); setBookingOpen(true); }}
                >
                  {t("dispatch.newRide")}
                </button>
              </>
            ) : (
              <button
                className="db-back-btn"
                onClick={() => {
                  if (selectedDriver) {
                    setSelectedDriver(null);
                    return;
                  }
                  navigateTo("main");
                }}
              >
                {t("common.back")}
              </button>
            )}
          </div>

          <div
            className="db-overlay"
            style={{ display: showAnalytics ? "flex" : "none" }}
          >
            <AnalyticsPage companyName={companyName} companyId={profile.company_id!} dispatcherId={profile.id} isAdmin={isAdmin} onOpenBilling={openBilling} />
          </div>
          <div
            className="db-overlay"
            style={{ display: showReports ? "flex" : "none" }}
          >
            <ReportsPage onBadgeChange={setOpenReports} isActive={showReports} companyId={profile.company_id!} adminId={profile.id} companyName={companyName} />
          </div>

          <div
            className="db-overlay"
            style={{ display: showDiscounts ? "flex" : "none" }}
          >
            {profile.company_id && (
              <DiscountsPage companyId={profile.company_id} adminId={profile.id} />
            )}
          </div>

          <div
            className="db-overlay"
            style={{ display: showSettings ? "flex" : "none" }}
          >
            {profile.company_id && (
              <SettingsPage companyId={profile.company_id} adminId={profile.id} isAdmin={isAdmin} drivers={drivers} onOpenRide={openRideById} />
            )}
          </div>

          <div
            className="db-overlay"
            style={{ display: showAccounts ? "flex" : "none" }}
          >
            {profile.company_id && (
              <AccountsPage companyId={profile.company_id} isAdmin={isAdmin} visible={showAccounts} onPendingApplications={setPendingApplications} />
            )}
          </div>

          <div
            className="db-overlay"
            style={{ display: showAnnouncements ? "flex" : "none" }}
          >
            {profile.company_id && (
              <AnnouncementsPage
                companyId={profile.company_id}
                adminId={profile.id}
                isAdmin={isAdmin}
                visible={showAnnouncements}
              />
            )}
          </div>

          <div
            className="db-overlay"
            style={{ display: showMessages ? "flex" : "none" }}
          >
            {profile.company_id && (
              <MessagesPage
                companyId={profile.company_id}
                adminId={profile.id}
                isActive={showMessages}
                onUnreadChange={(count) => setDriverChatUnreadCount(count)}
              />
            )}
          </div>

          <div
            className="db-overlay"
            style={{ display: showAi ? "flex" : "none" }}
          >
            <AiPage visible={showAi} />
          </div>

          {cancelPendingId && (
            <div className="dd-confirm-overlay" style={{ position: "fixed", zIndex: 1100 }} onClick={() => setCancelPendingId(null)}>
              <div className="dd-confirm-box" onClick={(e) => e.stopPropagation()}>
                <div className="dd-confirm-title">{t("dispatch.cancelRideTitle")}</div>
                <div className="dd-confirm-body">
                  {(() => {
                    const r = rides.find((x) => x.id === cancelPendingId);
                    if (!r) return t("dispatch.cannotUndo");
                    const who = `${(r as any).passenger?.name ?? t("reports.passenger")} · ${r.pickup_address}`;
                    // Mid-ride is a different act from cancelling a ride that
                    // hasn't started: the trip is under way and the driver is
                    // paid nothing for the distance already driven.
                    if (r.status === "in_progress") {
                      return (
                        <>
                          {who}
                          <div style={{ marginTop: 8, color: "var(--c-amber-text)" }}>
                            {t("dispatch.cancelMidRideWarning")}
                          </div>
                        </>
                      );
                    }
                    return who;
                  })()}
                </div>
                <div className="dd-confirm-actions">
                  <button className="dd-confirm-cancel" onClick={() => setCancelPendingId(null)}>{t("dispatch.keepRide")}</button>
                  <button
                    className="dd-confirm-ok danger"
                    onClick={() => { cancelRide(cancelPendingId); setCancelPendingId(null); }}
                  >
                    {t("dispatch.cancelRide")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {confirmHoldAssign && (
            <div className="dd-confirm-overlay" style={{ position: "fixed", zIndex: 1100 }} onClick={() => setConfirmHoldAssign(null)}>
              <div className="dd-confirm-box" onClick={(e) => e.stopPropagation()}>
                <div className="dd-confirm-title">{t("dispatch.assignAnywayTitle")}</div>
                <div className="dd-confirm-body">
                  {confirmHoldAssign.direction === "before"
                    ? t("dispatch.assignAnywayEarlier", {
                        name: confirmHoldAssign.name,
                        when: shortTime(confirmHoldAssign.scheduledAt),
                      })
                    : t("dispatch.assignAnywayDue", {
                        name: confirmHoldAssign.name,
                        when: shortTime(confirmHoldAssign.scheduledAt),
                      })}{" "}
                  {confirmHoldAssign.minutesShort == null
                    ? t("dispatch.assignAnywayUnknown")
                    : confirmHoldAssign.direction === "before"
                      ? t("dispatch.assignAnywayEarlierLate", { count: confirmHoldAssign.minutesShort })
                      : t("dispatch.assignAnywayLate", { count: confirmHoldAssign.minutesShort })}{" "}
                  {t("dispatch.assignAnywayAdvice")}
                </div>
                <div className="dd-confirm-actions">
                  <button className="dd-confirm-cancel" onClick={() => setConfirmHoldAssign(null)}>
                    {t("dispatch.keepHeld")}
                  </button>
                  <button
                    className="dd-confirm-ok danger"
                    onClick={() => {
                      assignDriver(confirmHoldAssign.rideId, confirmHoldAssign.driverId);
                      setConfirmHoldAssign(null);
                    }}
                  >
                    {t("dispatch.assignAnyway")}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div
            className="db-body"
            style={{
              display:
                showAnalytics || showReports || showDiscounts || showSettings || showAnnouncements || showMessages || showAi || showAccounts ? "none" : "flex",
              position: "relative",
            }}
          >
            {detailOverlayActive && (
              <div style={{ position: "absolute", inset: 0, background: "var(--c-scrim)", backdropFilter: "blur(2px)", zIndex: 40, pointerEvents: "none" }} />
            )}

            <div className="db-panel">
              {tab === "rides" && (
                <>
                  <div className="db-panel-header">
                    <div className="db-panel-title">{t("dispatch.activeRides")}</div>
                    <div className="db-panel-count">{shownActiveRides.length}</div>
                    <div className="db-ride-search-wrap">
                      <input
                        className="db-driver-search db-ride-search"
                        placeholder={t("dispatch.searchPlaceholder")}
                        value={rideSearch}
                        onChange={(e) => setRideSearch(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Escape") setRideSearch(""); }}
                      />
                      {searchingRides && (
                        <button
                          type="button"
                          className="db-ride-search-clear"
                          aria-label={t("dispatch.searchClear")}
                          onClick={() => setRideSearch("")}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="db-panel-scroll">
                    {billingReminder && boardNotice?.action !== "card" && (
                      <div style={{ background: "var(--c-surface-alt)", border: "1px solid var(--c-border-strong)", borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600 }}>
                          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--c-amber)", flexShrink: 0 }} />
                          {t("billing.addTitle")}
                        </div>
                        <div style={{ fontSize: 12, lineHeight: 1.5, color: "var(--c-text-2)", margin: "4px 0 10px" }}>{(cash?.why === "no_card" && pauseWarning(t, cash)) || t("billing.needCard")}</div>
                        <button type="button" style={{ ...billingBtn, minHeight: 34, padding: "0 14px" }} onClick={() => setAddingBillingCard(true)}>
                          {t("billing.addCard")}
                        </button>
                      </div>
                    )}
                    {boardNotice && (
                      <div role="status" style={{ background: "var(--c-surface-alt)", border: `1px solid var(${boardNotice.red ? "--c-red" : "--c-border-strong"})`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600 }}>
                          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: `var(${boardNotice.red ? "--c-red" : "--c-amber"})`, flexShrink: 0 }} />
                          {boardNotice.title}
                        </div>
                        <div style={{ fontSize: 12, lineHeight: 1.5, color: "var(--c-text-2)", marginTop: 4 }}>{boardNotice.body}</div>
                        {isAdmin && boardNotice.action && (
                          <button type="button" style={{ ...billingBtn, minHeight: 34, padding: "0 14px", marginTop: 10 }}
                            onClick={() => {
                              if (boardNotice.action === "card" && billing) return setAddingBillingCard(true);
                              openBilling();
                            }}>
                            {t(boardNotice.action === "card" ? "billing.addCard" : "billing.failButton")}
                          </button>
                        )}
                      </div>
                    )}
                    {refLookup && (
                      <>
                        <div className="db-section-divider" style={{ marginTop: 0, borderTop: "none", paddingTop: 4 }}>
                          <span className="db-section-divider-title">{t("dispatch.searchFoundByRef")}</span>
                        </div>
                        {renderPastRideCard(refLookup)}
                      </>
                    )}
                    {shownActiveRides.length === 0 && (
                      <div className="db-empty">
                        {searchingRides ? t("dispatch.searchNoMatches") : t("dispatch.noActiveRides")}
                      </div>
                    )}
                    {shownActiveRides.map((ride) => (
                      <div
                        key={ride.id}
                        className={`db-ride-card${selectedRide === ride.id ? " selected" : ""}`}
                        onClick={() =>
                          rideDetail?.id === ride.id
                            ? setRideDetail(null)
                            : focusRideOnMap(ride)
                        }
                      >
                        <div className="db-ride-card-top">
                          <span
                            className="db-status-badge"
                            style={statusDot(ride)}
                          >
                            {rideStatusLabel(ride)}
                          </span>
                          <span className="db-ride-time">
                            {fmtTime(ride.created_at, { hour: "numeric", minute: "2-digit" })}
                          </span>
                        </div>
                        <div className="db-ride-name">
                          {(ride as any).passenger?.name ?? t("dispatch.unknownPassenger")}
                          {rideAccountName(ride) && <AccountBadge name={rideAccountName(ride)!} />}
                          {ride.service_type === "delivery" && <DeliveryBadge ride={ride} />}
                        </div>
                        <div className="db-ride-route">
                          {ride.pickup_address} → {ride.dropoff_address}
                        </div>
                        <div className="db-ride-foot">
                          <span className="db-ride-foot-driver">{cardDriverLabel(ride)}</span>
                          {passengerTotal(ride) != null && (
                            <span className="db-ride-foot-fare">{passengerTotalText(ride)}</span>
                          )}
                        </div>
                        <AssignmentHold ride={ride} />
                        {(ride as any).passenger_flagged_at &&
                          !(ride as any).passenger_flag_resolved_at &&
                          (() => {
                            // Most urgent first — array_agg returns the reasons
                            // alphabetically, which would bury "not in the car"
                            // under "wrong destination".
                            const codes: string[] = [
                              ...((ride as any).passenger_flag_reasons ?? []),
                            ].sort(
                              (a, b) =>
                                FLAG_REASON_ORDER.indexOf(a) -
                                FLAG_REASON_ORDER.indexOf(b),
                            );
                            const note = (ride as any).passenger_flag_note;
                            // One reason reads as a sentence; several need a
                            // heading, or the list has nothing to hang off.
                            const single = codes.length <= 1;
                            return (
                              <div className="db-flag-box">
                                <span className="db-flag-glyph"><Icon name="flag" size={13} /></span>
                                <div className="db-flag-body">
                                  <div className="db-flag-head">
                                    {single
                                      ? flagLabel(codes[0])
                                      : t("dispatch.flaggedIssues", { count: codes.length })}
                                  </div>
                                  {!single && (
                                    <ul className="db-flag-list">
                                      {codes.map((code) => (
                                        <li key={code} className="db-flag-item">
                                          <span>
                                            {flagLabel(code)}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {note && (
                                    <div className="db-flag-note">“{note}”</div>
                                  )}
                                  <button
                                    className="db-flag-resolve"
                                    style={{ marginTop: 6 }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      resolveFlag(ride.id);
                                    }}
                                  >
                                    {t("reports.markResolved")}
                                  </button>
                                </div>
                              </div>
                            );
                          })()}
                        {/* Assign, Edit and Cancel live in the panel this card
                            opens (Victor 2026-10-26: cards carry information,
                            the panel carries the actions). */}
                        {ride.status === "offered" && (
                          <div className="db-pending-badge">
                            <Icon name="hourglass" /> {t("dispatch.awaitingConfirmation")}
                          </div>
                        )}
                      </div>
                    ))}

                    {(scheduledRides.length > 0 || searchingRides) && (
                      <>
                        <div className="db-section-divider">
                          <span className="db-section-divider-title">
                            {t("dispatch.scheduledRides")}
                          </span>
                          <span
                            className="db-section-divider-count"
                          >
                            {shownScheduledRides.length}
                          </span>
                        </div>
                        {/* The coverage bar summarises the whole schedule, so
                            it is hidden while the list shows only matches. */}
                        {!searchingRides && (() => {
                          const soon = scheduledRides.filter((r: any) =>
                            r.scheduled_at && (new Date(r.scheduled_at).getTime() - Date.now()) <= 24 * 60 * 60_000
                          );
                          const uncovered = soon.filter((r: any) => r.coverage_status === "uncovered").length;
                          const atRisk    = soon.filter((r: any) => r.coverage_status === "at_risk").length;
                          const barColor  = uncovered > 0 ? "var(--c-red)" : atRisk > 0 ? "var(--c-amber)" : "var(--c-green)";
                          const barText   = uncovered > 0
                            ? t("coverage.barUncovered", { count: uncovered }) +
                              (atRisk > 0 ? ` · ${t("coverage.barAtRiskSuffix", { count: atRisk })}` : "")
                            : atRisk > 0
                              ? t("coverage.barAtRisk", { count: atRisk })
                              : soon.length > 0
                                ? t("coverage.barAllCovered")
                                : t("coverage.barNoRides");
                          return (
                            <div className="db-cov-bar">
                              <span className="db-cov-bar-dot" style={{ background: barColor }} />
                              <span className="db-cov-bar-text">{barText}</span>
                            </div>
                          );
                        })()}
                        {searchingRides && shownScheduledRides.length === 0 && (
                          <div className="db-empty">{t("dispatch.searchNoMatches")}</div>
                        )}
                        {shownScheduledRides.map((ride) => (
                          <ScheduledRideCard
                            key={ride.id}
                            ride={ride}
                            accountName={rideAccountName(ride) ?? undefined}
                            onCardClick={() => setRideDetail(ride)}
                          />
                        ))}
                      </>
                    )}

                    <div className="db-section-divider">
                      <span className="db-section-divider-title">{t("dispatch.recent")}</span>
                      <span
                        className="db-section-divider-count"
                        style={{ color: "var(--c-text-2)" }}
                      >
                        {shownRecentRides.length}
                      </span>
                    </div>
                    {searchingRides && shownRecentRides.length === 0 && (
                      <div className="db-empty">{t("dispatch.searchNoMatches")}</div>
                    )}
                    {shownRecentRides.map(renderPastRideCard)}
                  </div>
                </>
              )}

              {tab === "drivers" && (
                <>
                  <div className="db-panel-header">
                    <div className="db-panel-title">{t("nav.drivers")}</div>
                    <div className="db-panel-count">{drivers.filter(d => !(d as any).profile?.deleted_at).length}</div>
                  </div>
                  <div className="db-panel-scroll">
                    <div
                      className="db-section-divider"
                      style={{ marginTop: 0, borderTop: "none", paddingTop: 4 }}
                    >
                      <span className="db-section-divider-title">
                        {t("drivers.addDriver")}
                      </span>
                    </div>
                    <form
                      onSubmit={createInvite}
                      className="db-invite-form"
                      style={{ marginTop: 8 }}
                    >
                      <div style={{ display: "flex", gap: 8 }}>
                        <input
                          className="db-invite-input"
                          style={{ flex: 1, minWidth: 0 }}
                          placeholder={t("drivers.firstNamePlaceholder")}
                          value={inviteFirst}
                          onChange={(e) => setInviteFirst(e.target.value)}
                          autoComplete="off"
                        />
                        <input
                          className="db-invite-input"
                          style={{ flex: 1, minWidth: 0 }}
                          placeholder={t("drivers.lastNamePlaceholder")}
                          value={inviteLast}
                          onChange={(e) => setInviteLast(e.target.value)}
                          autoComplete="off"
                        />
                      </div>
                      {/* The driver's sign-in is matched against this number,
                          so the country has to be the one they sign in with:
                          a mismatch reaches them as "Wrong number". */}
                      <PhoneInput field={inviteField} />
                      <div className="db-phone-hint">{t("common.phoneCountryHint")}</div>
                      <button
                        className="db-invite-btn"
                        type="submit"
                        disabled={inviteLoading}
                      >
                        {inviteLoading ? t("drivers.creating") : t("drivers.createInvite")}
                      </button>
                    </form>
                    {pendingInvites.length > 0 && (
                      <>
                        <div className="db-section-divider">
                          <span className="db-section-divider-title">
                            {t("drivers.invites")}
                          </span>
                          <span
                            className="db-section-divider-count"
                            style={{ color: "var(--c-amber-text)" }}
                          >
                            {pendingInvites.length}
                          </span>
                        </div>
                        {pendingInvites.map((invite) => {
                          // Status is derived, never stored (design 10.2):
                          // joined invites are not in this list.
                          const msLeft = new Date(invite.expires_at).getTime() - Date.now();
                          const expired = msLeft <= 0;
                          const status = expired ? "expired" : invite.sent_at ? "sent" : "created";
                          const daysLeft = Math.max(1, Math.ceil(msLeft / 86_400_000));
                          const busy = inviteBusy === invite.id;
                          const note = inviteNote?.id === invite.id ? inviteNote : null;
                          return (
                            <div key={invite.id} className="db-invite-card">
                              <div className="db-invite-card-top">
                                <div className="db-invite-name">
                                  {invite.first_name && invite.last_name
                                    ? `${invite.first_name} ${invite.last_name}`
                                    : invite.name}
                                </div>
                                <span
                                  className="db-status-badge"
                                  style={{ "--dot": status === "expired" ? "var(--c-red)" : status === "sent" ? "var(--c-green)" : "var(--c-amber)" } as React.CSSProperties}
                                >
                                  {t(`drivers.inviteStatus.${status}`)}
                                </span>
                              </div>
                              <div className="db-invite-phone">
                                {formatPhoneDisplay(invite.phone)}
                                {" · "}
                                {expired ? t("drivers.inviteExpired") : t("drivers.expiresInDays", { count: daysLeft })}
                              </div>
                              <div className="db-invite-code-row">
                                <span
                                  className="db-invite-code"
                                  style={expired ? { color: "var(--c-text-3)", textDecoration: "line-through" } : undefined}
                                >
                                  {invite.code}
                                </span>
                                <div style={{ display: "flex", gap: 6 }}>
                                  {!expired && (
                                    <button
                                      className="db-copy-btn db-copy-icon"
                                      onClick={() => navigator.clipboard.writeText(invite.code)}
                                      title={t("discounts.copyCode")}
                                      aria-label={t("discounts.copyCode")}
                                    >
                                      <Icon name="copy" size={13} />
                                    </button>
                                  )}
                                  <button
                                    className="db-copy-btn"
                                    disabled={busy}
                                    onClick={() => textInvite(invite)}
                                  >
                                    {busy ? t("drivers.texting") : expired ? t("drivers.resend") : invite.sent_at ? t("drivers.textAgain") : t("drivers.textLink")}
                                  </button>
                                  <button
                                    className="db-revoke-btn"
                                    disabled={busy}
                                    onClick={() => revokeInvite(invite.id)}
                                  >
                                    {t("drivers.revoke")}
                                  </button>
                                </div>
                              </div>
                              {note && (
                                <div
                                  style={{ fontSize: 11, marginTop: 6, color: note.ok ? "var(--c-green)" : "var(--c-red)" }}
                                >
                                  {note.text}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </>
                    )}
                    <div className="db-section-divider">
                      <span className="db-section-divider-title">
                        {t("reports.allDrivers")}
                      </span>
                      <span
                        className="db-section-divider-count"
                        style={{ color: "var(--c-text-2)" }}
                      >
                        {drivers.filter(d => !(d as any).profile?.deleted_at).length}
                      </span>
                    </div>
                    <input
                      className="db-driver-search"
                      placeholder={t("drivers.searchPlaceholder")}
                      value={driverSearch}
                      onChange={e => setDriverSearch(e.target.value)}
                    />
                    {filteredDrivers.length === 0 && (
                      <div className="db-empty">{driverSearch.trim() ? t("drivers.noMatches") : t("drivers.noneRegistered")}</div>
                    )}
                    {filteredDrivers.map((driver) => {
                      const driverActiveRide = rides.find(
                        (r) =>
                          r.driver_id === driver.id &&
                          [
                            "offered",
                            "assigned",
                            "driver_arriving",
                            "in_progress",
                          ].includes(r.status),
                      );
                      const avatarUrl = (driver as any).profile?.avatar_url;
                      const isAccountActive: boolean = (driver as any).profile?.is_active ?? true;
                      const isDeactivationPending: boolean = (driver as any).profile?.deactivation_pending ?? false;
                      const presence = driverPresence(driver as any);
                      // See the detail panel: 'offered' is not yet a commitment.
                      const awaitingReply = driverActiveRide?.status === "offered";
                      return (
                        <div
                          key={driver.id}
                          className="db-driver-card"
                          style={!isAccountActive ? { opacity: 0.65 } : undefined}
                          onClick={() => setSelectedDriver(driver)}
                        >
                          <div className="db-driver-card-top">
                            {avatarUrl ? (
                              <img
                                src={avatarUrl}
                                alt=""
                                className="db-driver-avatar-photo"
                                onError={(e) => {
                                  (e.target as HTMLImageElement).style.display =
                                    "none";
                                }}
                              />
                            ) : (
                              <div className="db-driver-avatar">
                                {((driver as any).profile?.name ?? "D")
                                  .split(" ")
                                  .map((n: string) => n[0])
                                  .join("")
                                  .slice(0, 2)}
                              </div>
                            )}
                            <div style={{ flex: 1 }}>
                              <div className="db-driver-name">
                                <span className="db-driver-name-text">
                                  {(driver as any).profile?.name ?? t("common.unknown")}
                                </span>
                                {/* Dispatch speaks in car numbers, so this sits
                                    on the name row rather than in the small
                                    print — but grey and unfilled, so the status
                                    colour stays the only colour on the card. */}
                                {(driver as any).car_number && (
                                  <span className="db-car-num">
                                    {t("drivers.carShort")} {(driver as any).car_number}
                                  </span>
                                )}
                              </div>
                              <div className="db-driver-sub">
                                {formatDriverNumber((driver as any).driver_number, driverNumFormat)
                                  ? `${formatDriverNumber((driver as any).driver_number, driverNumFormat)} · `
                                  : ""}
                                {driver.vehicle_make} {driver.vehicle_model} ·{" "}
                                {driver.plate_number}
                                {driver.seats != null ? ` · ${t("drivers.seats", { count: driver.seats })}` : ""}
                                {(driver as any).vehicle_class_name ? ` · ${(driver as any).vehicle_class_name}` : ""}
                                {driver.wheelchair_accessible ? " \u00B7 \u267F" : ""}
                              </div>
                              {(driver as any).profile?.phone && (
                                <div className="db-driver-sub">
                                  {formatPhoneDisplay((driver as any).profile.phone)}
                                </div>
                              )}
                              {!isAccountActive ? (
                                <div style={{ fontSize: 11, color: "var(--c-red)", marginTop: 3, fontWeight: 500 }}>
                                  {t("common.deactivated")}
                                </div>
                              ) : isDeactivationPending ? (
                                <div style={{ fontSize: 11, color: "var(--c-amber-text)", marginTop: 3, fontWeight: 500 }}>
                                  <Icon name="hourglass" /> {t("drivers.deactivationPending")}
                                </div>
                              ) : presence === "offline" ? null : awaitingReply ? (
                                <div style={{ fontSize: 11, color: "var(--c-amber-text)", marginTop: 3, fontWeight: 500 }}>
                                  <Icon name="clock" /> {t("drivers.offeredAwaiting")}
                                </div>
                              ) : driverActiveRide ? (
                                <div className="db-driver-status-on-ride">
                                  {t("drivers.onARide")}
                                  {driverActiveRide.status === "in_progress" && isRideSilent(driver as any) ? ` · ${t("drivers.outOfContactLower")}` : ""}
                                </div>
                              ) : (
                                <div className="db-driver-status-available">
                                  {t("drivers.available")}
                                </div>
                              )}
                            </div>
                            <div
                              className="db-online-dot"
                              style={{
                                background: !isAccountActive
                                  ? "var(--c-red)"
                                  : presence === "online"
                                  ? "var(--c-green)"
                                  : "var(--c-text-3)",
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <div className="db-map-wrap">
              {alertsOpen && (
                <div className="db-alerts">
                  <div className="db-alerts-head">
                    <span className="db-alerts-title">{t("attention.title")}</span>
                    {alerts.length > 0 && (
                      <span className="db-alerts-count">{alerts.length}</span>
                    )}
                    <button
                      className="db-alerts-close"
                      style={{ marginLeft: "auto" }}
                      onClick={() => {
                        const next = !alertSound;
                        setAlertSound(next);
                        localStorage.setItem(
                          "db-alert-sound",
                          next ? "on" : "off",
                        );
                        if (next) playAlertChime(); // confirm what you enabled
                      }}
                      title={
                        alertSound
                          ? t("attention.soundOn")
                          : t("attention.soundOff")
                      }
                    >
                      <Icon name={alertSound ? "bell" : "bellOff"} size={14} />
                    </button>
                    <button
                      className="db-alerts-close"
                      style={{ marginLeft: 0 }}
                      onClick={() => setAlertsOpen(false)}
                      title={t("common.close")}
                    >
                      ✕
                    </button>
                  </div>
                  {alerts.length === 0 ? (
                    <div className="db-alerts-empty">{t("attention.empty")}</div>
                  ) : (
                    <div className="db-alerts-scroll">
                      {alerts.map((a) => {
                        const ride = rides.find((r) => r.id === a.rideId);
                        return (
                          <button
                            key={a.key}
                            className={
                              "db-alert-row" +
                              (a.source === "passenger_flag" ? " flag" : "")
                            }
                            onClick={() => {
                              // Into the board, not an action in isolation.
                              // focusRideOnMap, not a bare setRideDetail: it
                              // also sets selectedRide and frames the map with
                              // the route, which is what the ride card does and
                              // what makes the click land somewhere useful.
                              if (ride) focusRideOnMap(ride);
                            }}
                          >
                            <span className="db-alert-glyph">
                              <Icon name={a.source === "passenger_flag" ? "flag" : "hourglass"} size={13} />
                            </span>
                            <span className="db-alert-body">
                              <span className="db-alert-title">{a.title}</span>
                              {a.detail && (
                                <span className="db-alert-detail">{a.detail}</span>
                              )}
                              <span className="db-alert-meta">
                                {(ride as any)?.passenger?.name ?? t("reports.passenger")}
                                {" · "}
                                {fmtTime(a.at, { hour: "numeric", minute: "2-digit" })}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {selectedDriver && !trailDriver && (
                <DriverDetailPanel
                  driver={selectedDriver}
                  rides={rides}
                  companyId={profile.company_id!}
                  dispatcherId={profile.id}
                  onClose={() => { setSelectedDriver(null); setDetailOverlayActive(false); }}
                  onDeactivate={(hasActiveRide) => deactivateDriver(selectedDriver.id, hasActiveRide)}
                  onActivate={() => activateDriver(selectedDriver.id)}
                  onDelete={() => deleteDriver(selectedDriver.id)}
                  isAdmin={isAdmin}
                  driverNumFormat={driverNumFormat}
                  companyName={companyName}
                  onVehicleUpdated={(updates) => { setSelectedDriver((prev: any) => ({ ...prev, ...updates })); fetchDrivers(); }}
                  onOverlayChange={setDetailOverlayActive}
                  onViewTrail={() => openTrail(selectedDriver)}
                />
              )}
              <div
                ref={mapRef}
                className="db-map"
                style={{ visibility: selectedDriver && !trailDriver ? "hidden" : "visible" }}
              />

              {/* Hidden with the map it controls — a driver detail panel covers
                  the board entirely. */}
              {!(selectedDriver && !trailDriver) && (
                <div className="db-map-view-ctl">
                  <button
                    type="button"
                    className="db-map-view-btn"
                    onClick={() => recenterMap()}
                    title={savedView ? t("mapView.recenterSaved") : t("mapView.recenterDefault")}
                    aria-label={savedView ? t("mapView.recenterSaved") : t("mapView.recenterDefault")}
                  >
                    <IconCrosshair />
                  </button>
                  <span className="db-map-view-sep" />
                  <button
                    type="button"
                    className="db-map-view-btn"
                    onClick={saveMapView}
                    title={savedView ? t("mapView.update") : t("mapView.save")}
                    aria-label={savedView ? t("mapView.update") : t("mapView.save")}
                  >
                    <IconPin />
                  </button>
                  {viewJustSaved && (
                    <span className="db-map-view-flash">{t("mapView.saved")}</span>
                  )}
                </div>
              )}

              {trailDriver && (
                <div className="db-trail">
                  <div className="db-trail-head">
                    <div>
                      <div className="db-trail-name">
                        {trailDriver.profile?.name ?? t("rideDetail.driver")}
                      </div>
                      <div className="db-trail-sub">{t("drivers.locationHistory")}</div>
                    </div>
                    <button className="db-trail-close" onClick={closeTrail} type="button">
                      {t("common.close")}
                    </button>
                  </div>

                  <div className="db-trail-dates">
                    <button onClick={() => shiftTrailDate(-1)} type="button">‹</button>
                    <input
                      type="date"
                      value={trailDate}
                      max={localDayISO(new Date())}
                      onChange={(e) => { setTrailDate(e.target.value); setScrubT(null); }}
                    />
                    <button
                      onClick={() => shiftTrailDate(1)}
                      type="button"
                      disabled={trailDate >= localDayISO(new Date())}
                    >
                      ›
                    </button>
                  </div>

                  {trailLoading ? (
                    <div className="db-trail-empty">{t("common.loading")}</div>
                  ) : trailError ? (
                    <div className="db-trail-empty">{t("trail.loadFailed", { reason: trailError })}</div>
                  ) : !trail || trail.fixCount === 0 ? (
                    <>
                      <TrailShiftList shifts={trailShifts} />
                      <div className="db-trail-empty">
                        {t("trail.noneThisDay")}
                        <div className="db-trail-note">{t("trail.noneNote")}</div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="db-trail-stats">
                        <div>
                          <span>{formatKm(trail.distanceM)}</span>
                          {t("trail.driven")}
                        </div>
                        <div>
                          <span>{formatDuration(trail.idleMs)}</span>
                          {t("trail.stopped")}
                        </div>
                        <div>
                          <span>{trail.stops.length}</span>
                          {t("trail.stops", { count: trail.stops.length })}
                        </div>
                      </div>

                      {trail.firstAt != null && trail.lastAt != null && (
                        <div className="db-trail-scrub">
                          <div className="db-trail-scrub-head">
                            <span>{clockOf(trail.firstAt)}</span>
                            <strong>
                              {scrubT == null ? t("trail.wholeDay") : clockOf(scrubT)}
                            </strong>
                            <span>{clockOf(trail.lastAt)}</span>
                          </div>
                          <input
                            type="range"
                            min={trail.firstAt}
                            max={trail.lastAt}
                            step={60_000}
                            value={scrubT ?? trail.firstAt}
                            onChange={(e) => setScrubT(Number(e.target.value))}
                          />
                          {scrubT != null && (
                            <button
                              className="db-trail-reset"
                              onClick={() => setScrubT(null)}
                              type="button"
                            >
                              {t("trail.showWholeDay")}
                            </button>
                          )}
                        </div>
                      )}

                      <div className="db-trail-legend">
                        <span><i className="fare" />{t("trail.onAFare")}</span>
                        <span><i className="idle" />{t("trail.betweenFares")}</span>
                      </div>

                      <TrailShiftList shifts={trailShifts} />

                      {trail.stops.length > 0 && (
                        <div className="db-trail-stops">
                          {trail.stops.map((stop, i) => (
                            <button
                              key={stop.from}
                              className="db-trail-stop"
                              type="button"
                              onClick={() => setScrubT(stop.from)}
                            >
                              <span className="db-trail-stop-n">{i + 1}</span>
                              <span className="db-trail-stop-time">
                                {stop.ongoing ? t("trail.since", { time: clockOf(stop.from) }) : `${clockOf(stop.from)} – ${clockOf(stop.to)}`}
                              </span>
                              <span className="db-trail-stop-dur">
                                {stop.ongoing ? t("trail.parkedNow", { duration: formatDuration(stop.to - stop.from) }) : formatDuration(stop.to - stop.from)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {rideDetail && !editingRide && !selectedDriver && LIVE_STATUSES.has(rideDetail.status) && (() => {
                const rd = rideDetail;
                const pax = (rd as any).passenger;
                const drvProfile = (rd as any).driver?.profile;
                const drvRow = rd.driver_id ? drivers.find((d) => d.id === rd.driver_id) : null;
                const tracking = !!(drvRow && (drvRow as any).current_lat && (drvRow as any).current_lng);
                const vehicle = drvRow
                  ? [drvRow.vehicle_make, drvRow.vehicle_model].filter(Boolean).join(" ")
                  : "";
                return (
                  <div className="db-ride-float">
                    <div className="db-ride-float-head">
                      <span
                        className="db-status-badge"
                        style={statusDot(rd)}
                      >
                        {rideStatusLabel(rd)}
                      </span>
                      <span className="db-ride-float-time">
                        {fmtTime(rd.created_at, { hour: "numeric", minute: "2-digit" })}
                      </span>
                      <button
                        className="db-ride-float-close"
                        onClick={() => setRideDetail(null)}
                        title={t("common.close")}
                      >
                        ×
                      </button>
                    </div>

                    <div className="db-ride-float-pax">{pax?.name ?? t("dispatch.unknownPassenger")}</div>

                    {/* Driver */}
                    <div className="db-live-driver">
                      <div>
                        <div className="db-live-driver-name">
                          {rd.driver_id ? (drvProfile?.name ?? t("rideDetail.driver")) : t("rideDetail.unassigned")}
                        </div>
                        {vehicle && <div className="db-live-driver-veh">{vehicle}</div>}
                      </div>
                      {rd.driver_id && (
                        <span className="db-live-track" style={{ color: tracking ? "var(--c-green)" : "var(--c-text-2)" }}>
                          <span className="db-live-dot" style={{ background: tracking ? "var(--c-green)" : "var(--c-text-2)" }} />
                          {tracking ? t("dispatch.live") : t("dispatch.noSignal")}
                        </span>
                      )}
                    </div>

                    {/* Route */}
                    <div className="db-live-route">
                      <div className="db-live-stop">
                        <span className="db-live-stop-dot" style={{ background: "var(--c-blue)" }} />
                        <div>
                          <div className="db-live-stop-label">{t("reports.pickup")}</div>
                          <div className="db-live-stop-addr">{rd.pickup_address}</div>
                        </div>
                      </div>
                      <div className="db-live-stop">
                        <span className="db-live-stop-dot" style={{ background: "var(--c-brand-fill)" }} />
                        <div>
                          <div className="db-live-stop-label">{t("reports.dropoff")}</div>
                          <div className="db-live-stop-addr">{rd.dropoff_address}</div>
                        </div>
                      </div>
                    </div>

                    {rd.service_type === "delivery" && (
                      <DeliveryDetails
                        key={rd.id}
                        rideId={rd.id}
                        delivery={rd.delivery}
                        returnUnpaid={returnUnpaid(rd)}
                        companyId={profile.company_id!}
                        dispatcherId={profile.id}
                        onOpenRide={openRideById}
                      />
                    )}

                    {/* Fare / payment */}
                    <div className="db-live-chips">
                      <span className="db-live-chip">
                        {passengerTotalText(rd)}
                      </span>
                      <span className="db-live-chip">
                        {payMethodText(rd)}
                      </span>
                    </div>

                    {/* Contact — copy number, no link launch */}
                    {(pax?.phone || drvProfile?.phone) && (
                      <div className="db-ride-float-contacts">
                        {pax?.phone && (
                          <div className="db-phone-row">
                            <span className="db-phone-role">{t("rideDetail.passenger")}</span>
                            <span className="db-phone-num">{pax.phone}</span>
                            <button className="db-phone-copy" onClick={() => copyPhone(pax.phone)}>
                              {copiedPhone === pax.phone ? t("dispatch.copied") : t("drivers.copy")}
                            </button>
                          </div>
                        )}
                        {drvProfile?.phone && (
                          <div className="db-phone-row">
                            <span className="db-phone-role">{t("rideDetail.driver")}</span>
                            <span className="db-phone-num">{drvProfile.phone}</span>
                            <button className="db-phone-copy" onClick={() => copyPhone(drvProfile.phone)}>
                              {copiedPhone === drvProfile.phone ? t("dispatch.copied") : t("drivers.copy")}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* The ride's actions, moved here off the card. Assigning
                        is offered until the driver is on the way; a ride in
                        progress keeps Edit and Cancel, which is the only way
                        out when a driver mis-marks pickup. */}
                    {assigningRide === rd.id ? (
                      renderPicker(rd)
                    ) : (
                      <div className="db-float-actions">
                        {(rd.status === "pending" || rd.status === "offered" || rd.status === "assigned") && (
                          <button
                            className="db-float-primary"
                            onClick={() => setAssigningRide(rd.id)}
                          >
                            {rd.driver_id ? t("dispatch.reassignDriver") : t("dispatch.assignDriver")}
                          </button>
                        )}
                        <button className="db-assign-btn" style={{ marginTop: 0 }} onClick={() => startEditRide(rd)}>
                          {t("common.edit")}
                        </button>
                        <button className="db-cancel-ride-btn" onClick={() => setCancelPendingId(rd.id)}>
                          {t("dispatch.cancelRide")}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      </div>

      {bookingOpen && (
        <div className="db-modal-overlay">
          <div className="db-modal">
            <div className="db-modal-title">{t("booking.title")}</div>
            <form
              onSubmit={createManualBooking}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              {cashPaused && !bookAccount && (
                <div role="status" style={{ padding: "12px 14px", border: "1px solid var(--c-red)", borderRadius: 9, background: "var(--c-surface-alt)", fontSize: 13, lineHeight: 1.5 }}>
                  <strong>{t("billing.cashPausedTitle")}.</strong>{" "}
                  {bookAccounts.length > 0 ? t("booking.cashPausedPick")
                    : `${t(bookLookedUp ? "booking.cashPausedThis" : "booking.cashPausedOnly")} ${t(
                        cash?.why === "no_card"
                          ? (isAdmin ? "booking.cashPausedAddCard" : "booking.cashPausedAskCard")
                          : (isAdmin ? "booking.cashPausedPay" : "booking.cashPausedAskPay"))}`}
                </div>
              )}
              {/* Deliveries are card only (courier slice 8, Victor 2026-12-07)
                  and dispatch books cash, so dispatch doesn't book deliveries
                  until business-account billing (slice 11). The delivery path
                  below stays for that; the database refuses a cash delivery. */}
              {DISPATCH_BOOKS_DELIVERIES && courierEnabled && (
                <div className="db-billto" role="radiogroup" aria-label={t("courier.serviceType")}>
                  {(["ride", "delivery"] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      role="radio"
                      aria-checked={bookService === k}
                      className={bookService === k ? "on" : ""}
                      onClick={() => setBookService(k)}
                    >
                      {k === "ride" ? t("courier.serviceRide") : `📦 ${t("courier.serviceDelivery")}`}
                    </button>
                  ))}
                </div>
              )}
              <div>
                <label className="db-modal-label">
                  {isDelivery ? t("courier.senderPhone") : t("booking.passengerPhone")}
                </label>
                <PhoneInput
                  field={bookField}
                  variant="modal"
                  autoFocus
                  required
                  onBlur={async () => {
                    const phone = bookField.e164;
                    if (!phone) return;
                    const { data } = (await supabase
                      .rpc("find_passenger_by_phone", { p_phone: phone })
                      .maybeSingle()) as {
                      data: { id: string; name: string | null } | null;
                    };
                    setBookPassengerId(data?.id ?? null);
                    setBookPassengerAccount(null);
                    setBookAccounts([]);
                    setBookBillTo("cash");
                    if (data?.id) {
                      const { data: badges } = await supabase.rpc("ba_badges_for", { p_profiles: [data.id] });
                      const list = ((badges ?? []) as { account_id: string; account_name: string }[])
                        .slice()
                        .sort((a, b) => a.account_name.localeCompare(b.account_name));
                      if (list[0]) {
                        setBookPassengerAccount(list[0].account_name);
                        setBookAccounts(list);
                        // Never pre-selected, except when it is the only way to book.
                        if (cashPaused && list.length === 1) setBookBillTo(list[0].account_id);
                      }
                    }
                    setBookLookedUp(true);
                    if (data?.name) {
                      setBookPassengerName(data.name);
                      setBookPassengerRegistered(true);
                    } else {
                      setBookPassengerRegistered(false);
                    }
                  }}
                  // Editing the number invalidates the lookup it came from —
                  // otherwise the green "registered" badge and the prefilled
                  // name stay on screen for a DIFFERENT passenger's number.
                  onEdit={() => {
                    setBookLookedUp(false);
                    setBookPassengerRegistered(false);
                    setBookPassengerId(null);
                    setBookPassengerAccount(null);
                    setBookAccounts([]);
                    setBookBillTo("cash");
                  }}
                />
                <div className="db-phone-hint">{t("common.phoneCountryHint")}</div>
              </div>
              <div>
                <label className="db-modal-label">
                  {t("booking.passengerName")}{" "}
                  {bookPassengerRegistered ? (
                    <span
                      style={{
                        fontSize: 10,
                        color: "var(--c-green)",
                        fontWeight: 400,
                        marginLeft: 6,
                        textTransform: "none",
                        letterSpacing: 0,
                      }}
                    >
                      {t("booking.registered")}
                    </span>
                  ) : (
                    <span
                      style={{
                        fontSize: 10,
                        color: "var(--c-text-2)",
                        fontWeight: 400,
                        marginLeft: 6,
                        textTransform: "none",
                        letterSpacing: 0,
                      }}
                    >
                      {t("booking.ifNotRegistered")}
                    </span>
                  )}
                  {bookPassengerRegistered && bookPassengerAccount && (
                    <AccountBadge name={bookPassengerAccount} />
                  )}
                </label>
                <input
                  className="db-modal-input"
                  placeholder={t("booking.guestName")}
                  value={bookPassengerName}
                  onChange={(e) => setBookPassengerName(e.target.value)}
                  readOnly={bookPassengerRegistered}
                  style={bookPassengerRegistered ? { opacity: 0.5, cursor: "default" } : undefined}
                />
              </div>
              <div style={{ position: "relative" }}>
                <label className="db-modal-label">{t("booking.pickupAddress")}</label>
                <input
                  ref={pickupInputRef}
                  className="db-modal-input"
                  placeholder={t("booking.addressPlaceholder")}
                  value={bookPickup}
                  onChange={(e) => {
                    setBookPickup(e.target.value);
                    setBookPickupCoords(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.preventDefault();
                  }}
                  required
                />
                {bookPickupCoords && (
                  <span
                    style={{
                      position: "absolute",
                      right: 10,
                      top: 34,
                      fontSize: 11,
                      color: "var(--c-green)",
                    }}
                  >
                    ✓
                  </span>
                )}
              </div>
              <div style={{ position: "relative" }}>
                <label className="db-modal-label">{t("booking.dropoffAddress")}</label>
                <input
                  ref={dropoffInputRef}
                  className="db-modal-input"
                  placeholder={t("booking.addressPlaceholder")}
                  value={bookDropoff}
                  onChange={(e) => {
                    setBookDropoff(e.target.value);
                    setBookDropoffCoords(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.preventDefault();
                  }}
                  required
                />
                {bookDropoffCoords && (
                  <span
                    style={{
                      position: "absolute",
                      right: 10,
                      top: 34,
                      fontSize: 11,
                      color: "var(--c-green)",
                    }}
                  >
                    ✓
                  </span>
                )}
              </div>
              {isDelivery && (
                <>
                  <div>
                    <label className="db-modal-label">{t("courier.itemSize")}</label>
                    <div className="db-billto" role="radiogroup" aria-label={t("courier.itemSize")}>
                      {ITEM_SIZES.map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          role="radio"
                          aria-checked={bookItemSize === sz}
                          className={bookItemSize === sz ? "on" : ""}
                          onClick={() => setBookItemSize(sz)}
                        >
                          {t(`courier.size.${sz}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="db-modal-label">{t("courier.item")}</label>
                    <input
                      className="db-modal-input"
                      placeholder={t("courier.itemPlaceholder")}
                      maxLength={200}
                      value={bookItemDesc}
                      onChange={(e) => setBookItemDesc(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="db-modal-label">{t("courier.handling")}</label>
                    <input
                      className="db-modal-input"
                      placeholder={t("courier.handlingPlaceholder")}
                      maxLength={500}
                      value={bookHandling}
                      onChange={(e) => setBookHandling(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="db-modal-label">{t("courier.recipientName")}</label>
                    <input
                      className="db-modal-input"
                      maxLength={100}
                      value={bookRecipientName}
                      onChange={(e) => setBookRecipientName(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="db-modal-label">{t("courier.recipientPhone")}</label>
                    <PhoneInput field={recipientField} variant="modal" />
                  </div>
                  <div>
                    <label className="db-modal-label">
                      {t("courier.pickupContact")}
                      <span style={{ fontSize: 10, color: "var(--c-text-2)", fontWeight: 400, marginLeft: 6, textTransform: "none", letterSpacing: 0 }}>
                        {t("courier.pickupContactHint")}
                      </span>
                    </label>
                    <input
                      className="db-modal-input"
                      placeholder={t("courier.pickupContactName")}
                      maxLength={100}
                      value={bookPickupContactName}
                      onChange={(e) => setBookPickupContactName(e.target.value)}
                      style={{ marginBottom: 6 }}
                    />
                    <PhoneInput field={pickupContactField} variant="modal" />
                  </div>
                  <label className="db-access-toggle">
                    <input type="checkbox" checked={bookPin} onChange={(e) => setBookPin(e.target.checked)} />
                    <span>{t("courier.pinAtDelivery")}</span>
                    <span className="db-access-hint">{t("courier.pinAtDeliveryHint")}</span>
                  </label>
                  <label className="db-access-toggle">
                    <input
                      type="checkbox"
                      checked={bookProhibitedAck}
                      onChange={(e) => setBookProhibitedAck(e.target.checked)}
                    />
                    <span>{t("courier.prohibitedAck")}</span>
                    <span className="db-access-hint">{t("courier.prohibitedAckHint")}</span>
                  </label>
                </>
              )}
              {/* Bill to: only for a passenger on a business account, the
                  account listed first, never pre-selected (Victor 2026-12-01). */}
              {bookPassengerRegistered && bookAccounts.length > 0 && !isDelivery && (
                <div>
                  <label className="db-modal-label">{t("booking.billTo")}</label>
                  <div className="db-billto" role="radiogroup" aria-label={t("booking.billTo")}>
                    {bookAccounts.map((a) => (
                      <button
                        key={a.account_id}
                        type="button"
                        role="radio"
                        aria-checked={bookBillTo === a.account_id}
                        className={bookBillTo === a.account_id ? "on" : ""}
                        onClick={() => setBookBillTo(a.account_id)}
                      >
                        {a.account_name}
                      </button>
                    ))}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={bookBillTo === "cash" && !cashPaused}
                      className={bookBillTo === "cash" && !cashPaused ? "on" : ""}
                      disabled={cashPaused}
                      onClick={() => setBookBillTo("cash")}
                    >
                      {cashPaused ? t("booking.cashPausedOption") : t("rideDetail.cash")}
                    </button>
                  </div>
                </div>
              )}
              {bookAccount ? (
                <div>
                  {/* An account ride's price is the server's (book-account-ride):
                      no custom price and no discount (Victor 2026-11-14). */}
                  <label className="db-modal-label">
                    {t("booking.price")}
                    {bookAccountTrip && !shownAccountQuote && !bookAccountQuoteError && (
                      <span style={{ fontSize: 10, color: "var(--c-text-2)", fontWeight: 400, marginLeft: 6 }}>
                        {t("booking.calculating")}
                      </span>
                    )}
                  </label>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "2px 0" }}>
                    <span style={{ color: "var(--c-text-2)" }}>{t("booking.fare")}</span>
                    <span>{shownAccountQuote ? `${currencySymbol()}${shownAccountQuote.fare.toFixed(2)}` : "—"}</span>
                  </div>
                  {shownAccountQuote && shownAccountQuote.fee > 0 && (
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "2px 0" }}>
                      <span style={{ color: "var(--c-text-2)" }}>{t("booking.bookingFee")}</span>
                      <span>{currencySymbol()}{shownAccountQuote.fee.toFixed(2)}</span>
                    </div>
                  )}
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, fontWeight: 600, padding: "4px 0", borderTop: "1px solid var(--c-border)", marginTop: 2 }}>
                    <span>{t("booking.billedTo", { name: bookAccount.account_name })}</span>
                    <span>{shownAccountQuote ? `${currencySymbol()}${shownAccountQuote.total.toFixed(2)}` : "—"}</span>
                  </div>
                  {bookAccountQuoteError ? (
                    <div style={{ fontSize: 11, color: "var(--c-amber-text)", marginTop: 4 }}>
                      {accountRefusal(bookAccountQuoteError, bookAccount.account_name)}
                    </div>
                  ) : (
                    <div style={{ fontSize: 11, color: "var(--c-text-2)", marginTop: 4 }}>
                      {t("booking.acctPriceNote")}
                    </div>
                  )}
                </div>
              ) : (
                <div>
                  {/* The price block (booking-fee-design.md). The usual price is
                      the server's and is not typed; "Change price" opens a custom
                      fare with a required reason. Interim layout until the new-ride
                      form is redesigned. */}
                  <label className="db-modal-label">
                    {t("booking.price")}
                    {bookFareLoading && (
                      <span style={{ fontSize: 10, color: "var(--c-text-2)", fontWeight: 400, marginLeft: 6 }}>
                        {t("booking.calculating")}
                      </span>
                    )}
                  </label>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "2px 0" }}>
                    <span style={{ color: "var(--c-text-2)" }}>
                      {bookCustom ? t("booking.usualFare") : t("booking.fare")}
                    </span>
                    <span style={bookCustom ? { color: "var(--c-text-2)" } : undefined}>
                      {bookBaseFare != null ? `${currencySymbol()}${bookBaseFare.toFixed(2)}` : "—"}
                    </span>
                  </div>
                  {bookCustom && (
                    <>
                      <label className="db-modal-label" style={{ marginTop: 6 }}>{t("booking.customFare")}</label>
                      <input
                        className="db-modal-input"
                        placeholder="0.00"
                        type="number"
                        step="0.01"
                        value={bookFare}
                        onChange={(e) => setBookFare(e.target.value)}
                      />
                      <label className="db-modal-label" style={{ marginTop: 6 }}>{t("booking.customReason")}</label>
                      <input
                        className="db-modal-input"
                        placeholder={t("booking.customReasonPlaceholder")}
                        maxLength={200}
                        value={bookCustomReason}
                        onChange={(e) => setBookCustomReason(e.target.value)}
                      />
                    </>
                  )}
                  {bookDiscountLine && (
                    <div
                      style={{
                        fontSize: 11,
                        marginTop: 4,
                        color: bookDiscountLine.kind === "ok" ? "var(--c-green)" : "var(--c-amber-text)",
                      }}
                    >
                      {bookDiscountLine.text}
                    </div>
                  )}
                  {bookQuote && bookQuote.fee > 0 && (
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "2px 0" }}>
                      <span style={{ color: "var(--c-text-2)" }}>{t("booking.bookingFee")}</span>
                      <span>{currencySymbol()}{bookQuote.fee.toFixed(2)}</span>
                    </div>
                  )}
                  {bookQuote && (
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, fontWeight: 600, padding: "4px 0", borderTop: "1px solid var(--c-border)", marginTop: 2 }}>
                      <span>{t("booking.passengerPays")}</span>
                      <span>{currencySymbol()}{bookQuote.pays.toFixed(2)}</span>
                    </div>
                  )}
                  {isDelivery && !bookItemSize && !bookFareError && (
                    <div style={{ fontSize: 11, color: "var(--c-text-2)", marginTop: 4 }}>
                      {t("courier.pickSizeForPrice")}
                    </div>
                  )}
                  {bookFareError && (
                    <div style={{ fontSize: 11, color: "var(--c-amber-text)", marginTop: 4 }}>
                      {isDelivery && bookQuoteRefusal === "no_price" ? t("courier.errNoRates")
                        : isDelivery && bookQuoteRefusal === "courier_off" ? t("courier.errDisabled")
                        : t("booking.noPrice")}
                    </div>
                  )}
                  <button
                    type="button"
                    className="db-link-btn"
                    style={{ marginTop: 4, fontSize: 12, background: "none", border: 0, padding: 0, color: "var(--c-accent)", cursor: "pointer" }}
                    onClick={() => {
                      if (bookCustom) {
                        setBookCustom(false);
                        setBookCustomReason("");
                        if (bookBaseFare != null) setBookFare(bookBaseFare.toFixed(2));
                      } else {
                        setBookCustom(true);
                      }
                    }}
                  >
                    {bookCustom ? t("booking.useUsualPrice") : t("booking.changePrice")}
                  </button>
                </div>
              )}
              {vehicleClasses.length > 1 && !isDelivery && (
                <div>
                  <label className="db-modal-label">{t("drivers.vehicleClass")}</label>
                  <select
                    className="db-modal-select"
                    value={bookVehicleClassId}
                    onChange={(e) => setBookVehicleClassId(e.target.value)}
                  >
                    <option value="">{t("booking.anyVehicle")}</option>
                    {vehicleClasses.map((vc) => (
                      <option key={vc.id} value={vc.id}>
                        {vc.name}
                        {vc.capacity ? ` · ${t("drivers.seats", { count: vc.capacity })}` : ""}
                        {vc.surcharge_percent ? ` · +${vc.surcharge_percent}%` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {/* Accessibility — a requirement, not a tier, so it sits with
                  the vehicle choice rather than appearing as another class
                  with its own price. No surcharge, by design. */}
              {!isDelivery && (
              <label className="db-access-toggle">
                <input
                  type="checkbox"
                  checked={bookWheelchair}
                  onChange={(e) => setBookWheelchair(e.target.checked)}
                />
                <span>{t("booking.wheelchairRequired")}</span>
                <span className="db-access-hint">{t("booking.wheelchairHint")}</span>
              </label>
              )}
              {!isDelivery && (
              <div>
                <label className="db-modal-label">
                  {t("booking.discountCode")}{" "}
                  <span
                    style={{
                      fontSize: 10,
                      color: "var(--c-text-2)",
                      fontWeight: 400,
                      marginLeft: 6,
                      textTransform: "none",
                      letterSpacing: 0,
                    }}
                  >
                    {t("booking.discountCodeHint")}
                  </span>
                </label>
                <select
                  className="db-modal-select"
                  value={bookAccount ? "" : bookDiscountCode}
                  onChange={(e) => setBookDiscountCode(e.target.value)}
                  disabled={!!bookAccount}
                >
                  <option value="">{bookAccount ? t("booking.acctNoDiscount") : t("booking.noDiscount")}</option>
                  {availableDiscountCodes.map((c) => (
                    <option key={c.id} value={c.code}>
                      {c.code}
                      {c.label ? ` — ${c.label}` : ""} ·{" "}
                      {c.amount_type === "percent"
                        ? t("booking.percentOff", { n: c.amount })
                        : t("booking.amountOff", { amount: c.amount.toFixed(2) })}
                    </option>
                  ))}
                </select>
              </div>
              )}
              <div>
                <label className="db-modal-label">{t("dispatch.assignDriver")}</label>
                <select
                  className="db-modal-select"
                  value={bookDriver}
                  onChange={(e) => setBookDriver(e.target.value)}
                >
                  <option value="">{t("booking.noDriverYet")}</option>
                  {bookRanked.some((r) => !r.demoted) && (
                    <optgroup label={t("picker.bestMatch")}>
                      {bookRanked.filter((r) => !r.demoted).map((r) => (
                        <option key={r.driver.id} value={r.driver.id}>
                          {r.closest ? `★ ${driverOptionLabel(r, t)}` : driverOptionLabel(r, t)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {bookRanked.some((r) => r.demoted) && (
                    <optgroup label={t("picker.lessSuitable")}>
                      {bookRanked.filter((r) => r.demoted).map((r) => (
                        <option key={r.driver.id} value={r.driver.id}>
                          {driverOptionLabel(r, t)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
              <div>
                <label className="db-modal-label">{t("booking.scheduleFor")}</label>
                <input
                  className="db-modal-input"
                  type="datetime-local"
                  value={bookScheduled}
                  onChange={(e) => setBookScheduled(e.target.value)}
                />
              </div>
              {bookError && (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--c-red)",
                    background: "var(--c-surface-alt)",
                    borderRadius: 8,
                    padding: "8px 12px",
                    border: "1px solid var(--c-border)",
                  }}
                >
                  {bookError}
                </div>
              )}
              <div style={{ display: "flex", gap: 10, marginTop: 4 }}>
                <button
                  className="db-modal-cancel-btn"
                  type="button"
                  onClick={closeBooking}
                >
                  {t("common.cancel")}
                </button>
                <button
                  className="db-modal-submit-btn"
                  type="submit"
                  disabled={bookLoading || (cashPaused && !bookAccount)}
                >
                  {bookLoading
                    ? t("drivers.creating")
                    : isDelivery
                      ? t("courier.createDelivery")
                    : bookAccount && shownAccountQuote
                      ? t("booking.createOnAccount", { amount: shownAccountQuote.total.toFixed(2) })
                      : t("booking.createRide")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showAppLink && profile.company_id && (
        <AppLinkModal
          companyId={profile.company_id}
          companyName={companyName}
          onClose={() => setShowAppLink(false)}
        />
      )}

      {addingBillingCard && billing && (
        <BillingCardModal billing={billing} onClose={() => setAddingBillingCard(false)} />
      )}

      {refundTarget && (
        <RefundRideModal
          ride={refundTarget}
          onClose={() => setRefundTarget(null)}
          onDone={(message) => {
            // The ride row updates itself over Realtime (the function and the
            // Stripe webhook both write it), so there is nothing to refetch.
            setRefundTarget(null);
            alert(message);
          }}
        />
      )}

      {rideDetail && (editingRide || !LIVE_STATUSES.has(rideDetail.status)) && (
        <div
          className="db-modal-overlay"
          onClick={() => {
            setRideDetail(null);
            setEditingRide(false);
          }}
        >
          <div
            className="db-modal"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 16,
              }}
            >
              <div className="db-modal-title" style={{ marginBottom: 0 }}>
                {editingRide ? t("rideEdit.editRide") : t("rideEdit.rideDetails")}
                {/* The reference a passenger or driver will quote on the phone.
                    Selectable so a dispatcher can copy it into a report.
                    No null guard: ride_ref is NOT NULL in the DB (20260774). */}
                <span className="db-ride-ref">
                  {formatRideRef(rideDetail.ride_ref)}
                </span>
              </div>
              <button
                style={{
                  background: "none",
                  border: "none",
                  color: "var(--c-text-2)",
                  cursor: "pointer",
                  fontSize: 20,
                }}
                onClick={() => {
                  setRideDetail(null);
                  setEditingRide(false);
                }}
              >
                ×
              </button>
            </div>
            <div
              style={{
                display: "flex",
                gap: 8,
                marginBottom: 16,
                flexWrap: "wrap",
              }}
            >
              <span
                className="db-status-badge"
                style={statusDot(rideDetail)}
              >
                {rideStatusLabel(rideDetail)}
              </span>
              <span style={{ fontSize: 12, color: "var(--c-text-2)" }}>
                {fmtDateTime(rideDetail.created_at, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </span>
            </div>

            {editingRide ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {/* Pickup is history once the passenger is aboard, and
                    edit-ride's PICKUP_EDITABLE_ADMIN stops before in_progress —
                    so lock the field rather than let dispatch type an edit the
                    server will reject. */}
                <div style={{ position: "relative" }}>
                  <label className="db-modal-label">{t("rideEdit.pickupAddress")}</label>
                  <input
                    ref={editPickupInputRef}
                    className="db-modal-input"
                    placeholder={t("booking.addressPlaceholder")}
                    value={editPickup}
                    disabled={rideDetail.status === "in_progress"}
                    title={
                      rideDetail.status === "in_progress"
                        ? t("rideEdit.pickupLockedTitle")
                        : undefined
                    }
                    onChange={(e) => {
                      setEditPickup(e.target.value);
                      setEditPickupCoords(null);
                    }}
                    required
                  />
                  {rideDetail.status === "in_progress" && (
                    <div className="db-modal-hint">
                      {t("rideEdit.pickupLockedHint")}
                    </div>
                  )}
                  {editPickupCoords && (
                    <span
                      style={{
                        position: "absolute",
                        right: 10,
                        top: 34,
                        fontSize: 11,
                        color: "var(--c-green)",
                      }}
                    >
                      ✓
                    </span>
                  )}
                </div>
                <div style={{ position: "relative" }}>
                  <label className="db-modal-label">{t("rideEdit.dropoffAddress")}</label>
                  <input
                    ref={editDropoffInputRef}
                    className="db-modal-input"
                    placeholder={t("booking.addressPlaceholder")}
                    value={editDropoff}
                    onChange={(e) => {
                      setEditDropoff(e.target.value);
                      setEditDropoffCoords(null);
                    }}
                    required
                  />
                  {editDropoffCoords && (
                    <span
                      style={{
                        position: "absolute",
                        right: 10,
                        top: 34,
                        fontSize: 11,
                        color: "var(--c-green)",
                      }}
                    >
                      ✓
                    </span>
                  )}
                </div>
                <div>
                  <label className="db-modal-label">
                    {t("rideDetail.fareEstimate")}
                    {editFareLoading && (
                      <span
                        style={{
                          fontSize: 10,
                          color: "var(--c-text-2)",
                          fontWeight: 400,
                          marginLeft: 6,
                        }}
                      >
                        {t("booking.calculating")}
                      </span>
                    )}
                    {!editFareLoading && editAddressChanged && !editFareTouched && (
                      <span
                        style={{
                          fontSize: 10,
                          color: "var(--c-green)",
                          fontWeight: 400,
                          marginLeft: 6,
                        }}
                      >
                        {t("rideEdit.farePreview")}
                      </span>
                    )}
                    {editFareTouched && (
                      <span
                        style={{
                          fontSize: 10,
                          color: "var(--c-brand)",
                          fontWeight: 400,
                          marginLeft: 6,
                        }}
                      >
                        {t("rideEdit.fareManual")}
                      </span>
                    )}
                  </label>
                  <input
                    className="db-modal-input"
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={editFare}
                    onChange={(e) => {
                      setEditFare(e.target.value);
                      setEditFareTouched(true);
                    }}
                  />
                  {rideDetail.status === "in_progress" && !editFareTouched && (
                    <div className="db-modal-hint">
                      {t("rideEdit.fareMidRideHint")}
                    </div>
                  )}
                  {editFareTouched && (
                    <>
                      <label className="db-modal-label" style={{ marginTop: 6 }}>{t("booking.customReason")}</label>
                      <input
                        className="db-modal-input"
                        placeholder={t("booking.customReasonPlaceholder")}
                        maxLength={200}
                        value={editCustomReason}
                        onChange={(e) => setEditCustomReason(e.target.value)}
                      />
                    </>
                  )}
                </div>
                {/* Hidden mid-ride: the passenger is in whatever car turned
                    up, so a class change here would only move the surcharge.
                    Dispatch corrects the money with the fare box instead. */}
                {vehicleClasses.length > 1 && rideDetail.status !== "in_progress" && rideDetail.service_type !== "delivery" && (
                  <div>
                    <label className="db-modal-label">{t("drivers.vehicleClass")}</label>
                    <select
                      className="db-modal-select"
                      value={editVehicleClassId}
                      onChange={(e) => {
                        setEditVehicleClassId(e.target.value);
                        setEditVehicleClassTouched(true);
                      }}
                    >
                      <option value="">{t("booking.anyVehicle")}</option>
                      {vehicleClasses.map((vc) => (
                        <option key={vc.id} value={vc.id}>
                          {vc.name}
                          {vc.capacity ? ` · ${t("drivers.seats", { count: vc.capacity })}` : ""}
                          {vc.surcharge_percent ? ` · +${vc.surcharge_percent}%` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {/* Accessibility — no surcharge, by design. Turning it ON
                    detaches an assigned or claiming driver whose vehicle
                    cannot serve it; edit-ride does that server-side, because
                    re-asking a driver with no ramp just gets another yes. */}
                {rideDetail.service_type !== "delivery" && (
                <label className="db-access-toggle">
                  <input
                    type="checkbox"
                    checked={editWheelchair}
                    onChange={(e) => setEditWheelchair(e.target.checked)}
                  />
                  <span>{t("booking.wheelchairRequired")}</span>
                  <span className="db-access-hint">{t("booking.wheelchairHint")}</span>
                </label>
                )}
                <div>
                  <label className="db-modal-label">{t("rideEdit.paymentMethod")}</label>
                  <select
                    className="db-modal-select"
                    value={editPayment}
                    disabled
                    title={t("rideEdit.paymentLockedTitle")}
                  >
                    <option value="cash">{t("rideDetail.cash")}</option>
                    <option value="card">{t("rideDetail.card")}</option>
                  </select>
                  <div className="db-modal-hint">{t("rideEdit.paymentLockedHint")}</div>
                </div>
                {/* A booked time can move until the pickup actually happens —
                    edit-ride allows it through `assigned`, and dispatch moving
                    a confirmed driver's ride is a real job. Doing so clears the
                    driver's confirmation and asks them to re-accept. */}
                {!!rideDetail.scheduled_at &&
                  ["scheduled", "pending", "offered", "assigned"].includes(
                    rideDetail.status,
                  ) && (
                  <div>
                    <label className="db-modal-label">{t("booking.scheduleFor")}</label>
                    <input
                      className="db-modal-input"
                      type="datetime-local"
                      value={editScheduled}
                      onChange={(e) => setEditScheduled(e.target.value)}
                    />
                  </div>
                )}
                {editError && (
                  <div
                    style={{
                      fontSize: 12,
                      color: "var(--c-red)",
                      background: "var(--c-surface-alt)",
                      borderRadius: 8,
                      padding: "8px 12px",
                      border: "1px solid var(--c-border)",
                    }}
                  >
                    {editError}
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, marginTop: 4 }}>
                  <button
                    className="db-modal-cancel-btn"
                    type="button"
                    onClick={() => {
                      setEditingRide(false);
                      setEditError(null);
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    className="db-modal-submit-btn"
                    type="button"
                    disabled={editSaving}
                    onClick={() => saveRideEdits(rideDetail.id)}
                  >
                    {editSaving ? t("common.saving") : t("discounts.saveChanges")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {rideDetail.service_type === "delivery" && (
                  <DeliveryDetails
                    key={rideDetail.id}
                    rideId={rideDetail.id}
                    delivery={rideDetail.delivery}
                    returnUnpaid={returnUnpaid(rideDetail)}
                    companyId={profile.company_id!}
                    dispatcherId={profile.id}
                    onOpenRide={openRideById}
                  />
                )}
                {(
                  [
                    [
                      t("rideDetail.passenger"),
                      (rideDetail as any).passenger?.name ?? t("common.unknown"),
                    ],
                    [t("rideDetail.phone"), (rideDetail as any).passenger?.phone ?? "—"],
                    [
                      t("rideDetail.driver"),
                      rideDetail.driver_id
                        ? `${(rideDetail as any).driver?.profile?.name ?? t("rideDetail.driver")}${
                            rideDetail.status === "scheduled" &&
                            !(rideDetail as any).confirmed_by_driver
                              ? ` ${t("rideDetail.pendingConfirmation")}`
                              : ""
                          }`
                        : t("rideDetail.unassigned"),
                    ],
                    [t("rideDetail.pickup"), rideDetail.pickup_address],
                    [t("rideDetail.dropoff"), rideDetail.dropoff_address],
                    // Read from the SNAPSHOT, never by joining vehicle_classes
                    // live. Classes can be freely renamed and deleted, and a
                    // live join would retroactively rewrite what this ride was
                    // booked as — the same reason completed_at and
                    // platform_fee_percent_at_completion are frozen. It also
                    // gives those columns a reader, without which they are
                    // write-only bookkeeping.
                    ...(rideDetail.vehicle_class_name_at_booking
                      ? ([[
                          t("rideDetail.vehicleClass"),
                          rideDetail.vehicle_class_surcharge_at_booking
                            ? `${rideDetail.vehicle_class_name_at_booking} · +${rideDetail.vehicle_class_surcharge_at_booking}%`
                            : rideDetail.vehicle_class_name_at_booking,
                        ]] as [string, string][])
                      : []),
                    ...(rideDetail.requires_wheelchair
                      ? ([[
                          t("rideDetail.accessibility"),
                          t("rideDetail.wheelchairRequired"),
                        ]] as [string, string][])
                      : []),
                    [
                      t("rideDetail.fareEstimate"),
                      rideDetail.fare_estimate
                        ? `${currencySymbol()}${rideDetail.fare_estimate.toFixed(2)}`
                        : "—",
                    ],
                    [
                      t("rideDetail.fareFinal"),
                      rideDetail.fare_final
                        ? `${currencySymbol()}${rideDetail.fare_final.toFixed(2)}`
                        : "—",
                    ],
                    // The booking fee and what the passenger pays (fare + fee;
                    // cash rounded up, the round-up being part of the fee).
                    ...(Number(rideDetail.booking_fee ?? 0) > 0
                      ? ((): [string, string][] => {
                          const fee = Number(rideDetail.booking_fee);
                          const fare = Number(rideDetail.fare_final ?? rideDetail.fare_estimate ?? 0);
                          const pays = rideDetail.status === "completed" || rideDetail.payment_method !== "cash"
                            ? fare + fee
                            : Math.ceil(fare + fee);
                          // A delivery's booking fee carries Vellon's courier fee and,
                          // when sent Priority, the Priority fee (slice 10a): shown
                          // pre-tax so the company sees they aren't its money.
                          const vellonFlat = Number(rideDetail.vellon_ride_fee ?? 0);
                          const priorityFee = Number(rideDetail.priority_fee ?? 0);
                          const vellonRow: [string, string][] =
                            rideDetail.service_type === "delivery" && !rideDetail.booking_fee_waived && vellonFlat > 0
                              ? [[
                                  t("rideDetail.vellonFees"),
                                  priorityFee > 0
                                    ? t("rideDetail.vellonFeesPriority", {
                                        courier: (vellonFlat - priorityFee).toFixed(2),
                                        priority: priorityFee.toFixed(2),
                                      })
                                    : t("rideDetail.vellonFeesCourier", { courier: vellonFlat.toFixed(2) }),
                                ]]
                              : [];
                          return [
                            [t("booking.bookingFee"), `${currencySymbol()}${fee.toFixed(2)}`],
                            ...vellonRow,
                            [t("rideDetail.passengerPays"), `${currencySymbol()}${pays.toFixed(2)}`],
                          ];
                        })()
                      : []),
                    ...(rideDetail.fare_custom
                      ? ([[
                          t("rideDetail.customPrice"),
                          t("rideDetail.customPriceValue", {
                            usual: rideDetail.fare_usual != null ? Number(rideDetail.fare_usual).toFixed(2) : "—",
                            reason: rideDetail.fare_custom_reason ?? "",
                          }),
                        ]] as [string, string][])
                      : []),
                    [
                      t("rideDetail.payment"),
                      payMethodText(rideDetail),
                    ],
                    ...(paidByCard(rideDetail) && settlementRouteOf(rideDetail)
                      ? ([
                          [
                            t("rideDetail.vellonFee"),
                            settlementFigures(rideDetail).vellonFee != null
                              ? `${currencySymbol()}${settlementFigures(rideDetail).vellonFee!.toFixed(2)}${
                                  settlementFigures(rideDetail).feeReturned
                                    ? ` (${t("rideDetail.vellonFeeReturned")})`
                                    : rideDetail.platform_fee_percent_at_completion != null
                                      ? ` (${rideDetail.platform_fee_percent_at_completion}%)`
                                      : ""
                                }`
                              : "—",
                          ],
                          ...(settlementFigures(rideDetail).feeTax > 0
                            ? ([
                                [
                                  t("rideDetail.vellonFeeTax"),
                                  `${currencySymbol()}${settlementFigures(rideDetail).feeTax.toFixed(2)}`,
                                ],
                              ] as [string, string][])
                            : []),
                          [
                            t("rideDetail.cardFee"),
                            settlementFigures(rideDetail).cardFee != null
                              ? `${currencySymbol()}${settlementFigures(rideDetail).cardFee!.toFixed(2)}`
                              : t("rideDetail.pending"),
                          ],
                          ...(settlementFigures(rideDetail, ridePayback).payback > 0
                            ? ([
                                [
                                  t("rideDetail.payback"),
                                  `${currencySymbol()}${settlementFigures(rideDetail, ridePayback).payback.toFixed(2)}`,
                                ],
                              ] as [string, string][])
                            : []),
                          [
                            t("rideDetail.netSettled"),
                            settlementFigures(rideDetail, ridePayback).net != null
                              ? `${currencySymbol()}${settlementFigures(rideDetail, ridePayback).net!.toFixed(2)}`
                              : "—",
                          ],
                          [settlementLabel, settlementRouteLabel(settlementRouteOf(rideDetail))],
                          ...(rideDetail.refunded_amount_cents &&
                          rideDetail.refunded_amount_cents > 0
                            ? ([
                                [
                                  t("rideDetail.refundedToPassenger"),
                                  `${currencySymbol()}${(rideDetail.refunded_amount_cents / 100).toFixed(2)}` +
                                    (rideDetail.refund_reason
                                      ? ` (${refundReasonLabel(rideDetail.refund_reason)})`
                                      : ""),
                                ],
                                ...(rideDetail.transfer_reversed_cents &&
                                rideDetail.transfer_reversed_cents > 0
                                  ? ([
                                      [
                                        t("rideDetail.clawedBack"),
                                        `${currencySymbol()}${(rideDetail.transfer_reversed_cents / 100).toFixed(2)}`,
                                      ],
                                    ] as [string, string][])
                                  : []),
                              ] as [string, string][])
                            : []),
                        ] as [string, string][])
                      : []),
                    // The car that actually did the ride, frozen at assignment
                    // (20260775). Read off the ride, NOT the driver's current
                    // car_number — a car number is a reassignable slot, so
                    // resolving it live would answer a dispute about last March
                    // with whoever holds Car 7 today.
                    ...((rideDetail as any).car_number_at_assignment
                      ? ([[
                          t("rideDetail.car"),
                          t("rideDetail.carNumber", { n: (rideDetail as any).car_number_at_assignment }),
                        ]] as [string, string][])
                      : []),
                    [
                      t("rideDetail.scheduled"),
                      rideDetail.scheduled_at
                        ? fmtDateTime(rideDetail.scheduled_at)
                        : t("rideDetail.immediate"),
                    ],
                    ...(rideDetail.status === "cancelled" && rideDetail.cancelled_reason
                      ? ([[
                          t("rideDetail.cancelledReason"),
                          cancelReasonLabel(rideDetail.cancelled_reason),
                        ]] as [string, string][])
                      : []),
                    // Slice 8a: what the cancellation / no-show cost the
                    // customer, split as it was charged. The company keeps
                    // its part; Vellon's flat fee comes off as usual.
                    ...(rideDetail.status === "cancelled" && rideDetail.cancellation_fee_at
                      ? ([
                          [
                            t("rideDetail.cancellationFee"),
                            t("rideDetail.cancellationFeeValue", {
                              total: `${currencySymbol()}${(Number(rideDetail.cancellation_fee ?? 0) + Number(rideDetail.cancellation_vellon_fee ?? 0)).toFixed(2)}`,
                              company: `${currencySymbol()}${Number(rideDetail.cancellation_fee ?? 0).toFixed(2)}`,
                              vellon: `${currencySymbol()}${Number(rideDetail.cancellation_vellon_fee ?? 0).toFixed(2)}`,
                            }),
                          ],
                        ] as [string, string][])
                      : []),
                    ...((): [string, string][] => {
                      const waited = noShowEvidence(
                        rideDetail.arrived_at,
                        rideDetail.no_show_at,
                      );
                      return waited ? [[t("rideDetail.driverWaited"), waited]] : [];
                    })(),
                    ...(rideDetail.declined_by && rideDetail.declined_by.length > 0
                      ? ([[
                          t("rideDetail.declinedBy"),
                          [...new Set(rideDetail.declined_by)]
                            .map((id) => drivers.find((d) => d.id === id)?.profile?.name ?? t("rideDetail.unknownDriver"))
                            .join(", "),
                        ]] as [string, string][])
                      : []),
                  ] as [string, string][]
                ).map(([label, value]) => {
                  // Compared against `settlementLabel`, the SAME t() call used
                  // to build the row — not a literal. This used to read
                  // `label === "Settlement"`, which a translation silently
                  // turns into never-true: the warning styling would vanish in
                  // French with nothing failing.
                  const isSettlementWarning =
                    label === settlementLabel && settlementRouteIsWarning;
                  return (
                    <div
                      key={label}
                      className={`db-detail-row${isSettlementWarning ? " db-detail-row-warning" : ""}`}
                    >
                      <span className="db-detail-label">{label}</span>
                      <span
                        className={`db-detail-value${isSettlementWarning ? " db-detail-value-warning" : ""}`}
                      >
                        {value}
                      </span>
                    </div>
                  );
                })}
                {/* A scheduled ride's Assign and Cancel, moved here off its
                    card. The picker opens in place, above the buttons. */}
                {rideDetail.status === "scheduled" && (
                  assigningRide === rideDetail.id ? (
                    <div style={{ marginTop: 16 }}>{renderPicker(rideDetail)}</div>
                  ) : (
                    <div className="db-float-actions" style={{ marginTop: 16 }}>
                      <button
                        className="db-float-primary"
                        onClick={() => setAssigningRide(rideDetail.id)}
                      >
                        {rideDetail.driver_id ? t("dispatch.reassignDriver") : t("dispatch.assignDriver")}
                      </button>
                      <button
                        className="db-cancel-ride-btn"
                        onClick={() => setCancelPendingId(rideDetail.id)}
                      >
                        {t("dispatch.cancelRide")}
                      </button>
                    </div>
                  )
                )}
                <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
                  <button
                    className="db-modal-cancel-btn"
                    style={{ flex: 1 }}
                    onClick={() => setRideDetail(null)}
                  >
                    {t("common.close")}
                  </button>
                  {/* Admins only, and only a fare charged on the company's own
                      Stripe account. The server checks all of it again. */}
                  {isAdmin && canOfferRefund(rideDetail) && (
                    <button
                      className="db-modal-cancel-btn"
                      style={{ flex: 1, color: "var(--c-red)" }}
                      onClick={() => setRefundTarget(rideDetail)}
                    >
                      {t("refund.button")}
                    </button>
                  )}
                  {!NON_EDITABLE_STATUSES.has(rideDetail.status) && (
                    <button
                      className="db-modal-submit-btn"
                      style={{ flex: 1 }}
                      onClick={() => startEditRide(rideDetail)}
                    >
                      {t("common.edit")}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {coverageToast && (
        <div className="db-cov-toast">
          <span className="db-cov-toast-icon"><Icon name="alert" size={15} /></span>
          <span>{coverageToast}</span>
          <button className="db-cov-toast-close" onClick={() => setCoverageToast(null)}>✕</button>
        </div>
      )}
    </>
  );
}

// The Maps script URL lives in src/lib/googleMaps.ts (map styles: src/theme/tokens.ts), shared
// with the service-area editor. See that file for why the URL must be shared.
