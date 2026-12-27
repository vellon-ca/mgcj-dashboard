// What the company owes Vellon, and the card it is paid with (Settings -> Vellon
// billing). Reads mgcj-app's my_company_billing(), which answers admins only and
// only about their own company.
// Design: mgcj-app/.claude/notes/company-fee-collection-design.md

import { useCallback, useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { loadStripe } from "@stripe/stripe-js";
import { supabase } from "./supabase";
import { currencySymbol } from "./companyMoney";
import { subscribePath } from "./viewPath";
import { invokeFunction } from "./invokeFunction";
import { paymentLabel } from "./cardLabel";
import { fmtDate } from "../i18n/format";

export interface BillingMonth {
  month: string; // YYYY-MM-01
  total: number; // cents, like every amount here
  lines: number;
  cash: number;
  account: number;
  credits: number;
  corrections: number;
  /** Its invoice was sent, so nothing in it can change. */
  closed: boolean;
  /** Payments cover the oldest month first. */
  paid: boolean;
}

export interface BillingPayment {
  id: string;
  /** charge_returned: money that went back to the company, so a negative amount.
   *  payback: every card ride of one month that paid towards the tab, as one row. */
  kind: "card_charge" | "payment_received" | "charge_returned" | "payback";
  at: string;
  amount: number;
  brand: string | null;
  last4: string | null;
  /** payback only: YYYY-MM-01, and how many rides. */
  month: string | null;
  rides: number | null;
}

/** One ride behind a payback row. */
export interface PaybackRide {
  ride_id: string;
  ride_ref: string | null;
  at: string;
  amount: number;
  fare: number | null;
  paid_by: "card" | "account";
  service: string | null;
  account_name: string | null;
}

/** What can still be done with the card. new: not tried yet. finished, worn: only another
 *  card helps. confirm: the bank asks the admin each time, so only Pay now works. */
export type CardMode = "new" | "retry" | "finished" | "confirm" | "worn";

/** An automatic charge was declined and what was due is still not paid. */
export interface BillingFailing {
  since: string;
  /** The last of days 0, 3, 5 and 7 that is done. From 5 on it is the final warning. */
  step: number;
  card: CardMode;
  declines: number;
  declined_at: string | null;
  /** YYYY-MM-DD in the company's zone. null = no more automatic tries. */
  next_try: string | null;
}

export interface VellonBilling {
  /** First day the tab counts. null = switched off. */
  starts_on: string | null;
  this_month: string;
  demo: boolean;
  limit: number;
  payback: number;
  /** Card rides pay towards the tab now, up to `payback` percent of each fare. */
  payback_on: boolean;
  /** false = Vellon has paused charging this company. */
  charging: boolean;
  /** Everything on the tab less every payment. Below zero = a credit. */
  owed: number;
  /** An unfinished charge: being checked (open), or declined (failed). */
  charge: { state: "open" | "failed"; amount: number; tried_at: string | null } | null;
  failing: BillingFailing | null;
  card_mode: CardMode | null;
  payments: BillingPayment[];
  card: { brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null } | null;
  terms: { at: string; name: string | null; version: string; limit: number; payback: number } | null;
  months: BillingMonth[];
}

export interface BillingLine {
  id: string;
  kind: "ride" | "statement_credit" | "correction";
  at: string;
  fare: number | null;
  percent: number | null;
  fee: number;
  booking: number;
  tax: number;
  total: number;
  ride_id: string | null;
  ref: string | null;
  cash: boolean | null;
  delivery: boolean | null;
  no_booking_fee: boolean;
  account: string | null;
  reason: string | null;
}

export interface BillingMonthLines {
  count: number;
  fare: number;
  fee: number;
  booking: number;
  tax: number;
  total: number;
  lines: BillingLine[];
}

/** 1.00, −0.44. The table's columns carry no currency sign. */
export function cents(n: number): string {
  return `${n < 0 ? "\u2212" : ""}${(Math.abs(n) / 100).toFixed(2)}`;
}
export function centsMoney(n: number): string {
  return `${n < 0 ? "\u2212" : ""}${currencySymbol()}${(Math.abs(n) / 100).toFixed(2)}`;
}
/** "$200": a limit is a round number; cents appear only when there are some. */
export function centsRound(n: number): string {
  return n % 100 === 0 ? `${currencySymbol()}${n / 100}` : centsMoney(n);
}

export type PayAnswer = {
  state: "paid" | "declined" | "action" | "checking" | "cancelled" | "refused";
  amount?: number;
  reason?: string;
  intent?: string;
  client_secret?: string;
  publishable_key?: string;
};

/** Charges the card on file, with the bank's own check when it wants one. mgcj-app's
 *  company-billing never charges more than `amount`, the figure the admin saw. */
export async function payVellon(amount: number): Promise<PayAnswer | null> {
  let { data } = await invokeFunction<PayAnswer>("company-billing", { action: "pay_now", amount });
  if (data?.state === "action" && data.client_secret && data.publishable_key) {
    const { intent, client_secret } = data;
    const stripe = await loadStripe(data.publishable_key).catch(() => null);
    // Whatever happened in the bank's window, Stripe's own answer is what counts.
    await stripe?.handleNextAction({ clientSecret: client_secret }).catch(() => null);
    ({ data } = await invokeFunction<PayAnswer>("company-billing", { action: "pay_now_finish", intent }));
  }
  return data?.state ? data : null;
}

/** "Feb 4", for a plain date that is already the company's own day. */
export const dayOf = (iso: string) => fmtDate(`${iso}T12:00:00Z`, { month: "short", day: "numeric", timeZone: "UTC" });

/** The failure in words: `body` for the ride board, `hint` for the billing page. */
export function failingText(t: TFunction, b: VellonBilling, f: BillingFailing): { title: string; body: string; hint: string; final: boolean } {
  const amount = centsMoney(b.owed);
  const date = f.next_try ? dayOf(f.next_try) : "";
  const card = paymentLabel(
    { payment_method: "card", card_brand: b.card?.brand ?? null, card_last4: b.card?.last4 ?? null },
    { card: t("billing.cardWord"), cash: "", account: () => "" },
  );
  const final = f.step >= 5;
  const [body, hint] =
    f.card === "finished" ? [t("billing.failFinished", { amount }), t("billing.oweFinished")]
    : f.card === "worn" ? [t("billing.failWorn", { amount }), t("billing.oweWorn")]
    : f.card === "confirm" ? [t("billing.failConfirm", { amount }), t("billing.oweConfirm")]
    : f.card === "new" ? [t("billing.failNew", { amount }), t("billing.oweNew")]
    : !date ? [t("billing.failStopped", { amount }), t("billing.oweStopped")]
    : final ? [t("billing.failFinal", { amount, n: f.declines, date }), t("billing.oweFinal", { date })]
    : [t("billing.failRetry", { amount, card, date }), t("billing.oweRetry", { date })];
  return { title: final ? t("billing.failTitleFinal") : t("billing.failTitle"), body, hint, final };
}

/** A dispatch screen stays open and in front all day, so waiting for the tab to come back
 *  to the front would never show a decline. */
export const REFRESH_MS = 10 * 60_000;

export const BILLING_SAVED = "vellon-billing-saved";
/** Tells every open panel (the board reminder, Settings) to read again: a card was
 *  saved, or a payment made. */
export function billingCardSaved() {
  window.dispatchEvent(new Event(BILLING_SAVED));
}

/** Read on mount, every ten minutes, when the tab comes back to the front, and after a
 *  card is saved. `watchPath` also re-reads on navigation: Settings stays mounted
 *  while hidden, so returning to it would otherwise show old figures. */
export function useVellonBilling(enabled: boolean, watchPath = false) {
  const [data, setData] = useState<VellonBilling | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    if (!enabled) return;
    const { data: d, error } = await supabase.rpc("my_company_billing");
    setFailed(!!error);
    // On an error the last good figures stay: a dropped connection must not
    // turn into "no card yet".
    if (!error && d) setData(d as VellonBilling);
  }, [enabled]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the await
    void reload();
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const onSaved = () => void reload();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(BILLING_SAVED, onSaved);
    const stop = watchPath ? subscribePath(onSaved) : undefined;
    const timer = enabled ? setInterval(onSaved, REFRESH_MS) : undefined;
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(BILLING_SAVED, onSaved);
      stop?.();
    };
  }, [reload, watchPath, enabled]);

  return { data, failed, reload };
}

