// Adding (or replacing) the card Vellon charges, with the terms the admin accepts.
// Opened from Settings -> Vellon billing and from the ride board's reminder.
//
// The card fields are Stripe's: the number never reaches this page or our server.
// The form is on VELLON'S Stripe account, not the company's own, so it is loaded
// with plain Stripe.js and not the Connect instance CardPaymentsSection uses.

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { loadStripe, type Stripe, type StripeElements } from "@stripe/stripe-js";
import { invokeFunction } from "../lib/invokeFunction";
import { billingCardSaved, centsMoney, centsRound, payVellon, type VellonBilling } from "../lib/vellonBilling";
import { useTheme } from "../theme/ThemeContext";
import { useLocale } from "../i18n/LocaleContext";
import { billingBtn, billingBtn2, billingLink } from "../lib/billingStyles";
import type { Palette } from "../theme/tokens";

// Same value as TERMS_VERSION in mgcj-app's company-billing function. Change both
// whenever the wording under billing.terms changes, in either language.
const TERMS_VERSION = "2027-01.2";

function appearance(c: Palette) {
  return {
    variables: {
      fontFamily: "system-ui, -apple-system, sans-serif", // i18n-ok
      borderRadius: "8px",
      colorPrimary: c.brandFill,
      colorBackground: c.input,
      colorText: c.text,
      colorTextSecondary: c.text2,
      colorTextPlaceholder: c.text3,
      colorDanger: c.red,
    },
    rules: { ".Input": { border: `1px solid ${c.borderStrong}`, boxShadow: "none" } }, // i18n-ok
  };
}

/** The full terms, with the numbers they were (or would be) accepted with. */
export function BillingTerms({ limit, payback }: { limit: number; payback: number }) {
  const { t } = useTranslation();
  const v = { limit: centsRound(limit), payback: Number(payback) };
  return (
    <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 8, fontSize: 13, lineHeight: 1.5, color: "var(--c-text)" }}>
      <li>{t("billing.terms.owed")}</li>
      <li>{t("billing.terms.payback", v)}</li>
      <li>{t("billing.terms.charge", v)}</li>
      <li>{t("billing.terms.limitChange", v)}</li>
      <li>{t("billing.terms.failed")}</li>
      <li>{t("billing.terms.replace")}</li>
      <li>{t("billing.terms.mistake")}</li>
    </ol>
  );
}

const overlay: React.CSSProperties = {
  position: "fixed", inset: 0, zIndex: 1100, background: "var(--c-scrim)",
  display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "40px 16px", overflowY: "auto", // i18n-ok
};
const box: React.CSSProperties = {
  background: "var(--c-surface)", color: "var(--c-text)", border: "1px solid var(--c-border)", borderRadius: 12, // i18n-ok
  width: "100%", maxWidth: 480, padding: 24, display: "flex", flexDirection: "column", gap: 16,
  fontFamily: "system-ui, -apple-system, sans-serif", // i18n-ok
};

export function BillingTermsDialog({ terms, onClose }: { terms: NonNullable<VellonBilling["terms"]>; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <div style={overlay} onClick={onClose}>
      <div style={box} role="dialog" aria-modal="true" aria-label={t("billing.termsTitle")} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontSize: 18, fontWeight: 700 }}>{t("billing.termsTitle")}</div>
        <BillingTerms limit={terms.limit} payback={terms.payback} />
        <button type="button" style={{ ...billingBtn2, alignSelf: "flex-end" }} onClick={onClose}>{t("common.close")}</button>
      </div>
    </div>
  );
}

