import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "../lib/supabase";
import { invokeFunction } from "../lib/invokeFunction";
import { fmtDate, fmtTime } from "../i18n/format";
import { companyCurrency } from "../lib/companyMoney";

// Closing a business account (mgcj-app .claude/notes/business-account-close-design.md,
// mockups approved 2026-12-05). Closing is final: the account's rides and
// statements stay, payments can still be recorded, and everything live goes
// (memberships, managers, join links, the card). Admins only. The business's
// accounts with other taxi companies are not touched.

/** ba_close_preview: what closing would do, counted now. */
interface Preview {
  ok: true;
  live_ride: LiveRide | null;
  upcoming_rides: number;
  people: number;
  managers: number;
  unbilled_rides: number;
  unbilled_cents: number;
  owing_after_cents: number;
  card: { brand: string | null; last4: string | null } | null;
  other_accounts: number;
}
interface LiveRide {
  id: string;
  ride_ref: string | null;
  status: string;
  pickup_address: string | null;
  dropoff_address: string | null;
  scheduled_at: string | null;
  created_at: string;
  passenger_name: string | null;
  driver_name: string | null;
}

function useMoney() {
  const { i18n } = useTranslation();
  return (cents: number) =>
    new Intl.NumberFormat(i18n.language, { style: "currency", currency: companyCurrency(), currencyDisplay: "narrowSymbol" }).format(cents / 100);
}

const Icon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--c-text-2)" strokeWidth="2" aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }}>
    <path d={d} />
  </svg>
);
// SVG path data, not copy (each line marked i18n-ok).
const ICON = {
  rides: "M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18M8 3v4M16 3v4", // i18n-ok
  people: "M9 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21c0-4 3-6 7-6s7 2 7 6M17 11l4 4M21 11l-4 4", // i18n-ok
  managers: "M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM8 11V7a4 4 0 0 1 8 0v4", // i18n-ok
  statement: "M6 3h9l4 4v14H6zM9 12h7M9 16h7", // i18n-ok
  card: "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM2 10h20", // i18n-ok
};

