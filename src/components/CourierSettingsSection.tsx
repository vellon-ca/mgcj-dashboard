import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "../lib/supabase";
import { logDispatchEvent } from "../lib/logDispatchEvent";
import type { RosterDriver } from "../lib/driverRanking";
import {
  MAX_VALUE,
  MAX_WEIGHT_KG,
  PROHIBITED_BASE,
  WEEKDAYS,
  ownRatesSet,
  type CourierHours,
  type Weekday,
} from "../lib/courier";
import { currencySymbol } from "../lib/companyMoney";
import { rateFromKm, rateToKm, weightFromKg, weightToKg, weightUnit } from "../lib/companyUnits";

// Settings → Courier (mgcj-app .claude/notes/courier-design.md, slice 4).
//
// Admin edits; a dispatcher sees the same page read-only (Victor, 2026-12-07:
// dispatch must see which drivers take deliveries). Proof is NOT here: the
// sender chooses a PIN at booking. Vellon's fees are shown, never editable
// (they are not on guard_company_client_writes' allowlist).
//
// Who takes deliveries = the company's "allowed" (this page, admin only) AND
// the driver's own opt-in (the app menu, driver only). Both are columns on
// `drivers`; accepts_deliveries is their generated AND. The driver list
// comes from DashboardPage's roster, which stays live over Realtime.

interface Props {
  companyId: string;
  adminId: string;
  isAdmin: boolean;
  drivers: RosterDriver[];
}

interface CourierRow {
  courier_enabled: boolean;
  courier_pricing: "own" | "ride_fare";
  courier_base: number | null;
  courier_per_km: number | null;
  courier_minimum: number | null;
  courier_large_surcharge: number;
  courier_hours: CourierHours;
  courier_max_weight_kg: number;
  courier_max_value: number;
  courier_prohibited_extra: string[];
  courier_new_drivers_allowed: boolean;
  courier_vellon_fee: number;
  courier_priority_fee: number;
}

// i18n-ok — a PostgREST column list, not copy.
const COLUMNS = "courier_enabled, courier_pricing, courier_base, courier_per_km, courier_minimum, courier_large_surcharge, courier_hours, courier_max_weight_kg, courier_max_value, courier_prohibited_extra, courier_new_drivers_allowed, courier_vellon_fee, courier_priority_fee";

const PENDING_MS = 10_000;

type DayHours = { open: boolean; ranges: [string, string][] };

function toDays(h: CourierHours): Record<Weekday, DayHours> {
  const out = {} as Record<Weekday, DayHours>;
  for (const d of WEEKDAYS) {
    const r = h?.[d];
    out[d] = r && r.length ? { open: true, ranges: r.map(([a, b]) => [a, b]) } : { open: false, ranges: [["09:00", "17:00"]] };
  }
  return out;
}

function fromDays(days: Record<Weekday, DayHours>): Exclude<CourierHours, null> {
  const out: Exclude<CourierHours, null> = {};
  for (const d of WEEKDAYS) if (days[d].open) out[d] = days[d].ranges;
  return out;
}

