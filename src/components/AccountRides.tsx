import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "../lib/supabase";
import { fmtDate, fmtDateTime } from "../i18n/format";
import { dayStart, zonedDayISO } from "../lib/companyZone";
import { rideStatusLabel } from "../lib/labels";
import { formatRideRef } from "../lib/numbering";
import { downloadCSV, esc, printReport } from "../lib/exports";
import { companyCurrency } from "../lib/companyMoney";

// A business account's rides, as the taxi company's staff see them (Victor,
// 2026-12-05): Upcoming (anything not finished) or Past over a date range on
// the company's clock, search and team, and a PDF or CSV of exactly what is
// shown. Unlike the business's portal (ba_account_rides) it names the driver:
// staff read rides directly (their company's rows, under RLS).

type View = "upcoming" | "past";
type Preset = "this_month" | "last_month" | "last_3" | "this_year" | "last_year" | "custom";

interface RideRow {
  id: string;
  ride_ref: string | null;
  status: string;
  scheduled_at: string | null;
  created_at: string;
  passenger_id: string | null;
  guest_name: string | null;
  driver_id: string | null;
  account_team_name: string | null;
  pickup_address: string | null;
  dropoff_address: string | null;
  fare_final: number | string | null;
  fare_estimate: number | string | null;
  booking_fee: number | string | null;
}

interface Shown extends RideRow {
  pickup_at: string;
  rider: string;
  driver: string;
  total_cents: number | null;
}

const PAST_CAP = 2000;
const SELECT =
  "id, ride_ref, status, scheduled_at, created_at, passenger_id, guest_name, driver_id, account_team_name, pickup_address, dropoff_address, fare_final, fare_estimate, booking_fee";

// Calendar maths on company-local YYYY-MM-DD strings (a UTC Date as carrier).
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const asDay = (s: string) => new Date(`${s}T00:00:00Z`);
const firstOfMonth = (s: string, back = 0) => {
  const d = asDay(s);
  return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)));
};
const lastOfMonth = (s: string, back = 0) => {
  const d = asDay(s);
  return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back + 1, 0)));
};
function presetRange(p: Exclude<Preset, "custom">, today: string): { from: string; to: string } {
  const y = Number(today.slice(0, 4));
  switch (p) {
    case "this_month": return { from: firstOfMonth(today), to: today };
    case "last_month": return { from: firstOfMonth(today, 1), to: lastOfMonth(today, 1) };
    case "last_3": return { from: firstOfMonth(today, 2), to: today };
    case "this_year": return { from: `${y}-01-01`, to: today };
    case "last_year": return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
  }
}

