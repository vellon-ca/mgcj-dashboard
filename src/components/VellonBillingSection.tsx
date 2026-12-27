// Settings -> Vellon billing (admins only): what the company owes Vellon for cash and
// business account rides, line by line, and the card it will be paid with.
// Layout approved 2026-12-26: claude.ai/artifact/CGd9t7e79VqR5NytK3YvoU
//
// A month's total is its fees and never changes with a payment; what is still owed is the
// balance in BillingOweCard.

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "../lib/supabase";
import { fmtDate, fmtMonthYear, fmtNumber } from "../i18n/format";
import { zonedDayISO } from "../lib/companyZone";
import { downloadCSV } from "../lib/exports";
import { paymentLabel } from "../lib/cardLabel";
import {
  cents, centsMoney, useVellonBilling, type BillingLine, type BillingMonth, type BillingMonthLines, type PaybackRide,
} from "../lib/vellonBilling";
import { pauseWarning, useCompanyCash } from "../lib/cashPause";
import { billingBtn, billingBtn2, billingLink } from "../lib/billingStyles";
import BillingOweCard from "./BillingOweCard";
import BillingCardModal, { BillingTermsDialog } from "./BillingCardModal";

const FIRST_LINES = 10;

const monthName = (iso: string) => fmtMonthYear(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)));

/** The rides behind a payback row, as rows of the same table. `count` changes when one more pays. */
function PaybackRides({ month, count, onOpenRide }: { month: string; count: number | null; onOpenRide: (id: string) => void }) {
  const { t } = useTranslation();
  const [rides, setRides] = useState<PaybackRide[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void supabase.rpc("my_company_payback_rides", { p_month: month }).then(({ data, error }) => {
      if (!live) return;
      setFailed(!!error);
      if (!error) setRides(data as PaybackRide[]);
    });
    return () => { live = false; };
  }, [month, count]);
  if (!rides) {
    return (
      <tr className="vb-under"><td /><td colSpan={2}>{failed ? t("common.error") : t("common.loading")}</td></tr>
    );
  }
  const name = (r: PaybackRide) => {
    const ref = r.ride_ref ?? "";
    if (r.paid_by === "account") return r.service === "delivery" ? t("billing.lineAccountDelivery", { ref }) : t("billing.lineAccount", { ref });
    return r.service === "delivery" ? t("billing.lineCardDelivery", { ref }) : t("billing.lineCard", { ref });
  };
  return rides.map((r) => (
    <tr key={r.ride_id} className="vb-under">
      <td>{fmtDate(r.at, { month: "short", day: "numeric" })}</td>
      <th scope="row">
        <button type="button" style={billingLink} onClick={() => onOpenRide(r.ride_id)}>{name(r)}</button>
        {r.fare != null && (
          <div className="vb-sub">
            {t(r.paid_by === "account" ? "billing.paybackFareAccount" : "billing.paybackFare", { fare: centsMoney(r.fare) })}
          </div>
        )}
      </th>
      <td className="n">{centsMoney(r.amount)}</td>
    </tr>
  ));
}