const num = (s: string): number | null => {
  if (s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const str = (n: number | null | undefined) => (n == null ? "" : String(n));

export default function CourierSettingsSection({ companyId, adminId, isAdmin, drivers }: Props) {
  const { t } = useTranslation();
  const ro = !isAdmin;
  const maxWeightLimit = weightFromKg(MAX_WEIGHT_KG);

  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [pricing, setPricing] = useState<"own" | "ride_fare">("own");
  const [base, setBase] = useState("");
  const [rate, setRate] = useState("");
  const [minimum, setMinimum] = useState("");
  const [large, setLarge] = useState("0");
  const [alwaysOpen, setAlwaysOpen] = useState(true);
  const [days, setDays] = useState<Record<Weekday, DayHours>>(toDays(null));
  const [maxWeight, setMaxWeight] = useState(String(MAX_WEIGHT_KG));
  const [maxValue, setMaxValue] = useState(String(MAX_VALUE));
  const [extra, setExtra] = useState("");
  const [newDriversAllowed, setNewDriversAllowed] = useState(true);
  const [vellonFee, setVellonFee] = useState<number | null>(null);
  const [priorityFee, setPriorityFee] = useState<number | null>(null);

  const [search, setSearch] = useState("");
  const [driverBusy, setDriverBusy] = useState(false);
  const [driverError, setDriverError] = useState<string | null>(null);
  // Optimistic values until the roster's Realtime refresh catches up. Each
  // expires after PENDING_MS, so a later change made elsewhere (another
  // admin) is never masked by a stale one.
  const [pending, setPending] = useState<Map<string, { v: boolean; at: number }>>(new Map());

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      const { data, error } = await supabase
        .from("companies")
        .select(COLUMNS)
        .eq("id", companyId)
        .maybeSingle();
      if (cancelled) return;
      setLoading(false);
      if (error || !data) {
        // Courier columns missing (the migration is not on this project yet).
        setUnavailable(true);
        return;
      }
      const c = data as unknown as CourierRow;
      setEnabled(c.courier_enabled);
      setPricing(c.courier_pricing);
      setBase(str(c.courier_base));
      setRate(c.courier_per_km == null ? "" : str(rateFromKm(c.courier_per_km)));
      setMinimum(str(c.courier_minimum));
      setLarge(str(c.courier_large_surcharge));
      setAlwaysOpen(c.courier_hours == null);
      setDays(toDays(c.courier_hours));
      setMaxWeight(str(weightFromKg(c.courier_max_weight_kg)));
      setMaxValue(str(c.courier_max_value));
      setExtra((c.courier_prohibited_extra ?? []).join("\n"));
      setNewDriversAllowed(c.courier_new_drivers_allowed);
      setVellonFee(Number(c.courier_vellon_fee));
      setPriorityFee(Number(c.courier_priority_fee));
    })();
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  const dirty = () => {
    setSaved(false);
    setError(null);
  };

  const ratesOk = pricing === "ride_fare" || ownRatesSet(num(base), num(rate), num(minimum));

  async function save() {
    if (ro) return;
    setError(null);
    if (enabled && !ratesOk) {
      setError(t("courier.errRatesFirst"));
      return;
    }
    const perUnit = num(rate);
    const weight = num(maxWeight);
    const value = num(maxValue);
    if (weight == null || weight <= 0 || weight > maxWeightLimit) {
      setError(t("courier.errWeight", { max: maxWeightLimit }));
      return;
    }
    if (value == null || value <= 0 || value > MAX_VALUE) {
      setError(t("courier.errValue", { max: MAX_VALUE }));
      return;
    }
    if (!alwaysOpen) {
      for (const d of WEEKDAYS) {
        if (!days[d].open) continue;
        for (const [a, b] of days[d].ranges) {
          if (!a || !b || a >= b) {
            setError(t("courier.errHours", { day: t(`courier.day.${d}`) }));
            return;
          }
        }
      }
    }
    const extras = [...new Set(extra.split("\n").map((s) => s.trim()).filter(Boolean))];
    setSaving(true);
    const { error } = await supabase
      .from("companies")
      .update({
        courier_enabled: enabled,
        courier_pricing: pricing,
        courier_base: num(base),
        courier_per_km: perUnit == null ? null : rateToKm(perUnit),
        courier_minimum: num(minimum),
        courier_large_surcharge: num(large) ?? 0,
        courier_hours: alwaysOpen ? null : fromDays(days),
        courier_max_weight_kg: weightToKg(weight),
        courier_max_value: value,
        courier_prohibited_extra: extras,
        courier_new_drivers_allowed: newDriversAllowed,
      })
      .eq("id", companyId);
    setSaving(false);
    if (error) {
      setError(
        error.message.includes("courier_priceable") ? t("courier.errRatesFirst")
        : error.message.includes("courier_hours") ? t("courier.errHoursGeneric")
        : error.message,
      );
      return;
    }
    setExtra(extras.join("\n"));
    setSaved(true);
    logDispatchEvent({
      companyId,
      dispatcherId: adminId,
      eventType: "settings.courier_updated",
      details: { enabled, pricing },
    });
  }

  // ── Drivers ────────────────────────────────────────────────────────────────

  const roster = useMemo(
    () =>
      drivers
        .filter((d) => !d.profile?.deleted_at)
        .map((d) => ({
          d,
          allowed: (() => {
            const p = pending.get(d.id);
            return p && Date.now() - p.at < PENDING_MS ? p.v : d.deliveries_allowed !== false;
          })(),
          optIn: d.delivery_opt_in !== false,
        }))
        .sort((a, b) => (a.d.profile?.name ?? "").localeCompare(b.d.profile?.name ?? "")),
    [drivers, pending],
  );
  const q = search.trim().toLowerCase();
  const shown = q
    ? roster.filter(
        (r) =>
          (r.d.profile?.name ?? "").toLowerCase().includes(q) ||
          (r.d.car_number ?? "").toLowerCase().includes(q),
      )
    : roster;
  const eligible = roster.filter((r) => r.allowed && r.optIn).length;

  async function setAllowed(ids: string[], allowed: boolean) {
    if (ro || ids.length === 0) return;
    setDriverError(null);
    setDriverBusy(true);
    const at = Date.now();
    setPending((p) => {
      const n = new Map(p);
      ids.forEach((id) => n.set(id, { v: allowed, at }));
      return n;
    });
    const { error } = await supabase.from("drivers").update({ deliveries_allowed: allowed }).in("id", ids);
    setDriverBusy(false);
    if (error) {
      setPending((p) => {
        const n = new Map(p);
        ids.forEach((id) => n.delete(id));
        return n;
      });
      setDriverError(error.message);
      return;
    }
    logDispatchEvent({
      companyId,
      dispatcherId: adminId,
      eventType: "driver.deliveries_updated",
      details: { allowed, count: ids.length, driver_ids: ids },
    });
  }

  const money = (v: string, set: (s: string) => void, step = "0.25") => (
    <div className="st-input-wrap">
      <span className="st-prefix">{currencySymbol()}</span>
      <input
        className="st-input"
        type="number"
        min="0"
        step={step}
        value={v}
        disabled={ro}
        onChange={(e) => {
          set(e.target.value);
          dirty();
        }}
      />
    </div>
  );

  if (loading) {
    return <div style={{ color: "var(--c-text-2)", fontSize: 14 }}>{t("common.loading")}</div>;
  }
  if (unavailable) {
    return (
      <>
        <div className="st-header">
          <div>
            <div className="st-title">{t("courier.title")}</div>
            <div className="st-subtitle">{t("courier.unavailable")}</div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <style>{`
        .cs-hours-row { display: flex; align-items: flex-start; gap: 12px; padding: 6px 0; }
        .cs-hours-day { width: 110px; display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--c-text); padding-top: 6px; }
        .cs-hours-ranges { display: flex; flex-direction: column; gap: 6px; flex: 1; }
        .cs-range { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--c-text-2); }
        .cs-time { background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 6px; color: var(--c-text); padding: 4px 6px; font-size: 13px; }
        .cs-link { background: none; border: 0; padding: 0; color: var(--c-accent); cursor: pointer; font-size: 12px; }
        .cs-link:disabled { color: var(--c-text-2); cursor: default; }
        .cs-closed { font-size: 13px; color: var(--c-text-2); padding-top: 6px; }
        .cs-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 4px 16px; }
        .cs-list li { font-size: 13px; color: var(--c-text); }
        .cs-fee { display: flex; justify-content: space-between; font-size: 13px; padding: 4px 0; }
        .cs-note { font-size: 12px; color: var(--c-text-2); margin: 4px 0 0; }
        .cs-drivers-bar { display: flex; gap: 10px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
        .cs-search { flex: 1; min-width: 180px; background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 8px; color: var(--c-text); padding: 7px 10px; font-size: 13px; }
        .cs-btn { background: var(--c-surface-alt); border: 1px solid var(--c-border); border-radius: 8px; color: var(--c-text); padding: 6px 10px; font-size: 12px; cursor: pointer; }
        .cs-btn:disabled { opacity: .5; cursor: default; }
        .cs-driver { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-top: 1px solid var(--c-border); font-size: 13px; }
        .cs-driver-name { flex: 1; color: var(--c-text); }
        .cs-driver-car { color: var(--c-text-2); font-size: 12px; }
        .cs-state { font-size: 12px; color: var(--c-text-2); display: inline-flex; align-items: center; gap: 6px; min-width: 120px; }
        .cs-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dot); }
        .cs-count { font-size: 12px; color: var(--c-text-2); }
      `}</style>

      <div className="st-header">
        <div>
          <div className="st-title">{t("courier.title")}</div>
          <div className="st-subtitle">{ro ? t("courier.subtitleReadOnly") : t("courier.subtitle")}</div>
        </div>
        {!ro && (
          <button className={`st-save-btn${saved ? " st-saved" : ""}`} onClick={save} disabled={saving}>
            {saving ? t("common.saving") : saved ? t("common.saved") : t("common.save")}
          </button>
        )}
      </div>

      {/* The switch */}
      <div className="st-card">
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.enabled")}</span>
            <span className="st-field-hint">{t("courier.enabledHint")}</span>
          </div>
          <input
            type="checkbox"
            checked={enabled}
            disabled={ro || (!enabled && !ratesOk)}
            title={!enabled && !ratesOk ? t("courier.errRatesFirst") : undefined}
            onChange={(e) => {
              setEnabled(e.target.checked);
              dirty();
            }}
          />
        </div>
        {!enabled && !ratesOk && !ro && <p className="cs-note">{t("courier.errRatesFirst")}</p>}
        {error && <p className="st-error">{error}</p>}
      </div>

      {/* Price */}
      <div className="st-card">
        <p className="st-card-label">{t("courier.price")}</p>
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.tariff")}</span>
            <span className="st-field-hint">{t("courier.tariffHint")}</span>
          </div>
          <select
            className="st-select"
            value={pricing}
            disabled={ro}
            onChange={(e) => {
              setPricing(e.target.value as "own" | "ride_fare");
              dirty();
            }}
          >
            <option value="own">{t("courier.tariffOwn")}</option>
            <option value="ride_fare">{t("courier.tariffRide")}</option>
          </select>
        </div>
        {pricing === "own" && (
          <>
            <div className="st-divider" />
            <div className="st-field-row">
              <div className="st-field-text">
                <span className="st-field-label">{t("courier.base")}</span>
              </div>
              {money(base, setBase)}
            </div>
            <div className="st-divider" />
            <div className="st-field-row">
              <div className="st-field-text">
                <span className="st-field-label">{t("courier.perKm")}</span>
              </div>
              {money(rate, setRate, "0.05")}
            </div>
            <div className="st-divider" />
            <div className="st-field-row">
              <div className="st-field-text">
                <span className="st-field-label">{t("courier.minimum")}</span>
                <span className="st-field-hint">{t("courier.minimumHint")}</span>
              </div>
              {money(minimum, setMinimum)}
            </div>
          </>
        )}
        <div className="st-divider" />
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.largeSurcharge")}</span>
            <span className="st-field-hint">{t("courier.largeSurchargeHint")}</span>
          </div>
          {money(large, setLarge)}
        </div>
        <div className="st-divider" />
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.noShowFee")}</span>
            <span className="st-field-hint">{t("courier.noShowFeeHint")}</span>
          </div>
        </div>
        {vellonFee != null && (
          <>
            <div className="st-divider" />
            <div className="cs-fee">
              <span>{t("courier.vellonFee")}</span>
              <span>{currencySymbol()}{vellonFee.toFixed(2)}</span>
            </div>
            {priorityFee != null && (
              <div className="cs-fee">
                <span>{t("courier.priorityFee")}</span>
                <span>{currencySymbol()}{priorityFee.toFixed(2)}</span>
              </div>
            )}
            <p className="cs-note">{t("courier.vellonFeesNote")}</p>
          </>
        )}
      </div>

      {/* Hours */}
      <div className="st-card">
        <p className="st-card-label">{t("courier.hours")}</p>
        <label className="cs-range" style={{ marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={alwaysOpen}
            disabled={ro}
            onChange={(e) => {
              setAlwaysOpen(e.target.checked);
              dirty();
            }}
          />
          <span style={{ color: "var(--c-text)" }}>{t("courier.alwaysOpen")}</span>
        </label>
        {!alwaysOpen &&
          WEEKDAYS.map((d) => {
            const day = days[d];
            const setDay = (next: DayHours) => {
              setDays((all) => ({ ...all, [d]: next }));
              dirty();
            };
            return (
              <div key={d} className="cs-hours-row">
                <label className="cs-hours-day">
                  <input
                    type="checkbox"
                    checked={day.open}
                    disabled={ro}
                    onChange={(e) => setDay({ ...day, open: e.target.checked })}
                  />
                  {t(`courier.day.${d}`)}
                </label>
                {day.open ? (
                  <div className="cs-hours-ranges">
                    {day.ranges.map(([a, b], i) => (
                      <div key={i} className="cs-range">
                        <input
                          className="cs-time"
                          type="time"
                          value={a}
                          disabled={ro}
                          onChange={(e) => {
                            const ranges = day.ranges.map((r, j) => (j === i ? ([e.target.value, r[1]] as [string, string]) : r));
                            setDay({ ...day, ranges });
                          }}
                        />
                        –
                        <input
                          className="cs-time"
                          type="time"
                          value={b === "24:00" ? "23:59" : b}
                          disabled={ro}
                          onChange={(e) => {
                            // A close of 23:59 is saved as 24:00 (end of day).
                            const v = e.target.value === "23:59" ? "24:00" : e.target.value;
                            const ranges = day.ranges.map((r, j) => (j === i ? ([r[0], v] as [string, string]) : r));
                            setDay({ ...day, ranges });
                          }}
                        />
                        {!ro && day.ranges.length > 1 && (
                          <button
                            type="button"
                            className="cs-link"
                            onClick={() => setDay({ ...day, ranges: day.ranges.filter((_, j) => j !== i) })}
                          >
                            {t("courier.removeRange")}
                          </button>
                        )}
                      </div>
                    ))}
                    {!ro && (
                      <button
                        type="button"
                        className="cs-link"
                        style={{ alignSelf: "flex-start" }}
                        onClick={() => setDay({ ...day, ranges: [...day.ranges, ["18:00", "22:00"]] })}
                      >
                        {t("courier.addRange")}
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="cs-closed">{t("courier.closed")}</span>
                )}
              </div>
            );
          })}
        <p className="cs-note">{t("courier.hoursNote")}</p>
      </div>

      {/* Limits and the prohibited list */}
      <div className="st-card">
        <p className="st-card-label">{t("courier.limits")}</p>
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.maxWeight")}</span>
            <span className="st-field-hint">{t("courier.maxWeightHint", { max: maxWeightLimit })}</span>
          </div>
          <div className="st-input-wrap">
            <input
              className="st-input"
              type="number"
              min="0.5"
              max={maxWeightLimit}
              step="0.5"
              value={maxWeight}
              disabled={ro}
              onChange={(e) => {
                setMaxWeight(e.target.value);
                dirty();
              }}
            />
            <span className="st-suffix">{weightUnit()}</span>
          </div>
        </div>
        <div className="st-divider" />
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.maxValue")}</span>
            <span className="st-field-hint">{t("courier.maxValueHint", { max: MAX_VALUE })}</span>
          </div>
          {money(maxValue, setMaxValue, "5")}
        </div>
        <div className="st-divider" />
        <p className="st-card-label" style={{ marginTop: 8 }}>{t("courier.prohibitedBase")}</p>
        <ul className="cs-list">
          {PROHIBITED_BASE.map((k) => (
            <li key={k}>{t(`courier.prohibited.${k}`)}</li>
          ))}
        </ul>
        <p className="cs-note">{t("courier.prohibitedBaseNote")}</p>
        <p className="st-card-label" style={{ marginTop: 12 }}>{t("courier.prohibitedExtra")}</p>
        <textarea
          className="st-textarea"
          rows={4}
          value={extra}
          disabled={ro}
          placeholder={t("courier.prohibitedExtraPlaceholder")}
          onChange={(e) => {
            setExtra(e.target.value);
            dirty();
          }}
        />
      </div>

      {/* Drivers */}
      <div className="st-card">
        <p className="st-card-label">{t("courier.drivers")}</p>
        <p className="cs-note" style={{ marginTop: 0, marginBottom: 10 }}>{t("courier.driversHint")}</p>
        <div className="st-field-row">
          <div className="st-field-text">
            <span className="st-field-label">{t("courier.newDriversAllowed")}</span>
            <span className="st-field-hint">{t("courier.newDriversAllowedHint")}</span>
          </div>
          <input
            type="checkbox"
            checked={newDriversAllowed}
            disabled={ro}
            onChange={(e) => {
              setNewDriversAllowed(e.target.checked);
              dirty();
            }}
          />
        </div>
        <div className="st-divider" />
        <div className="cs-drivers-bar" style={{ marginTop: 10 }}>
          <input
            className="cs-search"
            placeholder={t("courier.searchDrivers")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {!ro && (
            <>
              <button
                type="button"
                className="cs-btn"
                disabled={driverBusy}
                onClick={() => setAllowed(shown.filter((r) => !r.allowed).map((r) => r.d.id), true)}
              >
                {q ? t("courier.allowShown") : t("courier.allowAll")}
              </button>
              <button
                type="button"
                className="cs-btn"
                disabled={driverBusy}
                onClick={() => {
                  const ids = shown.filter((r) => r.allowed).map((r) => r.d.id);
                  if (ids.length && confirm(t("courier.removeConfirm", { count: ids.length }))) setAllowed(ids, false);
                }}
              >
                {q ? t("courier.removeShown") : t("courier.removeAll")}
              </button>
            </>
          )}
          <span className="cs-count">{t("courier.eligibleCount", { count: eligible, total: roster.length })}</span>
        </div>
        {driverError && <p className="st-error">{driverError}</p>}
        {shown.map(({ d, allowed, optIn }) => (
          <div key={d.id} className="cs-driver">
            <input
              type="checkbox"
              checked={allowed}
              disabled={ro || driverBusy}
              aria-label={t("courier.allowedLabel")}
              onChange={(e) => setAllowed([d.id], e.target.checked)}
            />
            <span className="cs-driver-name">
              {d.profile?.name ?? t("rideDetail.driver")}
              {d.car_number ? <span className="cs-driver-car"> · {t("rideDetail.carNumber", { n: d.car_number })}</span> : null}
            </span>
            <span className="cs-state">
              <span
                className="cs-dot"
                style={{ ["--dot" as string]: allowed && optIn ? "var(--c-green)" : "var(--c-text-2)" }}
              />
              {!allowed ? t("courier.stateNotAllowed") : optIn ? t("courier.stateTakes") : t("courier.stateOptedOut")}
            </span>
          </div>
        ))}
        {shown.length === 0 && <p className="cs-note">{t("courier.noDrivers")}</p>}
      </div>
    </>
  );
}
