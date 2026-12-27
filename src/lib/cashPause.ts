// Cash rides pause when the company has no working card for Vellon's fees (stage 6).
// The database decides and refuses (guard_cash_paused, error CP001); this only shows it.
// Design: mgcj-app/.claude/notes/company-fee-collection-design.md, section 13.

import { useCallback, useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { supabase } from "./supabase";
import { BILLING_SAVED, centsMoney, dayOf, REFRESH_MS, type VellonBilling } from "./vellonBilling";

export interface CompanyCash {
  paused: boolean;
  why: "no_card" | "unpaid" | null;
  since: string | null;
  /** YYYY-MM-DD in the company's zone: the day cash pauses if nothing changes. */
  pauses_on: string | null;
}

/** The error code of a cash booking refused because cash is paused. */
export const CASH_PAUSED_CODE = "CP001";

/** null = the rule does not apply, or could not be read: nothing is shown or locked. */
export function useCompanyCash(): { cash: CompanyCash | null; reload: () => void } {
  const [cash, setCash] = useState<CompanyCash | null>(null);
  const reload = useCallback(async () => {
    const { data, error } = await supabase.rpc("my_company_cash");
    if (!error) setCash((data as CompanyCash | null) ?? null);
  }, []);
  const paused = !!cash?.paused;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the await
    void reload();
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const onSaved = () => void reload();
    // Someone else may pay on another computer, so a paused screen looks more often.
    const timer = setInterval(onSaved, paused ? 30_000 : REFRESH_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(BILLING_SAVED, onSaved);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(BILLING_SAVED, onSaved);
    };
  }, [reload, paused]);
  return { cash, reload };
}

/** "If it is still not paid on Feb 8, …", or "" when no pause is coming. */
export function pauseWarning(t: TFunction, cash: CompanyCash | null): string {
  if (!cash || cash.paused || !cash.pauses_on) return "";
  return t(cash.why === "no_card" ? "billing.cashNoCardOn" : "billing.cashUnpaidOn", { date: dayOf(cash.pauses_on) });
}

export interface BoardNotice {
  title: string;
  body: string;
  red: boolean;
  /** What the admin's button does. null = no button. */
  action: "card" | "billing" | null;
}

/** What the ride board says about cash. null = nothing here; a declined payment may still
 *  have its own notice. */
export function cashNotice(
  t: TFunction, cash: CompanyCash | null, billing: VellonBilling | null, isAdmin: boolean, final: boolean,
): BoardNotice | null {
  if (!cash) return null;
  const noCard = cash.why === "no_card";
  if (cash.paused) {
    if (!isAdmin) {
      return { title: t("billing.cashPausedTitle"), red: true, action: null,
        body: t(noCard ? "billing.cashPausedDispatchCard" : "billing.cashPausedDispatch") };
    }
    if (noCard) return { title: t("billing.cashNoCardTitle"), body: t("billing.cashNoCardBody"), red: true, action: "card" };
    return { title: t("billing.cashPausedTitle"), red: true, action: "billing",
      body: billing ? t("billing.cashPausedBody", { amount: centsMoney(billing.owed) }) : t("billing.cashPausedHint") };
  }
  // The admin gets the date inside the notice about the card or the payment.
  if (isAdmin || !cash.pauses_on) return null;
  // A waiver can end weeks from now: a dispatcher hears about it when the email goes out.
  if (noCard && Date.parse(cash.pauses_on) - Date.now() > 3 * 86_400_000) return null;
  return { title: t("billing.cashMayPause", { date: dayOf(cash.pauses_on) }), red: final, action: null,
    body: t(noCard ? "billing.cashMayPauseCard" : "billing.cashMayPauseBody") };
}