export default function VellonBillingSection({ onOpenRide }: { onOpenRide: (id: string) => void }) {
  const { t } = useTranslation();
  const { data: billing, failed, reload } = useVellonBilling(true, true);
  const { cash } = useCompanyCash();
  const [picked, setPicked] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [month, setMonth] = useState<{ key: string; data: BillingMonthLines } | null>(null);
  const [monthFailed, setMonthFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [showTerms, setShowTerms] = useState(false);
  const [openPayback, setOpenPayback] = useState<string | null>(null);
  const request = useRef(0);

  const shown = picked ?? billing?.this_month ?? null;
  const row = billing?.months.find((m) => m.month === shown);
  // Changes whenever the month gains a line, so the list follows the totals.
  const stamp = row ? `${row.lines}:${row.total}` : "";

  const fetchLines = useCallback(async (m: string, limit: number | null) => {
    const { data, error } = await supabase.rpc("my_company_billing_month", { p_month: m, p_limit: limit });
    return error ? null : (data as BillingMonthLines);
  }, []);

  useEffect(() => {
    if (!shown || !stamp) return;
    // Only the latest request may land: months can be clicked faster than they load.
    const mine = ++request.current;
    fetchLines(shown, all ? null : FIRST_LINES).then((d) => {
      if (mine !== request.current) return;
      setMonthFailed(!d);
      if (d) setMonth({ key: shown, data: d });
    });
  }, [shown, stamp, all, fetchLines]);

  const what = (l: BillingLine) => {
    if (l.kind === "statement_credit") return t("billing.lineCredit");
    if (l.kind === "correction") return l.ref ? t("billing.lineCorrectionRide", { ref: l.ref }) : t("billing.lineCorrection");
    const ref = l.ref ?? "";
    if (l.cash) return l.delivery ? t("billing.lineCashDelivery", { ref }) : t("billing.lineCash", { ref });
    return l.delivery ? t("billing.lineAccountDelivery", { ref }) : t("billing.lineAccount", { ref });
  };
  const detail = (l: BillingLine) => {
    if (l.kind === "correction") return l.reason ?? "";
    if (l.kind === "statement_credit") {
      return l.account ? t("billing.creditDetail", { name: l.account }) : t("billing.creditDetailNoName");
    }
    return [
      l.cash ? null : l.account,
      l.percent != null ? `${Number(l.percent)}%` : null,
      l.no_booking_fee ? t("billing.noBookingFee") : null,
    ].filter(Boolean).join(", ");
  };

  async function exportCsv() {
    if (!shown || exporting) return;
    setExporting(true);
    const d = await fetchLines(shown, null);
    setExporting(false);
    if (!d) {
      setMonthFailed(true);
      return;
    }
    const n = (x: number | null) => (x == null ? "" : (x / 100).toFixed(2));
    downloadCSV(
      `vellon-${shown.slice(0, 7)}.csv`, // i18n-ok: a file name
      [t("billing.colDate"), t("billing.colWhat"), t("billing.colDetail"), t("billing.colFare"), t("billing.colFee"),
       t("billing.colBooking"), t("billing.colTax"), t("billing.colTotal")],
      [
        ...d.lines.map((l) => [zonedDayISO(l.at), what(l), detail(l), n(l.fare), n(l.fee), n(l.booking), n(l.tax), n(l.total)]),
        [t("billing.colTotal"), "", "", n(d.fare), n(d.fee), n(d.booking), n(d.tax), n(d.total)],
      ],
    );
  }

  const header = (
    <div className="st-header">
      <div>
        <div className="st-title">{t("billing.title")}</div>
        <div className="st-subtitle" style={{ maxWidth: 720 }}>{t("billing.subtitle")}</div>
      </div>
    </div>
  );

  if (!billing) {
    return (
      <>
        {header}
        <div style={{ color: "var(--c-text-2)", fontSize: 14 }}>
          {failed ? t("common.error") : t("common.loading")}{" "}
          {failed && <button type="button" style={billingLink} onClick={() => reload()}>{t("settings.card.retry")}</button>}
        </div>
      </>
    );
  }

  const current = billing.months.find((m) => m.month === billing.this_month);
  const started = !!billing.starts_on && billing.starts_on <= billing.this_month;
  const months: BillingMonth[] = current || !started
    ? billing.months
    : [{ month: billing.this_month, total: 0, lines: 0, cash: 0, account: 0, credits: 0, corrections: 0, closed: false, paid: false }, ...billing.months];
  const lines = month && month.key === shown && row ? month.data : null;
  const card = billing.card;
  const expired = !!card?.exp_year && !!card.exp_month
    && `${card.exp_year}-${String(card.exp_month).padStart(2, "0")}` < billing.this_month.slice(0, 7);
  // Only another card helps, so replacing it is the one thing to do.
  const dead = billing.card_mode === "finished" || billing.card_mode === "worn";
  // The 1st of next month, when a finished month is charged. Noon, so no time zone moves it.
  const [y, mo] = billing.this_month.split("-").map(Number);
  const chargedOn = fmtDate(new Date(Date.UTC(y, mo, 1, 12)).toISOString(), { month: "short", day: "numeric" });
  const how = (m: BillingMonth) =>
    m.paid ? t("billing.howPaid")
    : billing.charge?.state === "failed" || billing.failing ? t("billing.howNotPaid")
    : card && billing.charging ? (m.month === billing.this_month ? t(billing.payback_on ? "billing.howRidesThenCard" : "billing.howCardOn", { date: chargedOn }) : t("billing.howCardSoon"))
    : m.closed ? t("billing.howInvoiced") : m.month === billing.this_month ? t("billing.howLater") : t("billing.howSoon");

  return (
    <div style={{ maxWidth: 880 }}>
      <style>{`
        .vb-row { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 16px; }
        .vb-card { flex: 1 1 300px; display: flex; flex-direction: column; gap: 6px; background: var(--c-surface); border: 1px solid var(--c-border-subtle); border-radius: 12px; padding: 20px; }
        .vb-label { font-size: 13px; font-weight: 600; color: var(--c-text-2); }
        .vb-big { font-size: 32px; line-height: 1.2; font-weight: 700; font-variant-numeric: tabular-nums; }
        .vb-hint { font-size: 13px; line-height: 1.5; color: var(--c-text-2); }
        .vb-box { background: var(--c-surface); border: 1px solid var(--c-border-subtle); border-radius: 12px; margin-bottom: 16px; overflow: hidden; }
        .vb-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--c-border); font-size: 14px; font-weight: 600; }
        .vb-t { width: 100%; border-collapse: collapse; font-size: 13px; }
        .vb-t th, .vb-t td { padding: 10px 16px; text-align: left; vertical-align: top; font-weight: 400; border-bottom: 1px solid var(--c-border-subtle); }
        .vb-t thead th { font-size: 12px; font-weight: 600; color: var(--c-text-2); }
        .vb-t .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
        .vb-t tfoot td { font-weight: 700; border-bottom: none; }
        .vb-last tbody tr:last-child > * { border-bottom: none; }
        .vb-t tr.vb-under > * { background: var(--c-surface-alt); }
        .vb-t tr.vb-under > td:first-child { padding-left: 32px; white-space: nowrap; }
        .vb-sub { margin-top: 2px; font-size: 12px; color: var(--c-text-2); }
      `}</style>
      {header}

      <div className="vb-row">
        <BillingOweCard
          billing={billing}
          cash={cash}
          chargedOn={chargedOn}
          notStarted={started ? null
            : billing.starts_on ? t("billing.startsOn", { date: monthName(billing.starts_on) }) : t("billing.notStarted")}
        />
        <div className="vb-card">
          <div className="vb-label">{t("billing.cardLabel")}</div>
          {card ? (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 16, fontWeight: 600 }}>
                {dead && <span aria-hidden="true" style={{ flex: "none", width: 8, height: 8, borderRadius: "50%", background: "var(--c-red)" }} />}
                {paymentLabel(
                  { payment_method: "card", card_brand: card.brand, card_last4: card.last4 },
                  { card: t("billing.cardWord"), cash: "", account: () => "" },
                )}
              </div>
              <div className="vb-hint">
                {dead && !expired && <span>{t("billing.cardDead")} </span>}
                {card.exp_month && card.exp_year && (!dead || expired) && (
                  <span style={expired ? { color: "var(--c-red)" } : undefined}>
                    {t(expired ? "billing.expired" : "billing.expires", {
                      date: `${String(card.exp_month).padStart(2, "0")}/${String(card.exp_year).slice(-2)}`,
                    })}{" "}
                  </span>
                )}
                {billing.terms && (
                  <>
                    {billing.terms.name
                      ? t("billing.acceptedBy", { name: billing.terms.name, date: fmtDate(billing.terms.at, { dateStyle: "medium" }) })
                      : t("billing.accepted", { date: fmtDate(billing.terms.at, { dateStyle: "medium" }) })}{" "}
                    <button type="button" style={billingLink} onClick={() => setShowTerms(true)}>{t("billing.readTerms")}</button>
                  </>
                )}
              </div>
              <button type="button" style={{ ...(dead ? billingBtn : billingBtn2), alignSelf: "flex-start", marginTop: 8 }} onClick={() => setAdding(true)}>
                {t("billing.replaceCard")}
              </button>
            </>
          ) : (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 16, fontWeight: 600 }}>
                <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: `var(${cash?.paused ? "--c-red" : "--c-amber"})` }} />
                {t("billing.noCard")}
              </div>
              <div className="vb-hint">{cash?.paused ? t("billing.cashNoCardBody") : pauseWarning(t, cash) || t("billing.needCard")}</div>
              <button type="button" style={{ ...billingBtn, alignSelf: "flex-start", marginTop: 8 }} onClick={() => setAdding(true)}>
                {t("billing.addCard")}
              </button>
            </>
          )}
        </div>
      </div>

      {months.length === 0 || (months.length === 1 && months[0].lines === 0) ? (
        <div className="vb-card" style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>{t("billing.emptyTitle")}</div>
          <div className="vb-hint">{t("billing.emptyBody")}</div>
        </div>
      ) : (
        <>
          <div className="vb-box">
            <div className="vb-head">
              <span>{t("billing.linesTitle", { month: shown ? monthName(shown) : "" })}</span>
              {row && (
                <button type="button" style={billingBtn2} disabled={exporting} onClick={exportCsv}>{t("billing.csv")}</button>
              )}
            </div>
            {!row ? (
              <div className="vb-hint" style={{ padding: 16 }}>{t("billing.noRides")}</div>
            ) : !lines ? (
              <div className="vb-hint" style={{ padding: 16 }}>{monthFailed ? t("common.error") : t("common.loading")}</div>
            ) : (
              <>
                <div style={{ overflowX: "auto" }}>
                  <table className="vb-t" style={{ minWidth: 760 }}>
                    <thead>
                      <tr>
                        <th scope="col">{t("billing.colDate")}</th>
                        <th scope="col">{t("billing.colWhat")}</th>
                        <th scope="col" className="n">{t("billing.colFare")}</th>
                        <th scope="col" className="n">{t("billing.colFee")}</th>
                        <th scope="col" className="n">{t("billing.colBooking")}</th>
                        <th scope="col" className="n">{t("billing.colTax")}</th>
                        <th scope="col" className="n">{t("billing.colTotal")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lines.lines.map((l) => (
                        <tr key={l.id}>
                          <td style={{ whiteSpace: "nowrap" }}>{fmtDate(l.at, { month: "short", day: "numeric" })}</td>
                          <th scope="row">
                            {l.ride_id
                              ? <button type="button" style={billingLink} onClick={() => onOpenRide(l.ride_id!)}>{what(l)}</button>
                              : what(l)}
                            <div className="vb-sub">{detail(l)}</div>
                          </th>
                          <td className="n">{l.fare == null ? "" : cents(l.fare)}</td>
                          <td className="n">{cents(l.fee)}</td>
                          <td className="n">{cents(l.booking)}</td>
                          <td className="n">{cents(l.tax)}</td>
                          <td className="n" style={{ fontWeight: 600 }}>{cents(l.total)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td>{t("billing.colTotal")}</td>
                        <td>{t("billing.nLines", { count: lines.count })}</td>
                        <td className="n">{cents(lines.fare)}</td>
                        <td className="n">{cents(lines.fee)}</td>
                        <td className="n">{cents(lines.booking)}</td>
                        <td className="n">{cents(lines.tax)}</td>
                        <td className="n">{centsMoney(lines.total)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
                {lines.lines.length < lines.count && (
                  <div style={{ padding: "0 16px 14px" }}>
                    <button type="button" style={billingBtn2} onClick={() => setAll(true)}>
                      {t("billing.showAll", { n: fmtNumber(lines.count) })}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="vb-box">
            <div className="vb-head">{t("billing.monthsTitle")}</div>
            <table className="vb-t vb-last">
              <thead>
                <tr>
                  <th scope="col">{t("billing.colMonth")}</th>
                  <th scope="col">{t("billing.colHow")}</th>
                  <th scope="col" className="n">{t("billing.colTotal")}</th>
                </tr>
              </thead>
              <tbody>
                {months.map((m) => (
                  <tr key={m.month}>
                    <th scope="row">
                      {m.month === shown ? (
                        <span style={{ fontWeight: 600 }}>{t("billing.showingAbove", { month: monthName(m.month) })}</span>
                      ) : (
                        <button type="button" style={billingLink} onClick={() => { setPicked(m.month); setAll(false); setMonthFailed(false); }}>
                          {monthName(m.month)}
                        </button>
                      )}
                    </th>
                    <td>{how(m)}</td>
                    <td className="n">{centsMoney(m.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {billing.payments.length > 0 && (
        <div className="vb-box">
          <div className="vb-head">{t("billing.paymentsTitle")}</div>
          <table className="vb-t vb-last">
            <thead>
              <tr>
                <th scope="col">{t("billing.colDate")}</th>
                <th scope="col">{t("billing.colPaidWith")}</th>
                <th scope="col" className="n">{t("billing.colAmount")}</th>
              </tr>
            </thead>
            <tbody>
              {billing.payments.map((p) => p.kind === "payback" && p.month ? (
                <Fragment key={p.id}>
                  <tr>
                    <td style={{ whiteSpace: "nowrap" }}>{monthName(p.month)}</td>
                    <th scope="row">
                      {t("billing.nCardRides", { count: p.rides ?? 0 })}{" "}
                      <button
                        type="button"
                        style={{ ...billingLink, marginLeft: 10 }}
                        aria-expanded={openPayback === p.month}
                        onClick={() => setOpenPayback(openPayback === p.month ? null : p.month)}
                      >
                        {t(openPayback === p.month ? "billing.hideRides" : "billing.seeRides")}
                      </button>
                    </th>
                    <td className="n">{centsMoney(p.amount)}</td>
                  </tr>
                  {openPayback === p.month && <PaybackRides key={p.month} month={p.month} count={p.rides} onOpenRide={onOpenRide} />}
                </Fragment>
              ) : (
                <tr key={p.id}>
                  <td style={{ whiteSpace: "nowrap" }}>{fmtDate(p.at, { dateStyle: "medium" })}</td>
                  <th scope="row">
                    {p.kind === "payment_received" ? t("billing.paidByHand") : (
                      <>
                        {paymentLabel(
                          { payment_method: "card", card_brand: p.brand, card_last4: p.last4 },
                          { card: t("billing.cardWord"), cash: "", account: () => "" },
                        )}
                        {p.kind === "charge_returned" && <div className="vb-sub">{t("billing.returned")}</div>}
                      </>
                    )}
                  </th>
                  <td className="n">{centsMoney(p.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {adding && <BillingCardModal billing={billing} onClose={() => setAdding(false)} />}
      {showTerms && billing.terms && <BillingTermsDialog terms={billing.terms} onClose={() => setShowTerms(false)} />}
    </div>
  );
}
