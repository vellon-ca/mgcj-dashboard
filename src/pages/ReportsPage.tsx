import { useState, useEffect, useRef } from "react";
import Icon from "../components/Icon";
import { useSubView } from "../lib/viewPath";
import { supabase } from "../lib/supabase";
import { logDispatchEvent } from "../lib/logDispatchEvent";
import { useTranslation } from "react-i18next";
import { fmtDate, fmtDateTime, fmtTime } from "../i18n/format";
import { ESC_REASON_KEYS, FLAG_REASON_ORDER, REPORT_REASON_KEYS } from "../lib/labels";
import { currencySymbol } from "../lib/companyMoney";

const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface ReportRow {
  id: string;
  // Human-readable reference (20260777), e.g. "DR-K7M4Q2". The prefix is part
  // of the stored value: three report tables share the generator, so without
  // it a support conversation about "DR-K7M4Q2" would have to search all three.
  report_ref: string;
  ride_id: string | null;
  passenger_id: string;
  driver_id: string;
  reason: string;
  comment: string | null;
  status: "open" | "reviewed" | "dismissed";
  created_at: string;
  resolution_notes: string | null;
  passenger_name: string | null;
  driver_name: string | null;
  ride_pickup: string | null;
  ride_dropoff: string | null;
  ride_fare: number | null;
  ride_date: string | null;
}

// REASON_LABELS, STATUS_LABELS and ESC_REASON_LABELS moved to src/lib/labels.ts
// when they became translation keys — they were copy-pasted into three pages,
// and three parallel key sets for one list is how a translation drifts in a
// language the editor cannot read. The COLOR maps stay here: they are styling,
// and each page scopes its own CSS.

const HIGH_SEVERITY = new Set(["unsafe_driving", "harassment"]);

const STATUS_COLORS: Record<string, string> = {
  // Theme variables for the status dot (src/theme/tokens.ts). Never append an
  // alpha to these: they are var() references, and washes are gone.
  open: "var(--c-amber)",
  reviewed: "var(--c-green)",
  dismissed: "var(--c-text-3)",
};

interface Props {
  onBadgeChange: (count: number) => void;
  /**
   * The page lives in an always-mounted overlay toggled with display, so a
   * fetch-on-mount runs once per session. Escalations arrive continuously, so
   * dispatch could flag a ride, open this page, and not see it.
   */
  isActive: boolean;
  companyId: string;
  adminId: string;
  companyName: string | null;
}


const REPORT_SOURCES = ["drivers", "escalations"] as const;