/** Cents each of these rides paid towards what the company owes Vellon, by ride id. Rides
 *  that paid nothing are left out; nobody but the company's staff gets any. null = could not be read. */
export async function fetchPaybacks(rideIds: string[]): Promise<Record<string, number> | null> {
  if (rideIds.length === 0) return {};
  const { data, error } = await supabase.rpc("my_company_paybacks_of", { p_rides: rideIds });
  if (error) console.error("[fetchPaybacks]", error.message);
  return error ? null : (data as Record<string, number>);
}

/** The same for the ride in a detail window. null = not known (yet). It is recorded a moment
 *  after the ride's own fee, so `feeCents` appearing reads it again. */
export function useRidePayback(rideId: string | null, feeCents: number | null | undefined): number | null {
  const [got, setGot] = useState<{ id: string; cents: number | null } | null>(null);
  useEffect(() => {
    if (!rideId) return;
    let live = true;
    const read = () => fetchPaybacks([rideId]).then((d) => live && setGot({ id: rideId, cents: d ? (d[rideId] ?? 0) : null }));
    void read();
    const again = setTimeout(read, 5000);
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, [rideId, feeCents]);
  if (!rideId) return 0;
  return got?.id === rideId ? got.cents : null;
}

/** For a dispatcher: that a payment failed, never how much. null = nothing to show. */
export function useFeeNotice(enabled: boolean): { final: boolean } | null {
  const [notice, setNotice] = useState<{ final: boolean } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const read = async () => {
      const { data, error } = await supabase.rpc("my_company_fee_notice");
      if (!error) setNotice((data as { final: boolean } | null) ?? null);
    };
    void read();
    const onVisible = () => {
      if (document.visibilityState === "visible") void read();
    };
    const timer = setInterval(read, REFRESH_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled]);
  return enabled ? notice : null;
}