export default function AccountRides({
  accountId,
  accountName,
  companyName,
}: {
  accountId: string;
  accountName: string;
  companyName: string;
}) {
  const { t, i18n } = useTranslation();
  const money = (cents: number) =>
    new Intl.NumberFormat(i18n.language, { style: "currency", currency: companyCurrency(), currencyDisplay: "narrowSymbol" }).format(cents / 100);
  const fromId = useId();
  const toId = useId();
  const today = zonedDayISO();
  const [view, setView] = useState<View>("upcoming");
  const [preset, setPreset] = useState<Preset>("this_month");
  const [custom, setCustom] = useState(() => presetRange("this_month", today));
  const [search, setSearch] = useState("");
  const [team, setTeam] = useState("");
  const [rows, setRows] = useState<{ key: string; list: Shown[]; capped: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const range = preset === "custom" ? custom : presetRange(preset, today);
  const key = view === "upcoming" ? `${accountId}|up` : `${accountId}|${range.from}|${range.to}`;
  const badRange = view === "past" && range.from > range.to;

  useEffect(() => {
    if (badRange) return;
    let alive = true;
    let q = supabase.from("rides").select(SELECT).eq("business_account_id", accountId).eq("payment_method", "account");
    if (view === "upcoming") {
      q = q.not("status", "in", "(completed,cancelled)").limit(1000);
    } else {
      // Pickup time on the company's clock: scheduled_at, else created_at.
      const f = dayStart(range.from).toISOString();
      const tt = dayStart(range.to, 1).toISOString();
      q = q
        .in("status", ["completed", "cancelled"])
        .or(`and(scheduled_at.gte.${f},scheduled_at.lt.${tt}),and(scheduled_at.is.null,created_at.gte.${f},created_at.lt.${tt})`)
        .order("created_at", { ascending: false })
        .limit(PAST_CAP + 1);
    }
    q.then(async ({ data, error: e }) => {
      if (!alive) return;
      if (e) {
        setError(t("accounts.errLoad"));
        return;
      }
      setError(null);
      const list = (data ?? []) as RideRow[];
      const ids = [...new Set(list.flatMap((r) => [r.passenger_id, r.driver_id]).filter((x): x is string => !!x))];
      const names = new Map<string, string>();
      if (ids.length) {
        const { data: ps } = await supabase.from("profiles").select("id, name").in("id", ids);
        for (const p of (ps ?? []) as { id: string; name: string | null }[]) if (p.name?.trim()) names.set(p.id, p.name.trim());
      }
      if (!alive) return;
      const num = (v: number | string | null) => (v == null ? 0 : Number(v));
      const shown: Shown[] = list.slice(0, PAST_CAP).map((r) => ({
        ...r,
        pickup_at: r.scheduled_at ?? r.created_at,
        rider: (r.passenger_id && names.get(r.passenger_id)) || r.guest_name?.trim() || "—",
        driver: (r.driver_id && names.get(r.driver_id)) || "—",
        total_cents: r.status === "cancelled" ? null : Math.round((num(r.fare_final ?? r.fare_estimate) + num(r.booking_fee)) * 100),
      }));
      shown.sort((a, b) => (view === "upcoming" ? a.pickup_at.localeCompare(b.pickup_at) : b.pickup_at.localeCompare(a.pickup_at)));
      setRows({ key, list: shown, capped: view === "past" && list.length > PAST_CAP });
    });
    return () => {
      alive = false;
    };
  }, [accountId, view, key, badRange, range.from, range.to, t]);

  const current = rows && rows.key === key ? rows : null;
  const teams = useMemo(
    () => [...new Set((current?.list ?? []).map((r) => r.account_team_name).filter((x): x is string => !!x))].sort(),
    [current],
  );
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    return (current?.list ?? []).filter((r) => {
      if (team === "—" ? r.account_team_name : team && r.account_team_name !== team) return false;
      if (!q) return true;
      const hay = [r.rider, r.driver, r.pickup_address, r.dropoff_address].join(" ").toLowerCase();
      return hay.includes(q) || (digits.length >= 3 && (r.ride_ref ?? "").includes(digits));
    });
  }, [current, search, team]);
  const total = filtered.reduce((a, r) => a + (r.total_cents ?? 0), 0);

  const when = (iso: string) => fmtDateTime(iso, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const period =
    view === "upcoming"
      ? t("accounts.rides.upcoming")
      : `${fmtDate(`${range.from}T12:00:00Z`, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })} – ${fmtDate(`${range.to}T12:00:00Z`, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}`;
  const fileBase = `${accountName.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "")}-${view === "upcoming" ? "upcoming" : `${range.from}-to-${range.to}`}`;
  const headers = [
    t("accounts.rides.colRide"), t("accounts.colPickup"), t("accounts.colRider"), t("accounts.colTeam"),
    t("accounts.rides.colFrom"), t("accounts.rides.colTo"), t("accounts.rides.colDriver"), t("common.status"), t("accounts.colTotal"),
  ];

  function csv() {
    downloadCSV(
      `${fileBase}.csv`,
      headers,
      filtered.map((r) => [
        formatRideRef(r.ride_ref), when(r.pickup_at), r.rider, r.account_team_name ?? "",
        r.pickup_address ?? "", r.dropoff_address ?? "", r.driver, rideStatusLabel(r.status),
        r.total_cents == null ? "" : (r.total_cents / 100).toFixed(2),
      ]),
    );
  }

  function pdf() {
    const body = filtered
      .map(
        (r) => `<tr>
          <td style="font-family:monospace;font-size:11px">${esc(formatRideRef(r.ride_ref))}</td>
          <td style="white-space:nowrap">${esc(when(r.pickup_at))}</td>
          <td>${esc(r.rider)}</td><td>${esc(r.account_team_name ?? "")}</td>
          <td style="font-size:11px">${esc(r.pickup_address)}</td><td style="font-size:11px">${esc(r.dropoff_address)}</td>
          <td>${esc(r.driver)}</td><td>${esc(rideStatusLabel(r.status))}</td>
          <td style="text-align:right;white-space:nowrap">${r.total_cents == null ? "—" : esc(money(r.total_cents))}</td>
        </tr>`,
      )
      .join("");
    printReport(
      t("accounts.rides.reportTitle", { account: accountName, period }),
      `<h1>${esc(accountName)}</h1>
       <div class="sub">${esc(t("accounts.rides.reportSub", { company: companyName, period, count: filtered.length, total: money(total) }))}</div>
       <table><thead><tr>${headers.map((h, i) => `<th${i === headers.length - 1 ? ' style="text-align:right"' : ""}>${esc(h)}</th>`).join("")}</tr></thead>
       <tbody>${body}</tbody></table>`,
      companyName,
    );
  }

  return (
    <div className="ac-card">
      <style>{`
        .ar-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
        .ar-sel { padding: 7px 10px; border-radius: 8px; border: 1px solid var(--c-border); background: var(--c-input); color: var(--c-text); font-size: 13px; font-family: system-ui, sans-serif; }
        .ar-date { width: auto; }
        .ar-num { text-align: right; white-space: nowrap; }
        .ar-ref { font-family: ui-monospace, monospace; font-size: 12px; color: var(--c-text-2); white-space: nowrap; }
        .ar-wrap { overflow-x: auto; }
      `}</style>
      <div className="ar-bar">
        <div className="ac-seg" role="group" aria-label={t("accounts.tab.rides")}>
          <button className={view === "upcoming" ? "on" : ""} style={{ padding: "7px 12px" }} onClick={() => setView("upcoming")}>
            {t("accounts.rides.upcoming")}
          </button>
          <button className={view === "past" ? "on" : ""} style={{ padding: "7px 12px" }} onClick={() => setView("past")}>
            {t("accounts.rides.past")}
          </button>
        </div>
        {view === "past" && (
          <select className="ar-sel" aria-label={t("accounts.rides.period")} value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
            {(["this_month", "last_month", "last_3", "this_year", "last_year", "custom"] as const).map((p) => (
              <option key={p} value={p}>{t(`accounts.rides.preset.${p}`)}</option>
            ))}
          </select>
        )}
        {view === "past" && preset === "custom" && (
          <>
            <label className="ac-small" htmlFor={fromId}>{t("accounts.rides.from")}</label>
            <input id={fromId} type="date" className="ac-input ar-date" value={custom.from} max={today} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, from: e.target.value }))} />
            <label className="ac-small" htmlFor={toId}>{t("accounts.rides.to")}</label>
            <input id={toId} type="date" className="ac-input ar-date" value={custom.to} max={today} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, to: e.target.value }))} />
          </>
        )}
        <input
          className="ac-input"
          style={{ flex: "1 1 200px", width: "auto" }}
          placeholder={t("accounts.rides.searchPlaceholder")}
          aria-label={t("accounts.rides.searchPlaceholder")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {teams.length > 0 && (
          <select className="ar-sel" aria-label={t("accounts.colTeam")} value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">{t("accounts.rides.allTeams")}</option>
            {teams.map((n) => <option key={n} value={n}>{n}</option>)}
            <option value="—">{t("accounts.rides.noTeam")}</option>
          </select>
        )}
        <button className="ac-btn" disabled={!filtered.length} onClick={csv}>{t("accounts.rides.csv")}</button>
        <button className="ac-btn" disabled={!filtered.length} onClick={pdf}>{t("accounts.rides.pdf")}</button>
      </div>

      {error && <div className="ac-small" style={{ color: "var(--c-red)", marginBottom: 8 }}>{error}</div>}
      {badRange ? (
        <div className="ac-small">{t("accounts.rides.badRange")}</div>
      ) : !current ? (
        <div className="ac-small">{t("common.loading")}</div>
      ) : filtered.length === 0 ? (
        <div className="ac-small" style={{ padding: "16px 0" }}>
          {current.list.length === 0
            ? view === "upcoming" ? t("accounts.rides.noneUpcoming") : t("accounts.rides.nonePast")
            : t("accounts.noMatch")}
        </div>
      ) : (
        <>
          <div className="ac-small" style={{ marginBottom: 6 }}>
            {t("accounts.rides.summary", { count: filtered.length, total: money(total) })}
          </div>
          <div className="ar-wrap">
            <table className="ac-table">
              <thead>
                <tr>
                  {headers.map((h, i) => <th key={h} className={i === headers.length - 1 ? "ar-num" : undefined}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.id}>
                    <td className="ar-ref">{formatRideRef(r.ride_ref)}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{when(r.pickup_at)}</td>
                    <td>{r.rider}</td>
                    <td className="ac-muted">{r.account_team_name ?? "—"}</td>
                    <td className="ac-muted">{r.pickup_address}</td>
                    <td className="ac-muted">{r.dropoff_address}</td>
                    <td>{r.driver}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{rideStatusLabel(r.status)}</td>
                    <td className="ar-num">{r.total_cents == null ? "—" : money(r.total_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {current.capped && <div className="ac-small" style={{ marginTop: 8 }}>{t("accounts.rides.capped", { count: PAST_CAP })}</div>}
        </>
      )}
    </div>
  );
}