export function CloseAccountDialog({
  accountId,
  accountName,
  onClose,
  onClosed,
  onOpenRide,
}: {
  accountId: string;
  accountName: string;
  onClose: () => void;
  onClosed: () => void;
  onOpenRide?: () => void;
}) {
  const { t } = useTranslation();
  const money = useMoney();
  const confirmId = useId();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [live, setLive] = useState<LiveRide | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    supabase.rpc("ba_close_preview", { p_account: accountId }).then(({ data, error }) => {
      if (!alive) return;
      if (error || !data?.ok) {
        setMsg(t("accounts.errGeneric"));
        return;
      }
      setPreview(data as Preview);
      setLive((data as Preview).live_ride);
    });
    return () => {
      alive = false;
    };
  }, [accountId, t]);

  const matches = typed.trim().toLowerCase() === accountName.trim().toLowerCase();
  const b = preview?.card?.brand;
  const brandName = b ? b[0].toUpperCase() + b.slice(1) : t("accounts.billingCard"); // i18n-ok: a network name

  async function submit() {
    if (!matches || busy) return;
    setBusy(true);
    setMsg(null);
    const { data } = await invokeFunction<{ ok: boolean; reason?: string; ride?: LiveRide }>("close-business-account", {
      account_id: accountId,
    });
    setBusy(false);
    if (data?.ok) {
      onClosed();
      return;
    }
    if (data?.reason === "ride_live" && data.ride) {
      setLive(data.ride);
      return;
    }
    if (data?.reason === "already_closed") {
      onClosed();
      return;
    }
    setMsg(t("accounts.errGeneric"));
  }

  if (live) {
    const when = live.status === "in_progress" ? "close.liveInProgress" : "close.liveReleased";
    return (
      <div className="ac-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
        <div className="ac-form" role="dialog" aria-label={t("accounts.close.refusedTitle")} style={{ maxWidth: 460 }}>
          <div className="ac-form-title">{t("accounts.close.refusedTitle")}</div>
          <div className="ac-form-sub">{t("accounts.close.refusedSub")}</div>
          <div className="ac-card" style={{ background: "var(--c-surface-alt)", display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600 }}>
              <span className="ac-dot" style={{ background: "var(--c-blue)" }} />
              {t(`accounts.${when}`, { time: fmtTime(live.scheduled_at ?? live.created_at, { hour: "numeric", minute: "2-digit" }) })}
              {live.ride_ref && <span className="ac-muted" style={{ fontWeight: 400 }}>#{live.ride_ref}</span>}
            </div>
            <div style={{ fontSize: 13 }}>
              {live.pickup_address ?? "—"} → {live.dropoff_address ?? "—"}
            </div>
            <div className="ac-small">
              {t("accounts.close.liveWho", { driver: live.driver_name ?? t("accounts.close.noDriverYet"), passenger: live.passenger_name ?? "—" })}
            </div>
          </div>
          <div className="ac-row-actions" style={{ marginTop: 18, justifyContent: "flex-end" }}>
            {onOpenRide && (
              <button className="ac-btn" type="button" onClick={onOpenRide}>
                {t("accounts.close.openRides")}
              </button>
            )}
            <button className="ac-btn ac-btn-primary" type="button" onClick={onClose}>
              {t("accounts.close.ok")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ac-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ac-form" role="dialog" aria-label={t("accounts.close.title", { name: accountName })} style={{ maxWidth: 460 }}>
        <div className="ac-form-title">{t("accounts.close.title", { name: accountName })}</div>
        <div className="ac-form-sub">{t("accounts.close.sub")}</div>
        {!preview ? (
          <div className="ac-small">{msg ?? t("common.loading")}</div>
        ) : (
          <>
            <ul className="ac-close-list">
              {preview.upcoming_rides > 0 && (
                <li>
                  <Icon d={ICON.rides} />
                  <span>{t("accounts.close.rides", { count: preview.upcoming_rides })}</span>
                </li>
              )}
              {preview.people > 0 && (
                <li>
                  <Icon d={ICON.people} />
                  <span>{t("accounts.close.people", { count: preview.people })}</span>
                </li>
              )}
              {preview.managers > 0 && (
                <li>
                  <Icon d={ICON.managers} />
                  <span>{t("accounts.close.managers", { count: preview.managers })}</span>
                </li>
              )}
              <li>
                <Icon d={ICON.statement} />
                <span>
                  {preview.unbilled_rides > 0
                    ? t("accounts.close.statement", { amount: money(preview.unbilled_cents), count: preview.unbilled_rides })
                    : t("accounts.close.noStatement")}{" "}
                  {preview.owing_after_cents > 0
                    ? t("accounts.close.owing", { amount: money(preview.owing_after_cents) })
                    : t("accounts.close.nothingOwing")}
                </span>
              </li>
              {preview.card && (
                <li>
                  <Icon d={ICON.card} />
                  <span>{t("accounts.close.card", { brand: brandName, last4: preview.card.last4 ?? "" })}</span>
                </li>
              )}
            </ul>
            {preview.other_accounts > 0 && (
              <div className="ac-close-note">{t("accounts.close.otherCompanies", { name: accountName })}</div>
            )}
            <div className="ac-field">
              <label className="ac-label" htmlFor={confirmId}>
                {t("accounts.close.typeToConfirm", { name: accountName })}
              </label>
              <input
                id={confirmId}
                className="ac-input"
                autoComplete="off"
                autoFocus
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submit()}
              />
            </div>
            {msg && <div className="ac-small" style={{ color: "var(--c-red)" }}>{msg}</div>}
          </>
        )}
        <div className="ac-row-actions" style={{ marginTop: 18, justifyContent: "flex-end" }}>
          <button className="ac-btn" type="button" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button className="ac-btn ac-btn-danger" type="button" disabled={!preview || !matches || busy} onClick={submit}>
            {busy ? t("accounts.close.closing") : t("accounts.close.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The Overview of a closed account: read-only, money still collectible. */
export function ClosedOverview({
  accountId,
  closedAt,
  closedBy,
  owingCents,
  onOpenStatements,
  onOpenRides,
}: {
  accountId: string;
  closedAt: string;
  closedBy: string | null;
  owingCents: number;
  onOpenStatements: () => void;
  onOpenRides: () => void;
}) {
  const { t } = useTranslation();
  const money = useMoney();
  const [rides, setRides] = useState<{ count: number; first: string | null } | null>(null);
  const [byName, setByName] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([
      supabase
        .from("rides")
        .select("created_at", { count: "exact" })
        .eq("business_account_id", accountId)
        .eq("payment_method", "account")
        .eq("status", "completed")
        .order("created_at")
        .limit(1),
      closedBy ? supabase.from("profiles").select("name").eq("id", closedBy).maybeSingle() : Promise.resolve({ data: null }),
    ]).then(([r, p]) => {
      if (!alive) return;
      setRides({ count: r.count ?? 0, first: (r.data?.[0] as { created_at: string } | undefined)?.created_at ?? null });
      setByName((p.data as { name: string | null } | null)?.name ?? null);
    });
    return () => {
      alive = false;
    };
  }, [accountId, closedBy]);

  return (
    <div style={{ maxWidth: 1040 }}>
      <div className="ac-tiles">
        <button className="ac-tile" onClick={onOpenStatements}>
          <span className="ac-tile-label">{t("accounts.close.owingLabel")}</span>
          <span className="ac-tile-big">{money(owingCents)}</span>
          <span className="ac-small">{owingCents > 0 ? t("accounts.close.owingNote") : t("accounts.close.paidUp")}</span>
          <span className="ac-tile-go">{t("accounts.tab.statements")} →</span>
        </button>
        <button className="ac-tile" onClick={onOpenRides}>
          <span className="ac-tile-label">{t("accounts.close.ridesLabel")}</span>
          <span className="ac-tile-big">{rides ? rides.count : "—"}</span>
          <span className="ac-small">
            {rides?.first ? t("accounts.close.ridesRange", { from: fmtDate(rides.first), to: fmtDate(closedAt) }) : ""}
          </span>
          <span className="ac-tile-go">{t("accounts.tab.rides")} →</span>
        </button>
        <div className="ac-tile" style={{ cursor: "default" }}>
          <span className="ac-tile-label">{t("accounts.close.closedLabel")}</span>
          <span className="ac-tile-big" style={{ fontSize: 18 }}>{fmtDate(closedAt)}</span>
          <span className="ac-small">
            {byName ? t("accounts.close.closedBy", { name: byName }) : ""} {t("accounts.close.closedWhat")}
          </span>
        </div>
      </div>
      <div className="ac-small" style={{ marginTop: 18 }}>{t("accounts.close.nameFree")}</div>
    </div>
  );
}
