// "You owe now" in Settings -> Vellon billing: the tab's balance and Pay now.
// Layout: claude.ai/artifact/CGd9t7e79VqR5NytK3YvoU, artboards 5 to 7.
//
// Pay now never charges more than the amount on the screen. A ride added since stays on the
// tab; if card rides paid some of it meanwhile, only what is left is charged.

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { fmtDate } from "../i18n/format";
import { billingCardSaved, centsMoney, centsRound, failingText, payVellon, type VellonBilling } from "../lib/vellonBilling";
import { pauseWarning, type CompanyCash } from "../lib/cashPause";
import { billingBtn } from "../lib/billingStyles";

export default function BillingOweCard({ billing, cash, notStarted, chargedOn }: {
  billing: VellonBilling;
  cash: CompanyCash | null;
  /** Shown instead of everything else while the tab has not started. */
  notStarted: string | null;
  chargedOn: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const { charge, owed, failing } = billing;
  const fail = failing ? failingText(t, billing, failing) : null;
  const dead = billing.card_mode === "finished" || billing.card_mode === "worn";
  const declinedAt = failing?.declined_at ?? charge?.tried_at ?? null;
  const thisMonth = billing.months.find((m) => m.month === billing.this_month)?.total ?? 0;
  const canPay = !!billing.card && billing.charging && !billing.demo && owed >= 50 && charge?.state !== "open" && !dead;

  async function pay() {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    const data = await payVellon(owed);
    setBusy(false);
    billingCardSaved();
    if (data?.state === "paid") setSaid({ text: t("billing.paidNow", { amount: centsMoney(data.amount ?? owed) }), bad: false });
    else if (data?.state === "cancelled") setSaid({ text: t("billing.errNotConfirmed"), bad: true });
    else if (data?.reason === "amount_changed") setSaid({ text: t("billing.amountChanged", { amount: centsMoney(data.amount ?? 0) }), bad: false });
    else if (data?.state === "refused" && data.reason !== "busy" && data.reason !== "nothing_owed") setSaid({ text: t("common.error"), bad: true });
    // Declined and "being checked" are shown from the charge itself, so they survive a reload.
    else if (!data?.state) setSaid({ text: t("common.error"), bad: true });
  }

  const paused = !!cash?.paused && cash.why === "unpaid" && !!failing;

  const hint =
    notStarted ? notStarted
    : charge?.state === "open" ? t("billing.checking")
    : paused ? `${t("billing.cashPausedHint")} ${t(dead ? "billing.cashBackCard" : "billing.cashBackPay")}`
    : fail ? `${fail.hint} ${cash?.why === "unpaid" ? pauseWarning(t, cash) : ""}`.trim()
    : charge?.state === "failed" ? (dead ? t("billing.oweFinished") : t("billing.declinedBody"))
    : owed < 0 ? t("billing.credit")
    : owed === 0 ? t("billing.nothingOwed")
    : !billing.card ? t("billing.oweNoCard")
    : !billing.charging ? t("billing.paused")
    : owed - thisMonth >= 500 ? t("billing.chargedSoon")
    : billing.payback_on ? t("billing.chargedAfterRides", { percent: billing.payback, date: chargedOn })
    : t("billing.chargedOn", { date: chargedOn });

  return (
    <div className="vb-card">
      <div className="vb-label">{t("billing.oweNow")}</div>
      <div className="vb-big">{centsMoney(owed)}</div>
      {!notStarted && (failing || charge?.state === "failed") && (paused || failing?.card !== "new") && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 600 }}>
          <span aria-hidden="true" style={{ flex: "none", width: 8, height: 8, borderRadius: "50%", background: "var(--c-red)" }} />
          {paused
            ? t("billing.cashNotPaidSince", { date: fmtDate(failing!.since, { month: "short", day: "numeric" }) })
            : declinedAt
            ? t("billing.declinedOn", { date: fmtDate(declinedAt, { month: "short", day: "numeric" }) })
            : t("billing.declined")}
        </div>
      )}
      <div className="vb-hint">{hint}</div>
      {(canPay || busy) && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, marginTop: 8 }}>
          <button type="button" style={billingBtn} disabled={busy} onClick={pay}>
            {busy ? t("billing.paying") : t("billing.payNow")}
          </button>
          <span className="vb-hint">{t("billing.limit", { limit: centsRound(billing.limit) })}</span>
        </div>
      )}
      <div role="status" className="vb-hint" style={said?.bad ? { color: "var(--c-red)" } : undefined}>{said?.text}</div>
    </div>
  );
}