export default function ReportsPage({ onBadgeChange, isActive, companyId, adminId, companyName }: Props) {
  const { t } = useTranslation();
  // Both fall back to the raw column value, as the old maps did: an unknown
  // code means a schema change this build predates, and showing `foo` is more
  // use to whoever reports it than showing nothing.
  const reasonLabel = (reason: string) =>
    REPORT_REASON_KEYS[reason] ? t(REPORT_REASON_KEYS[reason]) : reason;
  // This title-cases an identifier into an i18n KEY, which is the fix for the
  // derived-label hazard rather than an instance of it. i18n-ok
  const statusLabel = (status: string) => t(`reports.status${status[0].toUpperCase()}${status.slice(1)}`);
  // Source-level split, NOT a merged list. Everything on this page is
  // driver-centric — driverFilter, per-driver counts, a PDF titled "Driver
  // Report", HIGH_SEVERITY keyed to driver reason codes — and none of it
  // transfers to a ride escalation. They share the shell, nothing else.
  // Bound to /reports/<source>: the two lists share only the shell, so which one
  // you're looking at is a place, not a filter.
  const [source, setSource] = useSubView<"drivers" | "escalations">(
    "reports",
    REPORT_SOURCES,
    "drivers",
  );
  const [escalations, setEscalations] = useState<any[]>([]);
  const [escLoading, setEscLoading] = useState(true);
  const [reports, setReports] = useState<ReportRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string>("open");
  const [driverFilter, setDriverFilter] = useState<string>("all");
  const [selected, setSelected] = useState<ReportRow | null>(null);
  const [updating, setUpdating] = useState(false);
  const [notes, setNotes] = useState("");
  const notesRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { fetchReports(); }, []);
  useEffect(() => { if (isActive) fetchEscalations(); }, [isActive]);

  // A flag on a finished ride cannot be resolved from the dashboard card — that
  // badge lives on the active-rides list — so without this it would sit
  // unresolved forever. Stamps rather than clears, same as the card action.
  async function resolveEscalation(rideId: string) {
    const { error } = await supabase
      .from("rides")
      .update({ passenger_flag_resolved_at: new Date().toISOString() })
      .eq("id", rideId);
    if (error) { alert(error.message); return; }
    setEscalations((prev) =>
      prev.map((e) =>
        e.id === rideId
          ? { ...e, passenger_flag_resolved_at: new Date().toISOString() }
          : e,
      ),
    );
    logDispatchEvent({
      companyId,
      dispatcherId: adminId,
      eventType: "ride.flag_resolved",
      rideId,
    });
  }

  // Flags only. Assignment holds and the rest of the attention panel are
  // DERIVED from live state — the condition simply ends, so there is no history
  // to archive. Don't add them here expecting rows.
  async function fetchEscalations() {
    setEscLoading(true);
    try {
      const { data: rows } = await supabase
        .from("rides")
        // ONE literal, deliberately not three concatenated: supabase-js infers
        // the row type from the LITERAL type of this string, and any `+` widens
        // it to `string`, which degrades every field read off the result to
        // `GenericStringError`. Three such queries accounted for 181 of the 189
        // errors mgcj-app's deno gate found on its first run.
        .select("id, passenger_id, pickup_address, dropoff_address, status, created_at, passenger_flagged_at, passenger_flag_updated_at, passenger_flag_reasons, passenger_flag_note, passenger_flag_resolved_at")
        .eq("company_id", companyId)
        .not("passenger_flagged_at", "is", null)
        .order("passenger_flagged_at", { ascending: false })
        .limit(200);
      if (!rows) return;

      const ids = [...new Set(rows.map((r: any) => r.passenger_id).filter(Boolean))];
      const nameMap = new Map<string, string>();
      if (ids.length) {
        const { data: profs } = await supabase
          .from("profiles").select("id, name").in("id", ids);
        (profs ?? []).forEach((p: any) => nameMap.set(p.id, p.name));
      }
      setEscalations(
        // No snapshot fallback here: this reads `rides`, which carries no
        // name snapshot, so a deleted passenger's escalation shows "—". See
        // the driver_reports path below for the shape that does have one.
        rows.map((r: any) => ({ ...r, passenger_name: nameMap.get(r.passenger_id) ?? null })),
      );
    } catch (e) {
      console.error(e);
    } finally {
      setEscLoading(false);
    }
  }

  useEffect(() => {
    if (selected) setNotes(selected.resolution_notes ?? "");
  }, [selected?.id]);

  async function fetchReports() {
    setLoading(true);
    try {
      const { data: rows } = await supabase
        .from("driver_reports")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(300);

      if (!rows) return;

      const enriched: ReportRow[] = await Promise.all(
        rows.map(async (r: any) => {
          const [{ data: passenger }, { data: driver }, { data: ride }] = await Promise.all([
            supabase.from("profiles").select("name").eq("id", r.passenger_id).maybeSingle(),
            supabase.from("profiles").select("name").eq("id", r.driver_id).maybeSingle(),
            r.ride_id
              ? supabase
                  .from("rides")
                  .select("pickup_address, dropoff_address, fare_final, fare_estimate, created_at")
                  .eq("id", r.ride_id)
                  .maybeSingle()
              : Promise.resolve({ data: null }),
          ]);
          return {
            ...r,
            resolution_notes: r.resolution_notes ?? null,
            // Fall back to the identity snapshotted when the report was filed.
            // Either party can now vanish from `profiles`: a passenger who
            // deletes their account SET NULLs passenger_id, and a deleted
            // driver's profile survives with `name` nulled out. Joining live
            // rows alone renders a blank reporter on exactly the reports that
            // most need reading -- and reads empty rather than failing, so
            // nothing would have flagged it. See mgcj-app 20260929060000.
            passenger_name: passenger?.name ?? r.reporter_name_at_report ?? null,
            driver_name: driver?.name ?? r.driver_name_at_report ?? null,
            ride_pickup: ride?.pickup_address ?? null,
            ride_dropoff: ride?.dropoff_address ?? null,
            ride_fare: ride?.fare_final ?? ride?.fare_estimate ?? null,
            ride_date: ride?.created_at ?? null,
          };
        }),
      );

      setReports(enriched);
      onBadgeChange(enriched.filter((r) => r.status === "open").length);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  async function updateStatus(id: string, status: "reviewed" | "dismissed") {
    setUpdating(true);
    const { error } = await supabase
      .from("driver_reports")
      .update({ status, resolution_notes: notes.trim() || null })
      .eq("id", id);
    if (!error) {
      const updated = reports.map((r) =>
        r.id === id ? { ...r, status, resolution_notes: notes.trim() || null } : r,
      );
      setReports(updated);
      onBadgeChange(updated.filter((r) => r.status === "open").length);
      setSelected((prev) => prev ? { ...prev, status, resolution_notes: notes.trim() || null } : null);
      logDispatchEvent({
        companyId,
        dispatcherId: adminId,
        eventType: status === "reviewed" ? "report.reviewed" : "report.dismissed",
        details: {
          driver_id: selected?.driver_id,
          driver_name: selected?.driver_name,
          reason: selected?.reason,
          resolution_notes: notes.trim() || null,
        },
      });
    }
    setUpdating(false);
  }

  function printReport(r: ReportRow) {
    const isHigh = HIGH_SEVERITY.has(r.reason);
    const date = fmtDate(r.created_at, {
      weekday: "long", year: "numeric", month: "long", day: "numeric",
    });
    const time = fmtTime(r.created_at, { hour: "numeric", minute: "2-digit" });
    const rideDate = r.ride_date
      ? fmtDate(r.ride_date, { year: "numeric", month: "long", day: "numeric" })
      : null;
    const driverCount = reports.filter((x) => x.driver_id === r.driver_id).length;

    logDispatchEvent({
      companyId,
      dispatcherId: adminId,
      eventType: "report.printed",
      details: {
        driver_id: r.driver_id,
        driver_name: r.driver_name,
        reason: r.reason,
        report_status: r.status,
      },
    });

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${esc(t("reports.printTitle", { name: r.driver_name || t("common.unknown") }))}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, Helvetica, Arial, sans-serif; color: #1a1a1a; padding: 48px; font-size: 13px; line-height: 1.5; max-width: 720px; margin: 0 auto; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; padding-bottom: 20px; border-bottom: 2px solid #1a1a1a; margin-bottom: 24px; }
  .header-left h1 { font-size: 20px; font-weight: 700; }
  .header-left p { color: #6b7280; font-size: 12px; margin-top: 4px; }
  .header-right { text-align: right; font-size: 12px; color: #6b7280; }
  .severity-badge { display: inline-block; background: #fef2f2; color: #dc2626; border: 1px solid #fecaca; border-radius: 6px; padding: 4px 10px; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; margin-bottom: 20px; }
  .section-title { font-size: 10px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 10px; padding-bottom: 6px; border-bottom: 1px solid #e5e7eb; }
  .section { margin-bottom: 24px; }
  .row { display: flex; padding: 7px 0; border-bottom: 1px solid #f3f4f6; }
  .row:last-child { border-bottom: none; }
  .row-label { width: 140px; flex-shrink: 0; color: #6b7280; font-size: 12px; }
  .row-value { flex: 1; font-size: 12px; color: #111; }
  .row-value.bold { font-weight: 600; }
  .row-value.reason { font-weight: 700; font-size: 14px; color: #111; }
  .comment-box { background: #f9fafb; border-left: 3px solid #d1d5db; border-radius: 0 6px 6px 0; padding: 10px 14px; font-style: italic; font-size: 13px; color: #374151; margin-top: 12px; }
  .resolution-box { background: #f0fdf4; border-left: 3px solid #86efac; border-radius: 0 6px 6px 0; padding: 10px 14px; font-size: 13px; color: #166534; margin-top: 4px; }
  .status-chip { display: inline-block; padding: 2px 10px; border-radius: 20px; font-size: 11px; font-weight: 700; }
  .status-open { background: #fef3c7; color: #92400e; }
  .status-reviewed { background: #d1fae5; color: #065f46; }
  .status-dismissed { background: #f3f4f6; color: #374151; }
  .driver-count-note { font-size: 11px; color: #6b7280; margin-top: 3px; }
  .sig-section { margin-top: 36px; padding-top: 20px; border-top: 1px solid #e5e7eb; }
  .sig-title { font-size: 10px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 20px; }
  .sig-row { display: flex; gap: 40px; }
  .sig-field { flex: 1; }
  .sig-line { border-bottom: 1px solid #374151; height: 32px; margin-bottom: 5px; }
  .sig-line-label { font-size: 10px; color: #9ca3af; }
  @page { margin: 0; }
  @media print {
    body { padding: 60px 56px; }
    .no-print { display: none; }
  }
</style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <h1>${esc(companyName)}</h1>
      <p>${esc(t("reports.printHeading"))}</p>
    </div>
    <div class="header-right">
      <div>${esc(date)}</div>
      <div>${esc(time)}</div>
      <div style="margin-top:6px;font-size:11px">${esc(t("reports.printReportId"))}: ${esc(r.report_ref)}</div>
    </div>
  </div>

  ${isHigh ? `<div class="severity-badge">⚠ ${esc(t("reports.highSeverity"))}</div>` : ""}

  <div class="section">
    <div class="section-title">${esc(t("reports.incident"))}</div>
    <div class="row">
      <div class="row-label">${esc(t("reports.reason"))}</div>
      <div class="row-value reason">${esc(reasonLabel(r.reason))}</div>
    </div>
    <div class="row">
      <div class="row-label">${esc(t("reports.reportedOn"))}</div>
      <div class="row-value">${esc(t("reports.dateAtTime", { date, time }))}</div>
    </div>
    <div class="row">
      <div class="row-label">${esc(t("common.status"))}</div>
      <div class="row-value">
        <span class="status-chip status-${r.status}">${esc(statusLabel(r.status))}</span>
      </div>
    </div>
    ${r.comment ? `<div class="comment-box">&ldquo;${esc(r.comment)}&rdquo;</div>` : ""}
  </div>

  <div class="section">
    <div class="section-title">${esc(t("reports.parties"))}</div>
    <div class="row">
      <div class="row-label">${esc(t("reports.driver"))}</div>
      <div class="row-value bold">
        ${esc(r.driver_name) || "—"}
        ${driverCount > 1 ? `<div class="driver-count-note">${esc(t("reports.totalOnFileForDriver", { count: driverCount }))}</div>` : ""}
      </div>
    </div>
    <div class="row">
      <div class="row-label">${esc(t("reports.reportedBy"))}</div>
      <div class="row-value">${esc(r.passenger_name) || "—"}</div>
    </div>
  </div>

  ${r.ride_id ? `
  <div class="section">
    <div class="section-title">${esc(t("reports.associatedRide"))}</div>
    ${rideDate ? `<div class="row"><div class="row-label">${esc(t("reports.rideDate"))}</div><div class="row-value">${esc(rideDate)}</div></div>` : ""}
    ${r.ride_pickup ? `<div class="row"><div class="row-label">${esc(t("reports.pickup"))}</div><div class="row-value">${esc(r.ride_pickup)}</div></div>` : ""}
    ${r.ride_dropoff ? `<div class="row"><div class="row-label">${esc(t("reports.dropoff"))}</div><div class="row-value">${esc(r.ride_dropoff)}</div></div>` : ""}
    ${r.ride_fare != null ? `<div class="row"><div class="row-label">${esc(t("reports.fare"))}</div><div class="row-value bold">${currencySymbol()}${Number(r.ride_fare).toFixed(2)}</div></div>` : ""}
  </div>` : ""}

  <div class="section">
    <div class="section-title">${esc(t("reports.resolution"))}</div>
    ${r.resolution_notes
      ? `<div class="resolution-box">${esc(r.resolution_notes)}</div>`
      : `<div class="row"><div class="row-label">${esc(t("reports.notes"))}</div><div class="row-value" style="color:#9ca3af">${esc(t("reports.noResolutionNotes"))}</div></div>`}
  </div>

  <div class="sig-section">
    <div class="sig-title">${esc(t("reports.authorization"))}</div>
    <div class="sig-row">
      <div class="sig-field">
        <div class="sig-line"></div>
        <div class="sig-line-label">${esc(t("reports.authorizedBy"))}</div>
      </div>
      <div class="sig-field">
        <div class="sig-line"></div>
        <div class="sig-line-label">${esc(t("reports.signature"))}</div>
      </div>
      <div class="sig-field" style="max-width:130px">
        <div class="sig-line"></div>
        <div class="sig-line-label">${esc(t("reports.date"))}</div>
      </div>
    </div>
  </div>
</body>
</html>`;

    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(html);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 400);
  }

  const driverOptions = Array.from(
    reports.reduce((map, r) => {
      if (!map.has(r.driver_id)) map.set(r.driver_id, r.driver_name ?? t("common.unknown"));
      return map;
    }, new Map<string, string>()).entries(),
  ).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));

  const filtered = reports.filter((r) => {
    if (statusFilter !== "all" && r.status !== statusFilter) return false;
    if (driverFilter !== "all" && r.driver_id !== driverFilter) return false;
    return true;
  });

  const openCount = reports.filter((r) => r.status === "open").length;
  // "Open" for an escalation means dispatch hasn't resolved it — the same
  // predicate the attention panel and the ride card use.
  const escOpenCount = escalations.filter(
    (e) => !e.passenger_flag_resolved_at,
  ).length;
  const highOpen = reports.filter((r) => r.status === "open" && HIGH_SEVERITY.has(r.reason)).length;
  const reviewedCount = reports.filter((r) => r.status === "reviewed").length;
  const dismissedCount = reports.filter((r) => r.status === "dismissed").length;

  return (
    <>
      <style>{`
        .rp-wrap { display: flex; height: 100%; overflow: hidden; font-family: system-ui, -apple-system, sans-serif; }

        /* LEFT PANEL */
        .rp-panel { width: 210px; background: var(--c-surface); border-right: 1px solid var(--c-border); display: flex; flex-direction: column; flex-shrink: 0; padding: 16px 0; overflow-y: auto; }
        .rp-panel-title { font-size: 10px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.09em; text-transform: uppercase; padding: 0 16px 10px; }
        .rp-filter-btn { display: flex; align-items: center; justify-content: space-between; width: 100%; height: 40px; padding: 0 16px; background: none; border: none; border-left: 2px solid transparent; font-size: 13px; font-weight: 500; color: var(--c-text-2); cursor: pointer; text-align: left; transition: background 0.12s, color 0.12s, border-color 0.12s; font-family: system-ui, sans-serif; gap: 6px; }
        .rp-filter-btn:hover { background: var(--c-hover); color: var(--c-text-2); }
        .rp-filter-btn.active { border-left-color: var(--c-brand); background: var(--c-surface-sel); color: var(--c-brand); }
        .rp-filter-count { font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 8px; background: var(--c-hover); color: var(--c-text-2); flex-shrink: 0; }
        .rp-filter-btn.active .rp-filter-count { background: var(--c-surface-sel); color: var(--c-brand); }
        .rp-filter-count.urgent { background: var(--c-surface-alt); color: var(--c-red); }

        .rp-panel-divider { height: 1px; background: var(--c-hover); margin: 10px 16px; }
        .rp-panel-subtitle { font-size: 10px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.07em; text-transform: uppercase; padding: 8px 16px 6px; }
        .rp-driver-btn { display: flex; align-items: center; justify-content: space-between; width: 100%; height: 34px; padding: 0 16px; background: none; border: none; border-left: 2px solid transparent; font-size: 12px; font-weight: 500; color: var(--c-text-2); cursor: pointer; text-align: left; transition: background 0.12s, color 0.12s; font-family: system-ui, sans-serif; gap: 6px; }
        .rp-driver-btn:hover { background: var(--c-hover); color: var(--c-text-2); }
        .rp-driver-btn.active { border-left-color: var(--c-brand); background: var(--c-surface-sel); color: var(--c-brand); }
        .rp-driver-btn-name { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .rp-driver-report-count { font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 6px; background: var(--c-hover); color: var(--c-text-2); flex-shrink: 0; }

        /* CONTENT */
        .rp-content { flex: 1; overflow-y: auto; padding: 24px; background: var(--c-bg); }
        .rp-content::-webkit-scrollbar { width: 4px; }
        .rp-content::-webkit-scrollbar-thumb { background: var(--c-hover-strong); border-radius: 2px; }

        .rp-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 20px; gap: 12px; flex-wrap: wrap; }
        .rp-title { font-size: 18px; font-weight: 700; color: var(--c-text); }
        .rp-subtitle-text { font-size: 12px; color: var(--c-text-2); margin-top: 2px; }

        /* SUMMARY STRIP */
        .rp-summary { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 20px; }
        .rp-summary-card { background: var(--c-surface); border-radius: 10px; padding: 14px 16px; border: 1px solid var(--c-border-subtle); }
        .rp-summary-label { font-size: 10px; font-weight: 600; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.07em; margin-bottom: 6px; }
        .rp-summary-value { font-size: 24px; font-weight: 700; color: var(--c-text); line-height: 1; }
        .rp-summary-sub { font-size: 11px; color: var(--c-text-2); margin-top: 4px; }

        /* REPORT CARD */
        .rp-card { background: var(--c-surface); border-radius: 12px; padding: 0; margin-bottom: 8px; border: 1px solid var(--c-border-subtle); cursor: pointer; transition: border-color 0.14s, background 0.14s; overflow: hidden; display: flex; }
        .rp-card:hover { border-color: var(--c-border-strong); background: var(--c-surface); }
        /* High severity, still open: a red border, not a red-tinted card. */
        .rp-card.high-severity, .rp-card.high-severity:hover { border-color: var(--c-red); }
        .rp-card.dismissed-card { opacity: 0.5; }

        .rp-card-body { flex: 1; padding: 14px 16px; min-width: 0; }

        .rp-card-row1 { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 6px; }
        .rp-card-reason { font-size: 14px; font-weight: 600; color: var(--c-text); flex: 1; min-width: 0; }
        .rp-status-badge { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; color: var(--c-text); white-space: nowrap; flex-shrink: 0; }
        .rp-status-badge::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--dot, var(--c-text-2)); }

        .rp-card-row2 { display: flex; gap: 16px; margin-bottom: 6px; flex-wrap: wrap; }
        .rp-card-person { font-size: 12px; color: var(--c-text-2); }
        .rp-card-person span { color: var(--c-text-2); }

        .rp-card-addr { font-size: 11px; color: var(--c-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 6px; }

        .rp-card-footer { display: flex; align-items: center; justify-content: space-between; margin-top: 4px; }
        .rp-card-date { font-size: 11px; color: var(--c-text-2); }
        .rp-card-view-hint { font-size: 11px; color: var(--c-blue); opacity: 0.7; }

        .rp-severity-inline { font-size: 10px; color: var(--c-red); background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 5px; padding: 1px 7px; display: inline-block; margin-bottom: 6px; }

        .rp-comment-preview { font-size: 12px; color: var(--c-text-2); font-style: italic; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

        .rp-empty { color: var(--c-text-2); font-size: 14px; text-align: center; padding: 60px 0; }
        .rp-loading { color: var(--c-text-2); text-align: center; padding: 60px; font-size: 14px; }

        /* MODAL */
        .rp-modal-overlay { position: fixed; inset: 0; background: var(--c-scrim); display: flex; align-items: center; justify-content: center; z-index: 1000; backdrop-filter: blur(4px); padding: 20px; }
        .rp-modal { background: var(--c-surface); color: var(--c-text); border-radius: 16px; width: 100%; max-width: 560px; max-height: 90vh; display: flex; flex-direction: column; border: 1px solid var(--c-border); box-shadow: 0 24px 64px var(--c-shadow); }
        .rp-modal-header { padding: 20px 22px 16px; border-bottom: 1px solid var(--c-border); flex-shrink: 0; display: flex; align-items: flex-start; gap: 12px; }
        .rp-modal-header-left { flex: 1; min-width: 0; }
        .rp-ref { margin-left: 10px; font-size: 12px; font-weight: 600; color: var(--c-text-2); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.04em; user-select: all; }
        .rp-modal-title { font-size: 16px; font-weight: 700; color: var(--c-text); margin-bottom: 4px; }
        .rp-modal-subtitle { font-size: 12px; color: var(--c-text-2); }
        .rp-modal-header-actions { display: flex; gap: 8px; flex-shrink: 0; }
        .rp-print-btn { background: var(--c-hover); border: 1px solid var(--c-border); color: var(--c-text-2); border-radius: 7px; padding: 6px 12px; font-size: 12px; font-weight: 500; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; white-space: nowrap; }
        .rp-print-btn:hover { background: var(--c-hover-strong); color: var(--c-text); }
        .rp-modal-close { background: transparent; border: 1px solid var(--c-border); color: var(--c-text-2); border-radius: 7px; padding: 6px 10px; font-size: 16px; line-height: 1; cursor: pointer; font-family: system-ui, sans-serif; transition: background 0.12s; }
        .rp-modal-close:hover { background: var(--c-hover); color: var(--c-text-2); }

        .rp-modal-body { flex: 1; overflow-y: auto; padding: 0 22px 22px; }
        .rp-modal-body::-webkit-scrollbar { width: 4px; }
        .rp-modal-body::-webkit-scrollbar-thumb { background: var(--c-hover-strong); border-radius: 2px; }

        .rp-modal-section { font-size: 10px; font-weight: 600; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.08em; margin: 18px 0 8px; }
        .rp-detail-row { display: flex; align-items: flex-start; padding: 8px 0; border-bottom: 1px solid var(--c-border-subtle); gap: 12px; }
        .rp-detail-row:last-child { border-bottom: none; }
        .rp-detail-label { font-size: 12px; color: var(--c-text-2); width: 120px; flex-shrink: 0; padding-top: 1px; }
        .rp-detail-value { font-size: 13px; color: var(--c-text); flex: 1; }
        .rp-detail-value.muted { color: var(--c-text-2); font-style: italic; }

        .rp-comment-block { background: var(--c-hover); border-left: 2px solid var(--c-border-strong); border-radius: 0 6px 6px 0; padding: 10px 14px; font-size: 13px; color: var(--c-text-2); font-style: italic; margin-top: 4px; }

        .rp-driver-history-note { display: inline-flex; align-items: center; gap: 5px; background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 6px; padding: 3px 9px; font-size: 11px; color: var(--c-red); margin-top: 4px; }
        .rp-driver-history-ok { display: inline-flex; align-items: center; gap: 5px; background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 6px; padding: 3px 9px; font-size: 11px; color: var(--c-green); margin-top: 4px; }

        .rp-notes-label { font-size: 12px; color: var(--c-text-2); margin-bottom: 8px; margin-top: 16px; }
        .rp-notes-textarea { width: 100%; background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; padding: 10px 12px; font-size: 13px; color: var(--c-text); font-family: system-ui, sans-serif; resize: vertical; min-height: 72px; outline: none; transition: border-color 0.15s; line-height: 1.5; }
        .rp-notes-textarea:focus { border-color: var(--c-brand); }
        .rp-notes-textarea::placeholder { color: var(--c-text-3); }
        .rp-notes-display { background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 8px; padding: 10px 12px; font-size: 13px; color: var(--c-text-2); line-height: 1.5; margin-top: 6px; }

        .rp-modal-actions { display: flex; gap: 8px; padding: 14px 22px; border-top: 1px solid var(--c-border); flex-shrink: 0; }
        .rp-btn { padding: 8px 18px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; border: none; transition: opacity 0.12s, background 0.12s; white-space: nowrap; }
        .rp-btn:disabled { opacity: 0.4; cursor: not-allowed; }
        .rp-btn-reviewed { background: var(--c-surface-alt); color: var(--c-green); border: 1px solid var(--c-border) !important; }
        .rp-btn-reviewed:hover:not(:disabled) { background: var(--c-surface-alt); }
        .rp-btn-dismissed { background: var(--c-hover); color: var(--c-text-2); border: 1px solid var(--c-border) !important; }
        .rp-btn-dismissed:hover:not(:disabled) { background: var(--c-hover-strong); color: var(--c-text-2); }
        .rp-btn-close { background: transparent; color: var(--c-text-2); border: 1px solid var(--c-border) !important; margin-left: auto; }
        .rp-btn-close:hover { background: var(--c-hover); color: var(--c-text-2); }
      `}</style>

      <div className="rp-wrap">
        {/* LEFT PANEL */}
        <div className="rp-panel">
          <div className="rp-panel-title">{t("reports.source")}</div>
          <button
            className={`rp-filter-btn${source === "drivers" ? " active" : ""}`}
            onClick={() => setSource("drivers")}
          >
            <span>{t("reports.driverReports")}</span>
            <span className={`rp-filter-count${openCount > 0 ? " urgent" : ""}`}>
              {openCount}
            </span>
          </button>
          <button
            className={`rp-filter-btn${source === "escalations" ? " active" : ""}`}
            onClick={() => setSource("escalations")}
          >
            <span>{t("reports.rideEscalations")}</span>
            <span className={`rp-filter-count${escOpenCount > 0 ? " urgent" : ""}`}>
              {escOpenCount}
            </span>
          </button>
          <div className="rp-panel-divider" />

          {source === "drivers" && (
          <>
          <div className="rp-panel-title">{t("reports.filter")}</div>

          {(["all", "open", "reviewed", "dismissed"] as const).map((s) => {
            const count = s === "all" ? reports.length : reports.filter((r) => r.status === s).length;
            return (
              <button
                key={s}
                className={`rp-filter-btn${statusFilter === s ? " active" : ""}`}
                onClick={() => setStatusFilter(s)}
              >
                <span>{s === "all" ? t("reports.allReports") : statusLabel(s)}</span>
                <span className={`rp-filter-count${s === "open" && count > 0 ? " urgent" : ""}`}>
                  {count}
                </span>
              </button>
            );
          })}

          {driverOptions.length > 0 && (
            <>
              <div className="rp-panel-divider" />
              <div className="rp-panel-subtitle">{t("reports.byDriver")}</div>
              <button
                className={`rp-driver-btn${driverFilter === "all" ? " active" : ""}`}
                onClick={() => setDriverFilter("all")}
              >
                <span className="rp-driver-btn-name">{t("reports.allDrivers")}</span>
              </button>
              {driverOptions.map((d) => {
                const dCount = reports.filter((r) => r.driver_id === d.id).length;
                return (
                  <button
                    key={d.id}
                    className={`rp-driver-btn${driverFilter === d.id ? " active" : ""}`}
                    onClick={() => setDriverFilter(d.id)}
                    title={d.name}
                  >
                    <span className="rp-driver-btn-name">{d.name}</span>
                    {dCount > 1 && (
                      <span className="rp-driver-report-count">{dCount}</span>
                    )}
                  </button>
                );
              })}
            </>
          )}
          </>
          )}
        </div>

        {/* CONTENT */}
        {source === "escalations" ? (
        <div className="rp-content">
          <div className="rp-header">
            <div>
              <div className="rp-title">{t("reports.rideEscalationsTitle")}</div>
              <div className="rp-subtitle-text">
                {t("reports.escSubtitle", { count: escalations.length })}
              </div>
            </div>
          </div>
          {escLoading ? (
            <div className="rp-empty">{t("common.loading")}</div>
          ) : escalations.length === 0 ? (
            <div className="rp-empty">{t("reports.noEscalations")}</div>
          ) : (
            <>
              {escalations.map((e) => {
                const open = !e.passenger_flag_resolved_at;
                const codes: string[] = [...(e.passenger_flag_reasons ?? [])].sort(
                  (a, b) =>
                    FLAG_REASON_ORDER.indexOf(a) - FLAG_REASON_ORDER.indexOf(b),
                );
                return (
                  <div
                    key={e.id}
                    className="rp-card"
                    style={{
                      cursor: "default",
                      // An open escalation is outlined red; it had a red strip.
                      ...(open ? { borderColor: "var(--c-red)" } : {}),
                    }}
                  >
                    <div className="rp-card-body">
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        marginBottom: 6,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          letterSpacing: "0.06em",
                          textTransform: "uppercase",
                          color: open ? "var(--c-red)" : "var(--c-text-2)",
                        }}
                      >
                        {open ? t("reports.unresolved") : t("reports.resolved")}
                      </span>
                      <span style={{ fontSize: 11, color: "var(--c-text-2)" }}>
                        {fmtDateTime(e.passenger_flagged_at, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        color: "var(--c-text)",
                        marginBottom: 3,
                      }}
                    >
                      {codes
                        .map((c) => (ESC_REASON_KEYS[c] ? t(ESC_REASON_KEYS[c]) : c))
                        .join(" · ") || t("flagReason.other")}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--c-text-2)" }}>
                      {e.passenger_name ?? t("reports.passenger")} · {e.pickup_address}
                      {e.dropoff_address ? ` → ${e.dropoff_address}` : ""}
                    </div>
                    {e.passenger_flag_note && (
                      <div
                        style={{
                          fontSize: 12,
                          color: "var(--c-text-2)",
                          marginTop: 6,
                          fontStyle: "italic",
                          overflowWrap: "anywhere",
                        }}
                      >
                        “{e.passenger_flag_note}”
                      </div>
                    )}
                    {open && (
                      <button
                        className="rp-btn-close"
                        style={{ marginTop: 10 }}
                        onClick={() => resolveEscalation(e.id)}
                      >
                        {t("reports.markResolved")}
                      </button>
                    )}
                    {!open && (
                      <div style={{ fontSize: 11, color: "var(--c-text-2)", marginTop: 6 }}>
                        {t("reports.resolvedAt", {
                          when: fmtDateTime(e.passenger_flag_resolved_at, {
                            dateStyle: "medium",
                            timeStyle: "short",
                          }),
                        })}
                      </div>
                    )}
                    </div>
                  </div>
                );
              })}
            </>
          )}
        </div>
        ) : (
        <div className="rp-content">
          <div className="rp-header">
            <div>
              <div className="rp-title">{t("reports.driverReportsTitle")}</div>
              <div className="rp-subtitle-text">
                {t("reports.reportCount", { count: filtered.length })}
                {driverFilter !== "all" && ` · ${driverOptions.find((d) => d.id === driverFilter)?.name}`}
              </div>
            </div>
          </div>

          {/* Summary strip */}
          <div className="rp-summary">
            <div className="rp-summary-card">
              <div className="rp-summary-label">{t("reports.statusOpen")}</div>
              <div className="rp-summary-value" style={{ color: openCount > 0 ? "var(--c-amber-text)" : "var(--c-text)" }}>
                {openCount}
              </div>
              {highOpen > 0 && (
                <div className="rp-summary-sub" style={{ color: "var(--c-red)" }}>
                  {t("reports.nHighSeverity", { count: highOpen })}
                </div>
              )}
            </div>
            <div className="rp-summary-card">
              <div className="rp-summary-label">{t("reports.statusReviewed")}</div>
              <div className="rp-summary-value" style={{ color: "var(--c-green)" }}>{reviewedCount}</div>
            </div>
            <div className="rp-summary-card">
              <div className="rp-summary-label">{t("reports.statusDismissed")}</div>
              <div className="rp-summary-value">{dismissedCount}</div>
            </div>
            <div className="rp-summary-card">
              <div className="rp-summary-label">{t("reports.total")}</div>
              <div className="rp-summary-value">{reports.length}</div>
            </div>
          </div>

          {loading ? (
            <div className="rp-loading">{t("common.loading")}</div>
          ) : filtered.length === 0 ? (
            <div className="rp-empty">
              {statusFilter === "open" ? t("reports.noOpen") : t("reports.noMatches")}
            </div>
          ) : (
            filtered.map((r) => {
              const isHigh = HIGH_SEVERITY.has(r.reason);
              return (
                <div
                  key={r.id}
                  className={`rp-card${isHigh && r.status === "open" ? " high-severity" : ""}${r.status === "dismissed" ? " dismissed-card" : ""}`}
                  onClick={() => setSelected(r)}
                >
                  <div className="rp-card-body">
                    {isHigh && r.status === "open" && (
                      <div className="rp-severity-inline"><Icon name="alert" /> {t("reports.highSeverity")}</div>
                    )}
                    <div className="rp-card-row1">
                      <div className="rp-card-reason">{reasonLabel(r.reason)}</div>
                      <span
                        className="rp-status-badge"
                        style={{ "--dot": STATUS_COLORS[r.status] } as React.CSSProperties}
                      >
                        {statusLabel(r.status)}
                      </span>
                    </div>

                    <div className="rp-card-row2">
                      <div className="rp-card-person">
                        <span>{t("reports.driver")}: </span>{r.driver_name ?? "—"}
                      </div>
                      <div className="rp-card-person">
                        <span>{t("reports.reportedBy")}: </span>{r.passenger_name ?? "—"}
                      </div>
                    </div>

                    {r.ride_pickup && (
                      <div className="rp-card-addr">
                        {r.ride_pickup} → {r.ride_dropoff}
                      </div>
                    )}

                    {r.comment && (
                      <div className="rp-comment-preview">"{r.comment}"</div>
                    )}

                    <div className="rp-card-footer">
                      <div className="rp-card-date">
                        {fmtDate(r.created_at, {
                          month: "short", day: "numeric", year: "numeric",
                        })}
                        {" · "}
                        {fmtTime(r.created_at, { hour: "numeric", minute: "2-digit" })}
                      </div>
                      <div className="rp-card-view-hint">{t("reports.viewDetails")}</div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
        )}
      </div>

      {/* DETAIL MODAL */}
      {selected && (() => {
        const isHigh = HIGH_SEVERITY.has(selected.reason);
        const driverCount = reports.filter((r) => r.driver_id === selected.driver_id).length;
        const isOpen = selected.status === "open";
        return (
          <div className="rp-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setSelected(null); }}>
            <div className="rp-modal">
              {/* Header */}
              <div className="rp-modal-header">
                <div className="rp-modal-header-left">
                  <div className="rp-modal-title">
                    {reasonLabel(selected.reason)}
                    {/* Selectable so a dispatcher can copy it straight into an
                        email to Vellon — the printed PDF carries the same
                        value, so the two can be matched up later. */}
                    <span className="rp-ref">{selected.report_ref}</span>
                  </div>
                  <div className="rp-modal-subtitle">
                    {fmtDate(selected.created_at, {
                      weekday: "short", month: "short", day: "numeric", year: "numeric",
                    })}
                    {" · "}
                    {fmtTime(selected.created_at, { hour: "numeric", minute: "2-digit" })}
                    {" · "}
                    <span style={{ color: STATUS_COLORS[selected.status] }}>
                      {statusLabel(selected.status)}
                    </span>
                    {isHigh && (
                      <span style={{ color: "var(--c-red)", marginLeft: 8 }}><Icon name="alert" /> {t("reports.highSeverity")}</span>
                    )}
                  </div>
                </div>
                <div className="rp-modal-header-actions">
                  <button className="rp-print-btn" onClick={() => printReport(selected)}>
                    {t("reports.print")}
                  </button>
                  <button className="rp-modal-close" onClick={() => setSelected(null)}>×</button>
                </div>
              </div>

              {/* Body */}
              <div className="rp-modal-body">
                {/* Parties */}
                <div className="rp-modal-section">{t("reports.parties")}</div>
                <div className="rp-detail-row">
                  <div className="rp-detail-label">{t("reports.driver")}</div>
                  <div className="rp-detail-value">
                    <div style={{ fontWeight: 600 }}>{selected.driver_name ?? "—"}</div>
                    {driverCount > 1 ? (
                      <div className="rp-driver-history-note">
                        <Icon name="alert" /> {t("reports.totalOnFile", { count: driverCount })}
                      </div>
                    ) : (
                      <div className="rp-driver-history-ok">
                        ✓ {t("reports.firstReport")}
                      </div>
                    )}
                  </div>
                </div>
                <div className="rp-detail-row">
                  <div className="rp-detail-label">{t("reports.reportedBy")}</div>
                  <div className="rp-detail-value">{selected.passenger_name ?? "—"}</div>
                </div>

                {/* Incident */}
                <div className="rp-modal-section">{t("reports.incident")}</div>
                <div className="rp-detail-row">
                  <div className="rp-detail-label">{t("reports.reason")}</div>
                  <div className="rp-detail-value" style={{ fontWeight: 600 }}>
                    {reasonLabel(selected.reason)}
                  </div>
                </div>
                {selected.comment && (
                  <div className="rp-detail-row" style={{ flexDirection: "column", gap: 6 }}>
                    <div className="rp-detail-label">{t("reports.passengerComment")}</div>
                    <div className="rp-comment-block">"{selected.comment}"</div>
                  </div>
                )}

                {/* Ride context */}
                {selected.ride_id && (
                  <>
                    <div className="rp-modal-section">{t("reports.associatedRide")}</div>
                    {selected.ride_date && (
                      <div className="rp-detail-row">
                        <div className="rp-detail-label">{t("reports.rideDate")}</div>
                        <div className="rp-detail-value">
                          {fmtDate(selected.ride_date, {
                            weekday: "short", month: "short", day: "numeric", year: "numeric",
                          })}
                        </div>
                      </div>
                    )}
                    {selected.ride_pickup && (
                      <div className="rp-detail-row">
                        <div className="rp-detail-label">{t("reports.pickup")}</div>
                        <div className="rp-detail-value">{selected.ride_pickup}</div>
                      </div>
                    )}
                    {selected.ride_dropoff && (
                      <div className="rp-detail-row">
                        <div className="rp-detail-label">{t("reports.dropoff")}</div>
                        <div className="rp-detail-value">{selected.ride_dropoff}</div>
                      </div>
                    )}
                    {selected.ride_fare != null && (
                      <div className="rp-detail-row">
                        <div className="rp-detail-label">{t("reports.fare")}</div>
                        <div className="rp-detail-value" style={{ fontWeight: 600, color: "var(--c-green)" }}>
                          {currencySymbol()}{Number(selected.ride_fare).toFixed(2)}
                        </div>
                      </div>
                    )}
                  </>
                )}

                {/* Resolution */}
                <div className="rp-modal-section">{t("reports.resolution")}</div>
                {isOpen ? (
                  <>
                    <div className="rp-notes-label">
                      {t("reports.actionNotes")} <span style={{ color: "var(--c-text-2)" }}>{t("reports.actionNotesHint")}</span>
                    </div>
                    <textarea
                      ref={notesRef}
                      className="rp-notes-textarea"
                      placeholder={t("reports.actionNotesPlaceholder")}
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                    />
                  </>
                ) : (
                  <div className="rp-detail-row" style={{ flexDirection: "column", gap: 6 }}>
                    <div className="rp-detail-label">{t("reports.resolutionNotes")}</div>
                    {selected.resolution_notes ? (
                      <div className="rp-notes-display">{selected.resolution_notes}</div>
                    ) : (
                      <div className="rp-detail-value muted">{t("reports.noNotes")}</div>
                    )}
                  </div>
                )}
              </div>

              {/* Footer actions */}
              <div className="rp-modal-actions">
                {isOpen ? (
                  <>
                    <button
                      className="rp-btn rp-btn-reviewed"
                      disabled={updating}
                      onClick={() => updateStatus(selected.id, "reviewed")}
                    >
                      {updating ? t("common.saving") : t("reports.markReviewed")}
                    </button>
                    <button
                      className="rp-btn rp-btn-dismissed"
                      disabled={updating}
                      onClick={() => updateStatus(selected.id, "dismissed")}
                    >
                      {t("reports.dismiss")}
                    </button>
                  </>
                ) : (
                  <span style={{ fontSize: 12, color: "var(--c-text-2)", alignSelf: "center" }}>
                    {selected.status === "reviewed" ? t("reports.markedReviewed") : t("reports.statusDismissed")}
                  </span>
                )}
                <button className="rp-btn rp-btn-close" onClick={() => setSelected(null)}>
                  {t("common.close")}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </>
  );
}
