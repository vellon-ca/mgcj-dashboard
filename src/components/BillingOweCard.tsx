// "You owe now" in Settings -> Vellon billing: the tab's balance and Pay now.
// Layout: claude.ai/artifact/CGd9t7e79VqR5NytK3YvoU, artboards 5 to 7.
//
// Pay now sends the amount on the screen. mgcj-app's company-billing charges exactly that
// or nothing: if the tab has moved it answers with the new amount, and the admin presses
// again. So nobody pays an amount they did not see.

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { loadStripe } from "@stripe/stripe-js";
import { fmtDate } from "../i18n/format";
import { invokeFunction } from "../lib/invokeFunction";
import { billingCardSaved, centsMoney, centsRound, type VellonBilling } from "../lib/vellonBilling";
import { billingBtn } from "../lib/billingStyles";

type Answer = {
  state: "paid" | "declined" | "action" | "checking" | "cancelled" | "refused";
  amount?: number;
  reason?: string;
  intent?: string;
  client_secret?: string;
  publishable_key?: string;
};

export default function BillingOweCard({ billing, notStarted, chargedOn }: {
  billing: VellonBilling;
  /** Shown instead of everything else while the tab has not started. */
  notStarted: string | null;
  chargedOn: string;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const { charge, owed } = billing;
  const thisMonth = billing.months.find((m) => m.month === billing.this_month)?.total ?? 0;
  const canPay = !!billing.card && billing.charging && !billing.demo && owed >= 50 && charge?.state !== "open";

  async function pay() {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    let { data } = await invokeFunction<Answer>("company-billing", { action: "pay_now", amount: owed });
    if (data?.state === "action" && data.client_secret && data.publishable_key) {
      const { intent, client_secret } = data;
      const stripe = await loadStripe(data.publishable_key).catch(() => null);
      // Whatever happened in the bank's window, Stripe's own answer is what counts.
      await stripe?.handleNextAction({ clientSecret: client_secret }).catch(() => null);
      ({ data } = await invokeFunction<Answer>("company-billing", { action: "pay_now_finish", intent }));
    }
    setBusy(false);
    billingCardSaved();
    if (data?.state === "paid") setSaid({ text: t("billing.paidNow", { amount: centsMoney(data.amount ?? owed) }), bad: false });
    else if (data?.state === "cancelled") setSaid({ text: t("billing.errNotConfirmed"), bad: true });
    else if (data?.reason === "amount_changed") setSaid({ text: t("billing.amountChanged", { amount: centsMoney(data.amount ?? 0) }), bad: false });
    else if (data?.state === "refused" && data.reason !== "busy" && data.reason !== "nothing_owed") setSaid({ text: t("common.error"), bad: true });
    // Declined and "being checked" are shown from the charge itself, so they survive a reload.
    else if (!data?.state) setSaid({ text: t("common.error"), bad: true });
  }

  const hint =
    notStarted ? notStarted
    : charge?.state === "open" ? t("billing.checking")
    : charge?.state === "failed" ? t("billing.declinedBody")
    : owed < 0 ? t("billing.credit")
    : owed === 0 ? t("billing.nothingOwed")
    : !billing.card ? t("billing.oweNoCard")
    : !billing.charging ? t("billing.paused")
    : owed - thisMonth >= 500 ? t("billing.chargedSoon")
    : t("billing.chargedOn", { date: chargedOn });

  return (
    <div className="vb-card">
      <div className="vb-label">{t("billing.oweNow")}</div>
      <div className="vb-big">{centsMoney(owed)}</div>
      {!notStarted && charge?.state === "failed" && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 600 }}>
          <span aria-hidden="true" style={{ flex: "none", width: 8, height: 8, borderRadius: "50%", background: "var(--c-red)" }} />
          {charge.tried_at
            ? t("billing.declinedOn", { date: fmtDate(charge.tried_at, { month: "short", day: "numeric" }) })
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