export default function BillingCardModal({ billing, onClose }: { billing: VellonBilling; onClose: () => void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { locale } = useLocale();
  const fields = useRef<HTMLDivElement>(null);
  const stripe = useRef<Stripe | null>(null);
  const elements = useRef<StripeElements | null>(null);
  const started = useRef(false);
  // Set once Stripe has accepted the card. A failed save after that is retried
  // on its own: confirming the same form twice is an error at Stripe.
  const confirmed = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [showTerms, setShowTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const v = { limit: centsRound(billing.limit), payback: Number(billing.payback) };
  // After a decline the new card pays at once, while the admin is here to answer their bank.
  // The amount is the one on the button. If this window closes first, the hourly job does it.
  const [pays] = useState(() => (billing.failing && billing.charging && billing.owed >= 50 ? billing.owed : null));

  useEffect(() => {
    // The ref also stops StrictMode's second run from opening a second form.
    if (started.current) return;
    started.current = true;
    (async () => {
      const { data } = await invokeFunction<{ ok: boolean; reason?: string; client_secret: string; publishable_key: string }>(
        "company-billing",
        { action: "setup", terms_version: TERMS_VERSION, limit: billing.limit, payback: Number(billing.payback) },
      );
      if (!data?.ok) {
        setError(
          data?.reason === "terms_changed" ? t("billing.errTerms")
          : data?.reason === "too_many" ? t("billing.errTooMany")
          : t("common.error"),
        );
        return;
      }
      const s = await loadStripe(data.publishable_key, { locale: locale.startsWith("fr") ? "fr-CA" : "en" }).catch(() => null); // i18n-ok
      if (!s || !fields.current) {
        if (!s) setError(t("common.error"));
        return;
      }
      stripe.current = s;
      elements.current = s.elements({ clientSecret: data.client_secret, appearance: appearance(colors) });
      const el = elements.current.create("payment", {
        layout: "tabs",
        // A plain card form. Link would add its own sign-up (email, phone, name).
        wallets: { applePay: "never", googlePay: "never", link: "never" },
        terms: { card: "never" },
      });
      el.on("ready", () => setReady(true));
      el.on("loaderror", (e) => setError(e.error.message ?? t("common.error")));
      el.mount(fields.current);
    })();
    // Once per opening; theme and language are the ones it opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save() {
    if (busy || !agreed || !stripe.current || !elements.current) return;
    setBusy(true);
    setError(null);
    if (!confirmed.current) {
      const res = await stripe.current.confirmSetup({ elements: elements.current, redirect: "if_required" });
      if (res.error || res.setupIntent?.status !== "succeeded") {
        setError(res.error?.message ?? t("billing.errNotSaved"));
        setBusy(false);
        return;
      }
      confirmed.current = res.setupIntent.id;
    }
    const { data } = await invokeFunction<{ ok: boolean }>("company-billing", {
      action: "record",
      setup_intent_id: confirmed.current,
    });
    if (!data?.ok) {
      setBusy(false);
      setError(t("billing.errNotSaved"));
      return;
    }
    // Paid, declined or unclear, the page behind shows it: it reads the charge itself.
    if (pays) await payVellon(pays);
    setBusy(false);
    billingCardSaved();
    onClose();
  }

  const canSave = agreed && ready && !busy;
  return (
    <div style={overlay}>
      <div style={box} role="dialog" aria-modal="true" aria-label={pays ? t("billing.replaceTitle") : t("billing.addTitle")}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 4 }}>{pays ? t("billing.replaceTitle") : t("billing.addTitle")}</div>
          <div style={{ fontSize: 13, color: "var(--c-text-2)" }}>{pays ? t("billing.replaceHint", { amount: centsMoney(pays) }) : t("billing.addHint")}</div>
        </div>
        <div ref={fields} style={{ minHeight: ready || error ? 0 : 180 }} />
        {!ready && !error && <div style={{ fontSize: 13, color: "var(--c-text-2)" }}>{t("common.loading")}</div>}
        <div style={{ borderTop: "1px solid var(--c-border)", paddingTop: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{t("billing.agreeTitle")}</div>
          {showTerms ? (
            <BillingTerms limit={billing.limit} payback={billing.payback} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 8, fontSize: 13, lineHeight: 1.5 }}>
              <li>{t("billing.agreeOwed")}</li>
              <li>{t("billing.agreePayback", v)}</li>
              <li>{t("billing.agreeCharge", v)}</li>
              <li>{t("billing.agreeFailed")}</li>
            </ul>
          )}
          <button type="button" style={{ ...billingLink, fontSize: 13, marginTop: 10 }} onClick={() => setShowTerms((x) => !x)}>
            {showTerms ? t("billing.shortTerms") : t("billing.fullTerms")}
          </button>
        </div>
        <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 40, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
          <input type="checkbox" checked={agreed} disabled={busy} onChange={(e) => setAgreed(e.target.checked)} style={{ width: 18, height: 18, flex: "none" }} />
          {t("billing.agree")}
        </label>
        {error && <div role="alert" style={{ fontSize: 13, color: "var(--c-red)" }}>{error}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, flexWrap: "wrap" }}>
          <button type="button" style={billingBtn2} disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
          <button
            type="button"
            disabled={!canSave}
            onClick={save}
            style={canSave || busy ? billingBtn : { ...billingBtn, background: "var(--c-surface-alt)", color: "var(--c-text-2)" }}
          >
            {busy ? t("common.saving") : pays ? t("billing.savePay", { amount: centsMoney(pays) }) : t("billing.saveCard")}
          </button>
        </div>
      </div>
    </div>
  );
}
