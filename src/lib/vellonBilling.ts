// What the company owes Vellon, and the card it is paid with (Settings -> Vellon
// billing). Reads mgcj-app's my_company_billing(), which answers admins only and
// only about their own company.
// Design: mgcj-app/.claude/notes/company-fee-collection-design.md

import { useCallback, useEffect, useState } from "react";
import { supabase } from "./supabase";
import { currencySymbol } from "./companyMoney";
import { subscribePath } from "./viewPath";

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
  /** charge_returned: money that went back to the company, so a negative amount. */
  kind: "card_charge" | "payment_received" | "charge_returned";
  at: string;
  amount: number;
  brand: string | null;
  last4: string | null;
}

export interface VellonBilling {
  /** First day the tab counts. null = switched off. */
  starts_on: string | null;
  this_month: string;
  demo: boolean;
  limit: number;
  payback: number;
  /** false = Vellon has paused charging this company. */
  charging: boolean;
  /** Everything on the tab less every payment. Below zero = a credit. */
  owed: number;
  /** An unfinished charge: being checked (open), or declined (failed). */
  charge: { state: "open" | "failed"; amount: number; tried_at: string | null } | null;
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

const SAVED = "vellon-billing-saved";
/** Tells every open panel (the board reminder, Settings) to read again: a card was
 *  saved, or a payment made. */
export function billingCardSaved() {
  window.dispatchEvent(new Event(SAVED));
}

/** Read on mount, when the tab comes back to the front, and after a card is
 *  saved. `watchPath` also re-reads on navigation: Settings stays mounted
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
    window.addEventListener(SAVED, onSaved);
    const stop = watchPath ? subscribePath(onSaved) : undefined;
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(SAVED, onSaved);
      stop?.();
    };
  }, [reload, watchPath]);

  return { data, failed, reload };
}
