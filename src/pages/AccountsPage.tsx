import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "../lib/supabase";
import { fmtDate, fmtTime } from "../i18n/format";
import { zonedMonthKey } from "../lib/companyZone";
import PhoneInput, { usePhoneField } from "../components/PhoneInput";
import { formatPhoneDisplay } from "../lib/phone";
import AccountStatements from "../components/AccountStatements";
import AccountRides from "../components/AccountRides";
import AccountApplication, { ApplicationLinkCard, type Application, type ApplicationSettings } from "../components/AccountApplication";
import { CloseAccountDialog, ClosedOverview } from "../components/CloseAccount";
import { companyCurrency, currencySymbol } from "../lib/companyMoney";

// Business accounts, as the TAXI COMPANY sees them (mgcj-app
// .claude/notes/business-accounts-design.md, §2). The business runs its own
// people through its manager on corporate.vellon.ca; this page hosts the
// account: admins create, rename and pause it and name its managers, and any
// staff can look someone up or add a person on the business's behalf when the
// business phones in. Teams, approvals and the join link are the manager's and
// are not editable here. Every write is a ba_* function; the tables are
// read-only to clients.

interface Account {
  id: string;
  name: string;
  // closed (mgcj-app 20261205060000): final; read-only here, statements and
  // payments still work. Only close-business-account gets an account there.
  status: "active" | "suspended" | "closed";
  created_at: string;
  closed_at: string | null;
  closed_by: string | null;
  // Under a business (mgcj-app 20261118010000): its name is the business's one
  // name (20261201020000), so a rename here renames it at every taxi company.
  business_id: string | null;
  // Phase 2a (mgcj-app 20261114030000). NULL billing_mode: no ride can be
  // billed to the account yet (validate_account_ride refuses it).
  billing_mode: "invoice" | "card" | "card_monthly" | null;
  company_monthly_limit_cents: number | null;
  manager_monthly_limit_cents: number | null;
  manager_ride_limit_cents: number | null;
  // Stage 6 (mgcj-app 20261117000000): free text printed on statements.
  payment_terms: string | null;
  // 2b (mgcj-app 20261118040000): the business's card, added by a manager in
  // the portal. NULL card_state = it works (or there is none yet).
  card_payment_method_id: string | null;
  card_state: "soft" | "hard" | "auth" | null;
  card_exp_month: number | null;
  card_exp_year: number | null;
}

/** ba_card_view (mgcj-app 20261118080000): the card and what is waiting on it. */
interface CardView {
  ok: true;
  billing_mode: string | null;
  time_zone: string;
  card?: {
    brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null;
    added_at: string | null; added_by: string | null;
  } | null;
  reason?: "no_card" | "soft" | "hard" | "budget" | "auth" | null;
  decline_code?: string | null;
  declined_at?: string | null;
  retry_at?: string | null;
  rides?: { state: string }[];
}

interface Member {
  id: string;
  status: "invited" | "requested" | "active";
  role: "rider" | "booker";
  team_id: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  pending_phone: string | null;
  pending_email: string | null;
  created_at: string;
}

interface Manager {
  id: string;
  email: string;
  /** Given on their first portal visit; null until then. */
  name: string | null;
  created_at: string;
  last_sign_in_at: string | null;
  /** When the invite email last went out; null for a manager added before invites. */
  invite_sent_at: string | null;
  /** Manages through the business's own record: not the taxi company's to remove or re-invite. */
  via_business: boolean;
}

interface Team {
  id: string;
  name: string;
}

interface Props {
  companyId: string;
  isAdmin: boolean;
  visible: boolean;
  // Pending applications, for the badge on the nav's Accounts icon.
  onPendingApplications?: (count: number) => void;
}

// The selected account's tabs (Victor, 2026-12-05): Overview shows, the
// others change. Picking another account goes back to Overview.
const TABS = ["overview", "rides", "people", "billing", "statements", "managers"] as const;
type Tab = (typeof TABS)[number];
// A closed account (business-account-close-design.md §7): read-only, so no
// People, Billing or Managers to change; its rides and statements stay.
const CLOSED_TABS: readonly Tab[] = ["overview", "rides", "statements"];

/** ba_account_usage: this month's running total and the limits in force. */
interface Usage {
  month: string;
  used_cents: number;
  monthly_limit_cents: number | null;
  ride_limit_cents: number | null;
}

/** What the list's red or amber dot is about, in words, for the Overview strip. */
interface AccountAlert {
  red: boolean;
  text: string;
}

const STATUS_DOT: Record<Member["status"], string> = {
  active: "var(--c-green)",
  requested: "var(--c-amber)",
  invited: "var(--c-blue)",
};

export default function AccountsPage({ companyId, isAdmin, visible, onPendingApplications }: Props) {
  const { t, i18n } = useTranslation();
  const fmtMoney = (cents: number) =>
    new Intl.NumberFormat(i18n.language, { style: "currency", currency: companyCurrency(), currencyDisplay: "narrowSymbol" }).format(cents / 100);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [activeCounts, setActiveCounts] = useState<Record<string, number>>({});
  const [owingCents, setOwingCents] = useState<Record<string, number>>({});
  // Per ride: the card's own state. Monthly card (mgcj-app 20261118110000): a
  // dead card (hard / auth) or an expired one blocks at once; a soft decline
  // only while a statement is still owed (a payment recorded by hand settles it).
  const cardExpired = (a: Account) =>
    a.billing_mode === "card_monthly" && !!a.card_payment_method_id && !!a.card_exp_month && !!a.card_exp_year
    && `${a.card_exp_year}-${String(a.card_exp_month).padStart(2, "0")}` < zonedMonthKey();
  // Monthly card in its expiry month: still works, but next month's charge won't.
  const cardExpiring = (a: Account) =>
    a.billing_mode === "card_monthly" && !!a.card_payment_method_id && !!a.card_exp_month && !!a.card_exp_year
    && `${a.card_exp_year}-${String(a.card_exp_month).padStart(2, "0")}` === zonedMonthKey();
  const cardDeclined = (a: Account) =>
    a.billing_mode === "card" ? !!a.card_state
    : a.billing_mode === "card_monthly"
      ? a.card_state === "hard" || a.card_state === "auth" || (a.card_state === "soft" && !!owingCents[a.id])
      : false;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [managers, setManagers] = useState<Manager[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Bumped to reload; fetches set state only once they resolve.
  const [listVersion, setListVersion] = useState(0);
  const [detailVersion, setDetailVersion] = useState(0);

  const [creating, setCreating] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [managerEmail, setManagerEmail] = useState<string | null>(null);
  // Managers whose invite was just asked for again: "Sent" in place of the link.
  const [resent, setResent] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);
  // Businesses applying through the company's link, and the link itself.
  const [applications, setApplications] = useState<Application[]>([]);
  const [appSettings, setAppSettings] = useState<ApplicationSettings | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [cardsActive, setCardsActive] = useState(false);
  const [tab, setTab] = useState<Tab>("overview");
  const [showClosed, setShowClosed] = useState(false);
  const [closing, setClosing] = useState(false);
  // Keyed by account, so another account's month never shows while this one loads.
  const [usageOf, setUsageOf] = useState<{ id: string; usage: Usage } | null>(null);
  const [usageVersion, setUsageVersion] = useState(0);
  const [upcomingOf, setUpcomingOf] = useState<{ id: string; count: number } | null>(null);
  const [companyName, setCompanyName] = useState("");

  // ── account list
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    Promise.all([
      supabase
        .from("business_accounts")
        .select(
          "id, name, status, created_at, closed_at, closed_by, business_id, billing_mode, company_monthly_limit_cents, manager_monthly_limit_cents, manager_ride_limit_cents, payment_terms, card_payment_method_id, card_state, card_exp_month, card_exp_year",
        )
        .order("name"),
      supabase.from("account_members").select("account_id").eq("status", "active"),
      supabase.rpc("ba_account_balances"),
      supabase.rpc("ba_list_applications"),
      supabase.rpc("ba_application_settings"),
      // Card billing needs the company's own Stripe account to take cards.
      supabase.from("companies").select("name, stripe_direct_card_status").eq("id", companyId).maybeSingle(),
    ]).then(([a, m, b, ap, st, co]) => {
      if (!alive) return;
      if (a.error) {
        setError(t("accounts.errLoad"));
        return;
      }
      const list = (a.data ?? []) as Account[];
      setCardsActive(co.data?.stripe_direct_card_status === "active");
      setCompanyName(co.data?.name ?? "");
      const counts: Record<string, number> = {};
      for (const r of (m.data ?? []) as { account_id: string }[]) {
        counts[r.account_id] = (counts[r.account_id] ?? 0) + 1;
      }
      const owing: Record<string, number> = {};
      for (const r of (b.data ?? []) as { account_id: string; owing_cents: number }[]) {
        owing[r.account_id] = Number(r.owing_cents);
      }
      setAccounts(list);
      const apps = (ap.data ?? []) as Application[];
      setApplications(apps);
      onPendingApplications?.(apps.filter((x) => x.status === "pending").length);
      setAppSettings((st.data as ApplicationSettings | null) ?? null);
      setActiveCounts(counts);
      setOwingCents(owing);
      setSelectedId((cur) =>
        cur && list.some((x) => x.id === cur) ? cur : (list.find((x) => x.status !== "closed")?.id ?? list[0]?.id ?? null),
      );
    });
    return () => {
      alive = false;
    };
  }, [visible, listVersion, companyId, t]);

  // ── the selected account's people, managers and teams
  useEffect(() => {
    if (!visible || !selectedId) return;
    let alive = true;
    Promise.all([
      supabase.rpc("ba_list_members", { p_account: selectedId }),
      supabase.rpc("ba_list_managers", { p_account: selectedId }),
      supabase.from("account_teams").select("id, name").eq("account_id", selectedId).order("name"),
    ]).then(([m, g, tm]) => {
      if (!alive) return;
      if (m.error || g.error || tm.error) {
        setError(t("accounts.errLoad"));
        return;
      }
      setMembers((m.data ?? []) as Member[]);
      setManagers((g.data ?? []) as Manager[]);
      setTeams((tm.data ?? []) as Team[]);
    });
    return () => {
      alive = false;
    };
  }, [visible, selectedId, detailVersion, t]);

  // ── this month's usage: the Overview, Billing and Statements tabs share it
  useEffect(() => {
    if (!visible || !selectedId) return;
    let alive = true;
    supabase.rpc("ba_account_usage", { p_account: selectedId }).then(({ data }) => {
      if (alive && data?.ok) setUsageOf({ id: selectedId, usage: data as Usage });
    });
    return () => {
      alive = false;
    };
  }, [visible, selectedId, usageVersion]);

  // ── how many of its rides are still to come, for the Overview
  useEffect(() => {
    if (!visible || !selectedId) return;
    let alive = true;
    supabase
      .from("rides")
      .select("id", { count: "exact", head: true })
      .eq("business_account_id", selectedId)
      .eq("payment_method", "account")
      .not("status", "in", "(completed,cancelled)")
      .then(({ count, error: e }) => {
        if (alive && !e) setUpcomingOf({ id: selectedId, count: count ?? 0 });
      });
    return () => {
      alive = false;
    };
  }, [visible, selectedId, detailVersion]);

  const account = accounts?.find((a) => a.id === selectedId) ?? null;
  const isClosed = account?.status === "closed";
  const openAccounts = (accounts ?? []).filter((a) => a.status !== "closed");
  const closedAccounts = (accounts ?? []).filter((a) => a.status === "closed");
  const tabs: readonly Tab[] = isClosed ? CLOSED_TABS : TABS;
  const usage = usageOf && usageOf.id === selectedId ? usageOf.usage : null;
  const upcoming = upcomingOf && upcomingOf.id === selectedId ? upcomingOf.count : null;
  // The same conditions as the list's dot, worst first. Owing money is not an
  // alert (the Owing tile shows it); a suspended account says so in the header.
  const alert: AccountAlert | null = !account || account.status !== "active" ? null
    : cardDeclined(account) ? { red: true, text: t("accounts.cardDeclinedSub", { count: activeCounts[account.id] ?? 0 }) }
    : cardExpired(account) ? { red: true, text: t("accounts.cardExpiredSub", { count: activeCounts[account.id] ?? 0 }) }
    : !account.billing_mode ? { red: false, text: isAdmin ? t("accounts.noBillingAdmin") : t("accounts.noBillingDispatcher") }
    : usesCard(account.billing_mode) && !account.card_payment_method_id ? { red: false, text: t("accounts.cardWaiting") }
    : cardExpiring(account) ? { red: false, text: t("accounts.cardExpiringSub") }
    : null;
  const pendingApps = applications.filter((a) => a.status === "pending");
  const selectedApp = applications.find((a) => a.id === selectedAppId) ?? null;
  const teamName = (id: string | null) => teams.find((x) => x.id === id)?.name ?? "—";

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    return (members ?? []).filter((m) => {
      if (!q) return true;
      const hay = [m.name, m.email, m.pending_email].filter(Boolean).join(" ").toLowerCase();
      const nums = [m.phone, m.pending_phone].filter(Boolean).join(" ").replace(/\D/g, "");
      return hay.includes(q) || (digits.length >= 3 && nums.includes(digits));
    });
  }, [members, search]);

  async function call(fn: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    setError(null);
    const { data, error: e } = await supabase.rpc(fn, args);
    if (e) {
      setError(t("accounts.errGeneric"));
      return null;
    }
    return data as Record<string, unknown>;
  }

  async function createAccount() {
    const name = (creating ?? "").trim();
    if (!name) return;
    const r = await call("ba_create_account", { p_name: name });
    if (!r) return;
    if (!r.ok) {
      setError(r.reason === "name_taken" ? t("accounts.errNameTaken") : t("accounts.errGeneric"));
      return;
    }
    setCreating(null);
    setSelectedId(r.id as string);
    setListVersion((v) => v + 1);
  }

  async function rename() {
    if (!account) return;
    const name = (renaming ?? "").trim();
    if (!name || name === account.name) {
      setRenaming(null);
      return;
    }
    const r = await call("ba_update_account", { p_account: account.id, p_name: name });
    if (!r) return;
    if (!r.ok) {
      setError(r.reason === "name_taken" ? t("accounts.errNameTaken") : t("accounts.errGeneric"));
      return;
    }
    setRenaming(null);
    setListVersion((v) => v + 1);
  }

  async function setStatus(status: Account["status"]) {
    if (!account || account.status === status) return;
    if (status === "suspended") {
      // Booked rides on it will need another way to pay (mgcj-app
      // business-accounts-design.md §14).
      const { data } = await supabase.rpc("ba_exit_impact", { p_account: account.id });
      const n = (data ?? []).length;
      const extra = n > 0 ? "\n\n" + t("accounts.suspendRides", { count: n }) : "";
      if (!window.confirm(t("accounts.confirmSuspend", { name: account.name }) + extra)) return;
    }
    const r = await call("ba_update_account", { p_account: account.id, p_status: status });
    if (r?.ok) setListVersion((v) => v + 1);
    else if (r) setError(t("accounts.errGeneric"));
  }

  async function addManager() {
    if (!account) return;
    const email = (managerEmail ?? "").trim();
    if (!email) return;
    const r = await call("ba_add_manager", { p_account: account.id, p_email: email });
    if (!r) return;
    if (!r.ok) {
      const key: Record<string, string> = {
        bad_email: "accounts.errBadEmail",
        email_unavailable: "accounts.errStaffEmail",
        already_manager: "accounts.errAlreadyManager",
      };
      setError(t(key[r.reason as string] ?? "accounts.errGeneric"));
      return;
    }
    setManagerEmail(null);
    setDetailVersion((v) => v + 1);
  }

  async function resendInvite(m: Manager) {
    const r = await call("ba_resend_manager_invite", { p_manager: m.id });
    if (!r) return;
    if (r.ok) setResent((s) => new Set(s).add(m.id));
    else if (r.reason === "too_soon") setError(t("accounts.errInviteTooSoon"));
    else if (r.reason === "signed_in") setDetailVersion((v) => v + 1);
    else setError(t("accounts.errGeneric"));
  }

  async function removeManager(m: Manager) {
    if (!window.confirm(t("accounts.confirmRemoveManager", { email: m.email }))) return;
    const r = await call("ba_remove_manager", { p_manager: m.id });
    if (r?.ok) setDetailVersion((v) => v + 1);
    else if (r) setError(t("accounts.errGeneric"));
  }

  return (
    <div className="ac-wrap">
      <style>{`
        .ac-wrap { display: flex; height: 100%; width: 100%; overflow: hidden; font-family: system-ui, -apple-system, sans-serif; }
        .ac-panel { width: 220px; background: var(--c-surface); border-right: 1px solid var(--c-border); display: flex; flex-direction: column; flex-shrink: 0; padding: 16px 0; overflow-y: auto; }
        .ac-panel-title { font-size: 10px; font-weight: 600; color: var(--c-text-2); letter-spacing: 0.09em; text-transform: uppercase; padding: 0 16px 10px; }
        .ac-acct { display: flex; flex-direction: column; gap: 2px; width: 100%; padding: 9px 16px; background: none; border: none; border-left: 2px solid transparent; text-align: left; cursor: pointer; font-family: system-ui, sans-serif; color: var(--c-text); }
        .ac-acct:hover { background: var(--c-hover); }
        .ac-acct.on { border-left-color: var(--c-brand); background: var(--c-surface-sel); }
        .ac-acct-name { font-size: 13px; font-weight: 600; }
        .ac-acct.on .ac-acct-name { color: var(--c-brand); }
        .ac-acct-sub { font-size: 11px; color: var(--c-text-2); display: flex; align-items: center; gap: 6px; }
        .ac-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
        .ac-new { margin: 12px 16px 0; padding: 8px 12px; border: 1px dashed var(--c-border-strong); border-radius: 8px; background: none; font-size: 12px; font-weight: 600; color: var(--c-brand); cursor: pointer; font-family: system-ui, sans-serif; }
        .ac-new-form { display: flex; flex-direction: column; gap: 6px; margin: 12px 16px 0; }
        .ac-content { flex: 1; overflow-y: auto; padding: 24px 32px; background: var(--c-bg); }
        .ac-head { display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 16px; margin-bottom: 18px; }
        .ac-title { font-size: 20px; font-weight: 700; color: var(--c-text); }
        .ac-sub { font-size: 13px; color: var(--c-text-2); margin-top: 4px; }
        .ac-head .ac-seg button { padding: 7px 12px; }
        .ac-tabs { display: flex; flex-wrap: wrap; border-bottom: 1px solid var(--c-border); margin: 0 0 20px; }
        .ac-tab { background: none; border: none; border-bottom: 2px solid transparent; padding: 10px 2px; margin: 0 22px -1px 0; font-size: 13px; font-weight: 600; color: var(--c-text-2); cursor: pointer; font-family: system-ui, sans-serif; display: inline-flex; align-items: center; gap: 6px; }
        .ac-tab:hover { color: var(--c-text); }
        .ac-tab.on { color: var(--c-brand); border-bottom-color: var(--c-brand); }
        .ac-tab-count { font-size: 11px; font-weight: 500; color: var(--c-text-2); }
        .ac-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
        .ac-tile { background: var(--c-surface); border: 1px solid var(--c-border-subtle); border-radius: 12px; padding: 16px 18px; text-align: left; cursor: pointer; font-family: system-ui, sans-serif; color: var(--c-text); display: flex; flex-direction: column; gap: 6px; }
        .ac-tile:hover { border-color: var(--c-border-strong); }
        .ac-tile-label { font-size: 11px; font-weight: 600; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.07em; }
        .ac-tile-big { font-size: 22px; font-weight: 700; }
        .ac-tile-mid { font-size: 15px; font-weight: 600; }
        .ac-tile-of { font-size: 13px; font-weight: 500; color: var(--c-text-2); }
        .ac-tile-go { font-size: 12px; font-weight: 600; color: var(--c-brand); margin-top: auto; padding-top: 4px; }
        .ac-alert { display: flex; align-items: center; gap: 10px; width: 100%; padding: 12px 16px; margin-bottom: 16px; background: var(--c-surface); border: 1px solid var(--c-border); border-radius: 12px; text-align: left; cursor: pointer; font-family: system-ui, sans-serif; font-size: 13px; color: var(--c-text); }
        .ac-alert:hover { border-color: var(--c-border-strong); }
        .ac-grid { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px 20px; align-items: start; }
        .ac-col { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
        .ac-card { background: var(--c-surface); border: 1px solid var(--c-border-subtle); border-radius: 12px; padding: 16px 18px; }
        .ac-card-label { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 11px; font-weight: 600; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.07em; margin-bottom: 12px; }
        .ac-ro { font-size: 11px; font-weight: 600; color: var(--c-text-2); border: 1px solid var(--c-border); border-radius: 6px; padding: 2px 7px; text-transform: none; letter-spacing: 0; }
        .ac-btn { padding: 8px 14px; border-radius: 8px; border: 1px solid var(--c-border); background: var(--c-surface); color: var(--c-text); font-size: 12px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; white-space: nowrap; }
        .ac-btn:hover { background: var(--c-hover); }
        .ac-btn-primary { background: var(--c-brand-fill); border-color: var(--c-brand-fill); color: var(--c-on-brand); }
        .ac-btn-primary:hover { background: var(--c-brand-fill-hover); }
        .ac-btn:disabled { opacity: 0.5; cursor: not-allowed; }
        .ac-btn-danger { background: var(--c-red-fill); border-color: var(--c-red-fill); color: #FFFFFF; }
        .ac-btn-danger:hover { background: var(--c-red-fill); filter: brightness(0.92); }
        .ac-btn-danger-text { color: var(--c-red); }
        .ac-close-list { list-style: none; margin: 0 0 16px; padding: 0; display: flex; flex-direction: column; gap: 10px; }
        .ac-close-list li { display: flex; gap: 10px; font-size: 13px; line-height: 1.45; }
        .ac-close-note { font-size: 12px; color: var(--c-text-2); line-height: 1.5; padding: 10px 12px; background: var(--c-surface-alt); border-radius: 8px; margin-bottom: 16px; }
        .ac-closed-rule { margin: 14px 16px 6px; border-top: 1px solid var(--c-border); }
        .ac-closed-toggle { background: none; border: none; display: flex; align-items: center; gap: 6px; cursor: pointer; font-family: system-ui, sans-serif; text-align: left; width: 100%; padding-top: 4px; }
        .ac-linkbtn { background: none; border: none; padding: 0; color: var(--c-brand); font-size: 12px; font-weight: 600; cursor: pointer; font-family: system-ui, sans-serif; text-transform: none; letter-spacing: 0; }
        .ac-linkbtn.danger { color: var(--c-red); }
        .ac-input { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--c-border); background: var(--c-input); color: var(--c-text); font-size: 13px; font-family: system-ui, sans-serif; box-sizing: border-box; }
        .ac-input:focus { outline: none; border-color: var(--c-brand); }
        .ac-row-actions { display: flex; gap: 6px; }
        .ac-table { width: 100%; border-collapse: collapse; font-size: 13px; }
        .ac-table th { text-align: left; font-size: 10px; font-weight: 600; color: var(--c-text-2); text-transform: uppercase; letter-spacing: 0.06em; padding: 8px 8px 8px 0; border-bottom: 1px solid var(--c-border-subtle); }
        .ac-table td { padding: 9px 8px 9px 0; border-bottom: 1px solid var(--c-border-subtle); color: var(--c-text); vertical-align: middle; }
        .ac-table tr:last-child td { border-bottom: none; }
        .ac-muted { color: var(--c-text-2); }
        .ac-small { font-size: 12px; color: var(--c-text-2); line-height: 1.5; }
        .ac-li { display: flex; align-items: center; gap: 10px; padding: 9px 0; border-bottom: 1px solid var(--c-border-subtle); font-size: 13px; color: var(--c-text); }
        .ac-li:last-of-type { border-bottom: none; }
        .ac-li-main { flex: 1; min-width: 0; word-break: break-all; }
        .ac-seg { display: flex; border: 1px solid var(--c-border); border-radius: 8px; overflow: hidden; }
        .ac-seg button { flex: 1; padding: 7px; background: none; border: none; font-size: 13px; color: var(--c-text-2); cursor: pointer; font-family: system-ui, sans-serif; }
        .ac-seg button.on { background: var(--c-surface-sel); box-shadow: inset 0 0 0 1.5px var(--c-brand); color: var(--c-brand); font-weight: 600; }
        .ac-seg button:disabled { cursor: default; }
        .ac-opt-list { display: flex; flex-direction: column; gap: 8px; }
        .ac-opt { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--c-border); border-radius: 10px; cursor: default; }
        .ac-opt.on { box-shadow: inset 0 0 0 1.5px var(--c-brand); background: var(--c-surface-sel); }
        .ac-cof { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 10px; background: var(--c-surface-alt); margin: 8px 0 6px; }
        .ac-cof-brand { width: 40px; height: 26px; border-radius: 5px; background: var(--c-surface); border: 1px solid var(--c-border); display: flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; flex-shrink: 0; }
        .ac-opt.off { opacity: 0.55; }
        .ac-opt input { margin: 2px 0 0; accent-color: var(--c-brand); }
        .ac-opt > span { display: flex; flex-direction: column; gap: 2px; }
        .ac-opt-title { font-size: 13px; font-weight: 600; color: var(--c-text); display: flex; align-items: center; gap: 6px; }
        .ac-limit-row { display: grid; grid-template-columns: 1fr 140px; gap: 10px; align-items: center; margin-top: 10px; font-size: 13px; color: var(--c-text); }
        .ac-money { display: flex; align-items: center; gap: 4px; border: 1px solid var(--c-border); border-radius: 8px; padding: 6px 10px; background: var(--c-input); }
        .ac-money span { color: var(--c-text-2); font-size: 13px; }
        .ac-money input { border: 0; outline: 0; background: transparent; color: var(--c-text); font-size: 13px; width: 100%; font-family: system-ui, sans-serif; }
        .ac-money:focus-within { border-color: var(--c-brand); }
        .ac-kv { display: flex; justify-content: space-between; font-size: 13px; color: var(--c-text); padding: 4px 0; }
        .ac-bar { height: 8px; border-radius: 4px; background: var(--c-surface-alt, var(--c-hover)); overflow: hidden; margin: 8px 0 6px; }
        .ac-bar div { height: 8px; background: var(--c-brand); }
        .ac-soon { border: 1px dashed var(--c-border-strong); border-radius: 12px; padding: 14px 16px; font-size: 12px; color: var(--c-text-2); line-height: 1.5; }
        .ac-error { background: var(--c-surface); border: 1px solid var(--c-border); border-radius: 10px; padding: 10px 14px; margin-bottom: 14px; font-size: 13px; color: var(--c-red); }
        .ac-empty { color: var(--c-text-2); font-size: 14px; text-align: center; padding: 60px 0; }
        /* Dialogs: shared by AddOnBehalf and the statement dialogs. */
        .ac-overlay { position: fixed; inset: 0; background: var(--c-scrim); display: flex; align-items: center; justify-content: center; z-index: 1000; backdrop-filter: blur(3px); }
        .ac-form { background: var(--c-surface); border-radius: 14px; padding: 24px; width: 100%; max-width: 420px; border: 1px solid var(--c-border); box-shadow: 0 20px 60px var(--c-shadow); font-family: system-ui, sans-serif; color: var(--c-text); }
        .ac-form-title { font-size: 17px; font-weight: 700; margin-bottom: 4px; }
        .ac-form-sub { font-size: 13px; color: var(--c-text-2); line-height: 1.5; margin-bottom: 16px; }
        .ac-field { margin-bottom: 14px; display: flex; flex-direction: column; gap: 6px; }
        .ac-label { font-size: 12px; color: var(--c-text-2); font-weight: 500; }
        .ac-result { font-size: 13px; margin-top: 12px; display: flex; gap: 8px; align-items: center; }
        .ac-count { background: var(--c-surface-sel); border-radius: 9px; padding: 0 7px; color: var(--c-text); letter-spacing: 0; margin-left: 4px; }
        .ac-applink.compact { margin: 0 16px; padding: 12px; border: 1px solid var(--c-border-subtle); border-radius: 10px; }
        .ac-applink.compact .ac-input { font-size: 11px; }
        .ac-switch { width: 34px; height: 20px; border-radius: 10px; border: none; background: var(--c-border-strong); position: relative; cursor: pointer; flex-shrink: 0; padding: 0; }
        .ac-switch::after { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--c-surface); transition: left 0.15s; }
        .ac-switch.on { background: var(--c-brand-fill); }
        .ac-switch.on::after { left: 16px; }
        .ac-switch:disabled { cursor: default; opacity: 0.7; }
        @media (max-width: 1100px) { .ac-grid { grid-template-columns: minmax(0, 1fr); } }
      `}</style>

      <div className="ac-panel">
        {pendingApps.length > 0 && (
          <>
            <div className="ac-panel-title">
              {t("accounts.app.listTitle")} <span className="ac-count">{pendingApps.length}</span>
            </div>
            {pendingApps.map((ap) => (
              <button
                key={ap.id}
                className={`ac-acct${ap.id === selectedAppId ? " on" : ""}`}
                onClick={() => setSelectedAppId(ap.id)}
              >
                <span className="ac-acct-name">{ap.business_name}</span>
                <span className="ac-acct-sub">
                  <span className="ac-dot" style={{ background: "var(--c-amber)" }} />
                  {t("accounts.app.listSub", { date: fmtDate(ap.created_at), name: ap.submitted_by_name ?? ap.submitted_by_email })}
                </span>
              </button>
            ))}
            <div style={{ height: 14 }} />
          </>
        )}
        <div className="ac-panel-title">{t("accounts.title")}</div>
        {openAccounts.map((a) => (
          <button
            key={a.id}
            className={`ac-acct${a.id === selectedId && !selectedApp ? " on" : ""}`}
            onClick={() => {
              setSelectedAppId(null);
              if (a.id !== selectedId) setTab("overview");
              setSelectedId(a.id);
              setRenaming(null);
              setManagerEmail(null);
              setSearch("");
            }}
          >
            <span className="ac-acct-name">{a.name}</span>
            <span className="ac-acct-sub">
              <span
                className="ac-dot"
                style={{
                  background:
                    a.status === "active" && (cardDeclined(a) || cardExpired(a)) ? "var(--c-red)"
                    : a.status === "active" && usesCard(a.billing_mode) && !a.card_payment_method_id ? "var(--c-amber)"
                    : a.status === "active" && cardExpiring(a) ? "var(--c-amber)"
                    : a.status === "active" && a.billing_mode && !owingCents[a.id] ? "var(--c-green)" : "var(--c-amber)",
                }}
              />
              {a.status !== "active"
                ? t("accounts.suspended")
                : cardDeclined(a)
                ? t("accounts.cardDeclinedSub", { count: activeCounts[a.id] ?? 0 })
                : cardExpired(a)
                ? t("accounts.cardExpiredSub", { count: activeCounts[a.id] ?? 0 })
                : usesCard(a.billing_mode) && !a.card_payment_method_id
                ? t("accounts.cardWaiting")
                : cardExpiring(a)
                ? t("accounts.cardExpiringSub")
                : owingCents[a.id]
                  ? t("accounts.owingSub", { amount: fmtMoney(owingCents[a.id]) })
                  : a.billing_mode
                    ? t("accounts.activePeople", { count: activeCounts[a.id] ?? 0 })
                    : t("accounts.activeNoBilling")}
            </span>
          </button>
        ))}
        {closedAccounts.length > 0 && (
          <>
            <div className="ac-closed-rule" />
            <button
              className="ac-panel-title ac-closed-toggle"
              aria-expanded={showClosed || isClosed}
              onClick={() => setShowClosed((v) => !v)}
            >
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true"
                style={{ transform: showClosed || isClosed ? "none" : "rotate(-90deg)" }}>
                <path d="M6 9l6 6 6-6" />
              </svg>
              {t("accounts.close.listTitle", { count: closedAccounts.length })}
            </button>
            {(showClosed || isClosed) &&
              closedAccounts.map((a) => (
                <button
                  key={a.id}
                  className={`ac-acct${a.id === selectedId && !selectedApp ? " on" : ""}`}
                  onClick={() => {
                    setSelectedAppId(null);
                    if (a.id !== selectedId) setTab("overview");
                    setSelectedId(a.id);
                    setRenaming(null);
                    setManagerEmail(null);
                    setSearch("");
                  }}
                >
                  <span className="ac-acct-name">{a.name}</span>
                  <span className="ac-acct-sub">
                    <span className="ac-dot" style={{ background: "var(--c-text-3)" }} />
                    {owingCents[a.id]
                      ? t("accounts.close.listSubOwing", { amount: fmtMoney(owingCents[a.id]) })
                      : t("accounts.close.listSub")}
                  </span>
                </button>
              ))}
          </>
        )}
        {isAdmin &&
          (creating === null ? (
            <button className="ac-new" onClick={() => setCreating("")}>
              {t("accounts.newAccount")}
            </button>
          ) : (
            <form
              className="ac-new-form"
              onSubmit={(e) => {
                e.preventDefault();
                createAccount();
              }}
            >
              <input
                className="ac-input"
                autoFocus
                maxLength={80}
                placeholder={t("accounts.namePlaceholder")}
                value={creating}
                onChange={(e) => setCreating(e.target.value)}
              />
              <div className="ac-row-actions">
                <button className="ac-btn ac-btn-primary" type="submit" disabled={!creating.trim()}>
                  {t("accounts.create")}
                </button>
                <button className="ac-btn" type="button" onClick={() => setCreating(null)}>
                  {t("common.cancel")}
                </button>
              </div>
            </form>
          ))}
        <div style={{ marginTop: "auto", paddingTop: 16, display: selectedApp ? "none" : undefined }}>
          <ApplicationLinkCard
            compact
            settings={appSettings}
            isAdmin={isAdmin}
            onChanged={() => setListVersion((v) => v + 1)}
          />
        </div>
      </div>

      <div className="ac-content">
        {error && <div className="ac-error">{error}</div>}
        {selectedApp ? (
          <AccountApplication
            key={selectedApp.id}
            app={selectedApp}
            isAdmin={isAdmin}
            cardsActive={cardsActive}
            settings={appSettings}
            onSettings={() => setListVersion((v) => v + 1)}
            onDecided={(accountId) => {
              setSelectedAppId(null);
              if (accountId) {
                setSelectedId(accountId);
                setTab("overview");
              }
              setListVersion((v) => v + 1);
            }}
          />
        ) : accounts === null ? (
          <div className="ac-empty">{t("common.loading")}</div>
        ) : !account ? (
          <div className="ac-empty">{isAdmin ? t("accounts.emptyAdmin") : t("accounts.emptyDispatcher")}</div>
        ) : (
          <>
            <div className="ac-head">
              <div style={{ flex: 1, minWidth: 0 }}>
                {renaming !== null ? (
                  <form
                    style={{ display: "flex", gap: 8, maxWidth: 480 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      rename();
                    }}
                  >
                    <input
                      className="ac-input"
                      autoFocus
                      maxLength={80}
                      value={renaming}
                      onChange={(e) => setRenaming(e.target.value)}
                    />
                    <button className="ac-btn ac-btn-primary" type="submit">{t("common.save")}</button>
                    <button className="ac-btn" type="button" onClick={() => setRenaming(null)}>
                      {t("common.cancel")}
                    </button>
                  </form>
                ) : (
                  <div className="ac-title">{account.name}</div>
                )}
                {renaming !== null && account.business_id && (
                  <div className="ac-small" style={{ marginTop: 6 }}>{t("accounts.renameEverywhere")}</div>
                )}
                <div className="ac-sub">
                  {t("accounts.created", { date: fmtDate(account.created_at) })}
                  {isClosed && account.closed_at && <> · {t("accounts.close.closedOn", { date: fmtDate(account.closed_at) })}</>}
                </div>
                {isClosed && <div className="ac-small" style={{ marginTop: 6 }}>{t("accounts.close.readOnly")}</div>}
                {account.status === "suspended" && (
                  <div className="ac-small" style={{ marginTop: 6, color: "var(--c-red)" }}>{t("accounts.suspendNote")}</div>
                )}
              </div>
              {renaming === null && !isClosed && (
                <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                  <div className="ac-seg" role="group" aria-label={t("accounts.statusTitle")}>
                    <button
                      className={account.status === "active" ? "on" : ""}
                      disabled={!isAdmin}
                      onClick={() => setStatus("active")}
                    >
                      {t("accounts.active")}
                    </button>
                    <button
                      className={account.status === "suspended" ? "on" : ""}
                      disabled={!isAdmin}
                      onClick={() => setStatus("suspended")}
                    >
                      {t("accounts.suspended")}
                    </button>
                  </div>
                  {isAdmin && (
                    <button className="ac-btn" onClick={() => setRenaming(account.name)}>
                      {t("accounts.rename")}
                    </button>
                  )}
                  {isAdmin && (
                    <button className="ac-btn ac-btn-danger-text" onClick={() => setClosing(true)}>
                      {t("accounts.close.button")}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="ac-tabs" role="tablist" aria-label={account.name}>
              {tabs.map((k) => (
                <button
                  key={k}
                  role="tab"
                  aria-selected={tab === k}
                  className={`ac-tab${tab === k ? " on" : ""}`}
                  onClick={() => setTab(k)}
                >
                  {t(`accounts.tab.${k}`)}
                  {k === "people" && members && <span className="ac-tab-count">{members.filter((m) => m.status === "active").length}</span>}
                  {k === "managers" && <span className="ac-tab-count">{managers.length}</span>}
                  {k === "billing" && alert && (
                    <span className="ac-dot" style={{ background: alert.red ? "var(--c-red)" : "var(--c-amber)" }} aria-label={t("accounts.needsAttention")} />
                  )}
                </button>
              ))}
            </div>

            {tab === "overview" && isClosed && (
              <ClosedOverview
                key={account.id}
                accountId={account.id}
                closedAt={account.closed_at ?? account.created_at}
                closedBy={account.closed_by}
                owingCents={owingCents[account.id] ?? 0}
                onOpenStatements={() => setTab("statements")}
                onOpenRides={() => setTab("rides")}
              />
            )}

            {tab === "overview" && !isClosed && (
              <AccountOverview
                account={account}
                alert={alert}
                usage={usage}
                upcoming={upcoming}
                owingCents={owingCents[account.id] ?? 0}
                members={members}
                managers={managers}
                onOpen={setTab}
              />
            )}

            {tab === "rides" && (
              <AccountRides key={account.id} accountId={account.id} accountName={account.name} companyName={companyName} />
            )}

            {tab === "people" && !isClosed && (
              <div style={{ maxWidth: 820 }}>
                <div className="ac-card">
                  <div className="ac-card-label">
                    <span>{t("accounts.people")}</span>
                    <span className="ac-ro">{t("accounts.readOnly")}</span>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                    <input
                      className="ac-input"
                      placeholder={t("accounts.searchPlaceholder")}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    <button className="ac-btn" onClick={() => setAdding(true)}>
                      {t("accounts.addOnBehalf")}
                    </button>
                  </div>
                  {members === null ? (
                    <div className="ac-small">{t("common.loading")}</div>
                  ) : shown.length === 0 ? (
                    <div className="ac-small" style={{ padding: "16px 0" }}>
                      {members.length === 0 ? t("accounts.noPeople") : t("accounts.noMatch")}
                    </div>
                  ) : (
                    <table className="ac-table">
                      <thead>
                        <tr>
                          <th>{t("accounts.colPerson")}</th>
                          <th>{t("accounts.colTeam")}</th>
                          <th>{t("accounts.colStatus")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((m) => (
                          <tr key={m.id}>
                            <td>
                              {m.status === "invited" ? (
                                <span className="ac-muted">{m.pending_phone ? formatPhoneDisplay(m.pending_phone) : m.pending_email}</span>
                              ) : (
                                <>
                                  <b>{m.name ?? "—"}</b>{" "}
                                  <span className="ac-muted">{m.phone ? formatPhoneDisplay(m.phone) : (m.email ?? "")}</span>
                                </>
                              )}
                            </td>
                            <td className="ac-muted">{teamName(m.team_id)}</td>
                            <td>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <span className="ac-dot" style={{ background: STATUS_DOT[m.status] }} />
                                {t(`accounts.status.${m.status}`)}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  <div className="ac-small" style={{ marginTop: 10 }}>{t("accounts.peopleNote")}</div>
                </div>
              </div>
            )}

            {tab === "billing" && !isClosed && (
              <BillingCard
                key={account.id}
                account={account}
                isAdmin={isAdmin}
                cardsActive={cardsActive}
                usage={usage}
                onSaved={() => {
                  setListVersion((v) => v + 1);
                  setUsageVersion((v) => v + 1);
                }}
              />
            )}

            {closing && (
              <CloseAccountDialog
                accountId={account.id}
                accountName={account.name}
                onClose={() => setClosing(false)}
                onOpenRide={() => {
                  setClosing(false);
                  setTab("rides");
                }}
                onClosed={() => {
                  setClosing(false);
                  setTab("overview");
                  setShowClosed(true);
                  setListVersion((v) => v + 1);
                  setDetailVersion((v) => v + 1);
                }}
              />
            )}

            {tab === "statements" && (
              <div style={{ maxWidth: 820 }}>
                {account.billing_mode ? (
                  <AccountStatements
                    key={account.id}
                    accountId={account.id}
                    isAdmin={isAdmin}
                    usage={isClosed ? null : usage}
                    closed={isClosed}
                    onChanged={() => setListVersion((v) => v + 1)}
                  />
                ) : (
                  <div className="ac-card">
                    <div className="ac-small">{isAdmin ? t("accounts.noBillingAdmin") : t("accounts.noBillingDispatcher")}</div>
                  </div>
                )}
              </div>
            )}

            {tab === "managers" && !isClosed && (
              <div style={{ maxWidth: 640 }}>
                <div className="ac-card">
                  <div className="ac-card-label">
                    <span>{t("accounts.managers")}</span>
                    {isAdmin && managerEmail === null && (
                      <button className="ac-linkbtn" onClick={() => setManagerEmail("")}>
                        {t("accounts.addManager")}
                      </button>
                    )}
                  </div>
                  {managerEmail !== null && (
                    <form
                      style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        addManager();
                      }}
                    >
                      <input
                        className="ac-input"
                        type="email"
                        autoFocus
                        placeholder={t("accounts.managerPlaceholder")}
                        value={managerEmail}
                        onChange={(e) => setManagerEmail(e.target.value)}
                      />
                      <div className="ac-row-actions">
                        <button className="ac-btn ac-btn-primary" type="submit" disabled={!managerEmail.trim()}>
                          {t("accounts.add")}
                        </button>
                        <button className="ac-btn" type="button" onClick={() => setManagerEmail(null)}>
                          {t("common.cancel")}
                        </button>
                      </div>
                    </form>
                  )}
                  {managers.length === 0 ? (
                    <div className="ac-small">{t("accounts.noManagers")}</div>
                  ) : (
                    managers.map((m) => (
                      <div key={m.id} className="ac-li">
                        <div className="ac-li-main">
                          {m.name ? (
                            <>
                              <b>{m.name}</b> <span className="ac-small">{m.email}</span>
                            </>
                          ) : (
                            <b>{m.email}</b>
                          )}
                          <div className="ac-small">
                            {m.via_business && <>{t("accounts.viaBusiness")} · </>}
                            {m.last_sign_in_at ? (
                              t("accounts.lastSignIn", { date: fmtDate(m.last_sign_in_at) })
                            ) : (
                              <>
                                {t("accounts.neverSignedIn")}
                                {m.invite_sent_at && ` · ${t("accounts.inviteSent", { date: fmtDate(m.invite_sent_at) })}`}
                                {isAdmin && !m.via_business && (
                                  <>
                                    {" · "}
                                    {resent.has(m.id) ? (
                                      t("accounts.inviteResent")
                                    ) : (
                                      <button className="ac-linkbtn" onClick={() => resendInvite(m)}>
                                        {t("accounts.sendAgain")}
                                      </button>
                                    )}
                                  </>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                        {isAdmin && !m.via_business && (
                          <button className="ac-linkbtn danger" onClick={() => removeManager(m)}>
                            {t("accounts.remove")}
                          </button>
                        )}
                      </div>
                    ))
                  )}
                  <div className="ac-small" style={{ marginTop: 10 }}>{t("accounts.managersNote")}</div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {adding && account && (
        <AddOnBehalf
          accountId={account.id}
          accountName={account.name}
          teams={teams}
          onClose={() => setAdding(false)}
          onAdded={() => setDetailVersion((v) => v + 1)}
        />
      )}
    </div>
  );
}

// Overview tab: what the account looks like right now, nothing editable. Each
// tile opens the tab where it can be changed.
function AccountOverview({
  account,
  alert,
  usage,
  upcoming,
  owingCents,
  members,
  managers,
  onOpen,
}: {
  account: Account;
  alert: AccountAlert | null;
  usage: Usage | null;
  upcoming: number | null;
  owingCents: number;
  members: Member[] | null;
  managers: Manager[];
  onOpen: (tab: Tab) => void;
}) {
  const { t, i18n } = useTranslation();
  const money = (cents: number) =>
    new Intl.NumberFormat(i18n.language, { style: "currency", currency: companyCurrency(), currencyDisplay: "narrowSymbol" }).format(cents / 100);
  // account_month is a calendar date: format it as one, never through a zone.
  const monthName = usage
    ? new Intl.DateTimeFormat(i18n.language, { month: "long", timeZone: "UTC" }).format(new Date(`${usage.month}T00:00:00Z`))
    : "";
  const count = (st: Member["status"]) => (members ?? []).filter((m) => m.status === st).length;
  const usedPct =
    usage?.monthly_limit_cents ? Math.min(100, (usage.used_cents / usage.monthly_limit_cents) * 100) : 0;
  const lastIn = managers
    .filter((m) => m.last_sign_in_at)
    .sort((a, b) => (b.last_sign_in_at ?? "").localeCompare(a.last_sign_in_at ?? ""))[0];
  const neverIn = managers.filter((m) => !m.last_sign_in_at).length;
  const go = (k: Tab) => <span className="ac-tile-go">{t(`accounts.tab.${k}`)} →</span>;
  const exp = account.card_exp_month && account.card_exp_year
    ? t("accounts.cardExpires", { date: `${String(account.card_exp_month).padStart(2, "0")}/${String(account.card_exp_year).slice(-2)}` })
    : "";

  return (
    <div style={{ maxWidth: 1040 }}>
      {alert && (
        <button className="ac-alert" style={{ borderColor: alert.red ? "var(--c-red)" : "var(--c-amber)" }} onClick={() => onOpen("billing")}>
          <span className="ac-dot" style={{ background: alert.red ? "var(--c-red)" : "var(--c-amber)" }} />
          <span style={{ flex: 1 }}>{alert.text}</span>
          {go("billing")}
        </button>
      )}
      <div className="ac-tiles">
        <button className="ac-tile" onClick={() => onOpen("billing")}>
          <span className="ac-tile-label">{usage ? t("accounts.thisMonth", { month: monthName }) : t("accounts.bookedSoFar")}</span>
          <span className="ac-tile-big">
            {usage ? money(usage.used_cents) : "—"}
            {usage?.monthly_limit_cents != null && (
              <span className="ac-tile-of"> {t("accounts.ovOf", { amount: money(usage.monthly_limit_cents) })}</span>
            )}
          </span>
          {usage?.monthly_limit_cents != null && (
            <span className="ac-bar" aria-hidden="true" style={{ display: "block", margin: "2px 0" }}>
              <span style={{ display: "block", height: 8, width: `${usedPct}%`, background: "var(--c-brand)" }} />
            </span>
          )}
          {usage && (
            <span className="ac-small">
              {usage.monthly_limit_cents != null
                ? t("accounts.limitMonthly", { amount: money(usage.monthly_limit_cents) })
                : t("accounts.noMonthlyLimit")}
              {usage.ride_limit_cents != null && ` ${t("accounts.limitRide", { amount: money(usage.ride_limit_cents) })}`}
            </span>
          )}
          {go("billing")}
        </button>

        <button className="ac-tile" onClick={() => onOpen("rides")}>
          <span className="ac-tile-label">{t("accounts.rides.upcoming")}</span>
          <span className="ac-tile-big">{upcoming ?? "—"}</span>
          <span className="ac-small">{t("accounts.ovUpcomingNote")}</span>
          {go("rides")}
        </button>

        <button className="ac-tile" onClick={() => onOpen("statements")}>
          <span className="ac-tile-label">{t("accounts.owing")}</span>
          <span className="ac-tile-big" style={owingCents > 0 ? { color: "var(--c-amber-text)" } : undefined}>{money(owingCents)}</span>
          <span className="ac-small">{owingCents > 0 ? t("accounts.ovOwingNote") : t("accounts.ovNothingOwing")}</span>
          {go("statements")}
        </button>

        <button className="ac-tile" onClick={() => onOpen("people")}>
          <span className="ac-tile-label">{t("accounts.tab.people")}</span>
          <span className="ac-tile-big">
            {members ? count("active") : "—"} <span className="ac-tile-of">{t("accounts.ovActive")}</span>
          </span>
          {members && (count("invited") > 0 || count("requested") > 0) && (
            <span className="ac-small" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              {count("invited") > 0 && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span className="ac-dot" style={{ background: STATUS_DOT.invited }} />
                  {t("accounts.ovInvited", { count: count("invited") })}
                </span>
              )}
              {count("requested") > 0 && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span className="ac-dot" style={{ background: STATUS_DOT.requested }} />
                  {t("accounts.ovRequested", { count: count("requested") })}
                </span>
              )}
            </span>
          )}
          {go("people")}
        </button>

        <button className="ac-tile" onClick={() => onOpen("billing")}>
          <span className="ac-tile-label">{t("accounts.tab.billing")}</span>
          <span className="ac-tile-mid">
            {account.billing_mode === "card" ? t("accounts.billingCard")
              : account.billing_mode === "card_monthly" ? t("accounts.billingCardMonthly")
              : account.billing_mode === "invoice" ? t("accounts.billingInvoice")
              : t("accounts.ovNoBilling")}
          </span>
          {usesCard(account.billing_mode) ? (
            <span className="ac-small">
              {account.card_payment_method_id ? [t("accounts.ovCardOnFile"), exp].filter(Boolean).join(" · ") : t("accounts.cardWaiting")}
            </span>
          ) : account.billing_mode === "invoice" && account.payment_terms ? (
            <span className="ac-small">{account.payment_terms}</span>
          ) : null}
          {go("billing")}
        </button>

        <button className="ac-tile" onClick={() => onOpen("managers")}>
          <span className="ac-tile-label">{t("accounts.tab.managers")}</span>
          <span className="ac-tile-mid">
            {managers.length ? t("accounts.ovManagers", { count: managers.length }) : t("accounts.ovNoManagers")}
          </span>
          {managers.length > 0 && (
            <span className="ac-small">
              {[
                lastIn && t("accounts.ovLastIn", { name: lastIn.name ?? lastIn.email, date: fmtDate(lastIn.last_sign_in_at!) }),
                neverIn > 0 && t("accounts.ovNeverIn", { count: neverIn }),
              ].filter(Boolean).join(" · ")}
            </span>
          )}
          {go("managers")}
        </button>
      </div>
    </div>
  );
}

// The "hospital phoned in" case: one person, by phone or email, through the same
// ba_add_members the manager uses. They still get an invite and must accept.
function AddOnBehalf({
  accountId,
  accountName,
  teams,
  onClose,
  onAdded,
}: {
  accountId: string;
  accountName: string;
  teams: Team[];
  onClose: () => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation();
  const phone = usePhoneField();
  const [by, setBy] = useState<"phone" | "email">("phone");
  const [email, setEmail] = useState("");
  const [team, setTeam] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const ready = by === "phone" ? phone.valid : /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());

  async function submit() {
    setBusy(true);
    setResult(null);
    const entry = {
      ...(by === "phone" ? { phone: phone.e164 } : { email: email.trim().toLowerCase() }),
      role: "rider",
      ...(team ? { team_id: team } : {}),
    };
    const { data, error } = await supabase.rpc("ba_add_members", { p_account: accountId, p_entries: [entry] });
    setBusy(false);
    if (error || !data?.ok) {
      setResult("error");
      return;
    }
    const r = (data.results as string[])[0];
    setResult(r);
    if (r === "added") onAdded();
  }

  const RESULT_KEY: Record<string, string> = {
    added: "accounts.addAdded",
    already_member: "accounts.addAlready",
    bad_phone: "accounts.errBadPhone",
    bad_email: "accounts.errBadEmail",
  };

  return (
    <div className="ac-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ac-form">
        <div className="ac-form-title">{t("accounts.addTitle", { name: accountName })}</div>
        <div className="ac-form-sub">{t("accounts.addSub")}</div>
        <div className="ac-field">
          <div className="ac-seg">
            <button className={by === "phone" ? "on" : ""} onClick={() => setBy("phone")} type="button">
              {t("accounts.byPhone")}
            </button>
            <button className={by === "email" ? "on" : ""} onClick={() => setBy("email")} type="button">
              {t("accounts.byEmail")}
            </button>
          </div>
        </div>
        <div className="ac-field">
          {by === "phone" ? (
            <PhoneInput field={phone} variant="modal" autoFocus onEdit={() => setResult(null)} />
          ) : (
            <input
              className="ac-input"
              type="email"
              autoFocus
              placeholder={t("accounts.emailPlaceholder")}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setResult(null);
              }}
            />
          )}
        </div>
        <div className="ac-field">
          <label className="ac-label" htmlFor="ac-team">{t("accounts.colTeam")}</label>
          <select id="ac-team" className="ac-input" value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">{t("accounts.noTeam")}</option>
            {teams.map((x) => (
              <option key={x.id} value={x.id}>{x.name}</option>
            ))}
          </select>
        </div>
        {result && (
          <div className="ac-result">
            <span
              className="ac-dot"
              style={{ background: result === "added" ? "var(--c-green)" : result === "already_member" ? "var(--c-text-3)" : "var(--c-red)" }}
            />
            {t(RESULT_KEY[result] ?? "accounts.errGeneric")}
          </div>
        )}
        <div className="ac-row-actions" style={{ marginTop: 18 }}>
          <button className="ac-btn" style={{ flex: 1 }} onClick={onClose} type="button">
            {result === "added" ? t("common.close") : t("common.cancel")}
          </button>
          <button
            className="ac-btn ac-btn-primary"
            style={{ flex: 1 }}
            disabled={!ready || busy}
            onClick={submit}
            type="button"
          >
            {busy ? t("accounts.adding") : t("accounts.sendInvite")}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Billing: the mode and the taxi company's ceiling (phase 2a) ──────────────
// Admins set it (ba_set_billing); dispatchers see it. The company sets only the
// monthly ceiling; the most one ride can cost is the business's, set by its
// managers in the portal (20261201020000), who may also set a lower monthly
// limit of their own: the strictest wins (ba_check_limits). Amounts are entered in dollars and stored in cents, the
// booking fee included. The business's card (2b) needs the company's own
// Stripe account to take cards; the card itself is only ever added by a
// manager in the portal, so here it is read-only.

// The two billing modes that charge the business's card.
function usesCard(mode: string | null | undefined): boolean {
  return mode === "card" || mode === "card_monthly";
}

function centsToField(c: number | null): string {
  return c == null ? "" : (c / 100).toFixed(2);
}

/** "" -> null (no limit); a positive amount -> cents; anything else -> undefined. */
function fieldToCents(v: string): number | null | undefined {
  const s = v.replace(/[,$\s]/g, "");
  if (s === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return undefined;
  const c = Math.round(Number(s) * 100);
  return c > 0 ? c : undefined;
}

function BillingCard({
  account,
  isAdmin,
  cardsActive,
  usage,
  onSaved,
}: {
  account: Account;
  isAdmin: boolean;
  cardsActive: boolean;
  usage: Usage | null;
  onSaved: () => void;
}) {
  const { t, i18n } = useTranslation();
  const radioName = useId();
  const monthlyId = useId();
  const termsId = useId();
  const [terms, setTerms] = useState(account.payment_terms ?? "");
  const cardOffered = cardsActive || usesCard(account.billing_mode);
  // Card per ride is the default (Victor, 2026-12-01): no credit risk for the
  // company. A monthly statement paid later is offered last, with a warning.
  const [mode, setMode] = useState<"invoice" | "card" | "card_monthly">(
    account.billing_mode ?? (cardOffered ? "card" : "invoice"));
  const [monthly, setMonthly] = useState(centsToField(account.company_monthly_limit_cents));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const money = (cents: number) =>
    new Intl.NumberFormat(i18n.language, { style: "currency", currency: companyCurrency(), currencyDisplay: "narrowSymbol" }).format(cents / 100);
  // account_month is a calendar date: format it as one, never through a zone.
  const monthName = usage
    ? new Intl.DateTimeFormat(i18n.language, { month: "long", timeZone: "UTC" }).format(new Date(`${usage.month}T00:00:00Z`))
    : "";

  async function save() {
    const m = fieldToCents(monthly);
    if (m === undefined) {
      setMsg({ ok: false, text: t("accounts.errBadAmount") });
      return;
    }
    if (terms.trim().length > 120) {
      setMsg({ ok: false, text: t("accounts.errTermsLong") });
      return;
    }
    setBusy(true);
    setMsg(null);
    if (mode === "invoice" && terms.trim() !== (account.payment_terms ?? "")) {
      const tr = await supabase.rpc("ba_set_payment_terms", { p_account: account.id, p_terms: terms.trim() });
      if (tr.error || !tr.data?.ok) {
        setBusy(false);
        setMsg({ ok: false, text: tr.data?.reason === "too_long" ? t("accounts.errTermsLong") : t("accounts.errGeneric") });
        return;
      }
    }
    const { data, error } = await supabase.rpc("ba_set_billing", {
      p_account: account.id,
      p_mode: mode,
      p_monthly_cents: m,
      p_ride_cents: null,
    });
    setBusy(false);
    if (error || !data?.ok) {
      setMsg({
        ok: false,
        text: data?.reason === "bad_limit" ? t("accounts.errBadAmount")
          : data?.reason === "card_mode_unavailable" ? t("accounts.errCardMode")
          : t("accounts.errGeneric"),
      });
      return;
    }
    setMsg({ ok: true, text: t("accounts.billingSaved") });
    onSaved();
  }

  const managerLower =
    account.manager_monthly_limit_cents != null &&
    (account.company_monthly_limit_cents == null ||
      account.manager_monthly_limit_cents < account.company_monthly_limit_cents);
  const usedPct =
    usage?.monthly_limit_cents ? Math.min(100, (usage.used_cents / usage.monthly_limit_cents) * 100) : 0;

  return (
    <div className="ac-grid">
      <div className="ac-card">
        <div className="ac-card-label">
          <span>{t("accounts.billingTitle")}</span>
        </div>
        <div className="ac-opt-list" role="radiogroup" aria-label={t("accounts.billingTitle")}>
          <label className={`ac-opt${mode === "card" ? " on" : ""}${cardOffered ? "" : " off"}`}>
            <input type="radio" name={radioName} checked={mode === "card"} disabled={!isAdmin || !cardOffered} onChange={() => setMode("card")} />
            <span>
              <span className="ac-opt-title">{t("accounts.billingCard")}</span>
              <span className="ac-small">{cardOffered ? t("accounts.billingCardNote") : t("accounts.billingCardUnavailable")}</span>
            </span>
          </label>
          <label className={`ac-opt${mode === "card_monthly" ? " on" : ""}${cardOffered ? "" : " off"}`}>
            <input type="radio" name={radioName} checked={mode === "card_monthly"} disabled={!isAdmin || !cardOffered} onChange={() => setMode("card_monthly")} />
            <span>
              <span className="ac-opt-title">{t("accounts.billingCardMonthly")}</span>
              <span className="ac-small">{cardOffered ? t("accounts.billingCardMonthlyNote") : t("accounts.billingCardUnavailable")}</span>
            </span>
          </label>
          <label className={`ac-opt${mode === "invoice" ? " on" : ""}`}>
            <input type="radio" name={radioName} checked={mode === "invoice"} disabled={!isAdmin} onChange={() => setMode("invoice")} />
            <span>
              <span className="ac-opt-title">{t("accounts.billingInvoice")}</span>
              <span className="ac-small">{t("accounts.billingInvoiceNote")}</span>
            </span>
          </label>
        </div>
        {mode === "invoice" && account.billing_mode !== "invoice" && (
          <div className="ac-small" role="note" style={{ color: "var(--c-amber-text)", marginTop: 8 }}>
            {t("accounts.billingInvoiceRisk")}
          </div>
        )}
        {usesCard(account.billing_mode) && mode === account.billing_mode && <CardOnFile accountId={account.id} />}
        {account.billing_mode && mode !== account.billing_mode && (
          <div className="ac-small" style={{ marginTop: 8 }}>{t("accounts.billingSwitchNote")}</div>
        )}
        {!account.billing_mode && (
          <div className="ac-small" style={{ color: "var(--c-amber-text)", marginTop: 8 }}>
            {isAdmin ? t("accounts.noBillingAdmin") : t("accounts.noBillingDispatcher")}
          </div>
        )}

        <div className="ac-card-label" style={{ marginTop: 16, marginBottom: 2 }}>
          <span>{t("accounts.ceilingTitle")}</span>
        </div>
        <div className="ac-small">{t("accounts.ceilingNote")}</div>
        <div className="ac-limit-row">
          <label htmlFor={monthlyId}>{t("accounts.perMonth")}</label>
          <div className="ac-money">
            <span>{currencySymbol()}</span>
            <input
              id={monthlyId}
              inputMode="decimal"
              value={monthly}
              placeholder={t("accounts.noLimit")}
              disabled={!isAdmin}
              onChange={(e) => setMonthly(e.target.value)}
            />
          </div>
        </div>
        <div className="ac-small" style={{ marginTop: 8 }}>{t("accounts.perRideBusiness")}</div>
        {mode === "invoice" && <div className="ac-field" style={{ marginTop: 16, marginBottom: 0 }}>
          <label className="ac-card-label" htmlFor={termsId} style={{ marginBottom: 2 }}>
            <span>{t("accounts.termsLabel")}</span>
          </label>
          <input
            id={termsId}
            className="ac-input"
            maxLength={120}
            value={terms}
            placeholder={t("accounts.termsPlaceholder")}
            disabled={!isAdmin}
            onChange={(e) => setTerms(e.target.value)}
          />
          {/* The $500 rule is Canadian (SOR/91-45), so only a CAD company sees it. */}
          <div className="ac-small">
            {t("accounts.termsNote")}
            {companyCurrency() === "CAD" && ` ${t("accounts.termsNoteCanadaTax")}`}
          </div>
        </div>}
        {msg && (
          <div className="ac-small" style={{ marginTop: 8, color: msg.ok ? "var(--c-green)" : "var(--c-red)" }}>
            {msg.text}
          </div>
        )}
        {isAdmin && (
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
            <button className="ac-btn ac-btn-primary" disabled={busy} onClick={save}>
              {t("accounts.saveBilling")}
            </button>
          </div>
        )}
      </div>

      {usage && (
        <div className="ac-card">
          <div className="ac-card-label">
            <span>{t("accounts.thisMonth", { month: monthName })}</span>
          </div>
          <div className="ac-kv">
            <span>{t("accounts.bookedSoFar")}</span>
            <b>{money(usage.used_cents)}</b>
          </div>
          {usage.monthly_limit_cents != null && (
            <div className="ac-bar" aria-hidden="true">
              <div style={{ width: `${usedPct}%` }} />
            </div>
          )}
          <div className="ac-small">
            {usage.monthly_limit_cents != null
              ? t("accounts.limitMonthly", { amount: money(usage.monthly_limit_cents) })
              : t("accounts.noMonthlyLimit")}
            {usage.ride_limit_cents != null && ` ${t("accounts.limitRide", { amount: money(usage.ride_limit_cents) })}`}
            {managerLower && ` ${t("accounts.managerLower")}`}
          </div>
        </div>
      )}
    </div>
  );
}

// The business's card, read-only: only a manager changes it, in the portal.
const BANK_SAYS: Record<string, string> = {
  insufficient_funds: "bank_insufficient_funds",
  card_velocity_exceeded: "bank_over_limit",
  withdrawal_count_limit_exceeded: "bank_over_limit",
  expired_card: "bank_expired_card",
  lost_card: "bank_lost_card",
  stolen_card: "bank_lost_card",
};
// Card networks' own names, the same in every language.
const BRANDS: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", interac: "Interac" }; // i18n-ok

function CardOnFile({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [v, setV] = useState<CardView | null>(null);
  useEffect(() => {
    let alive = true;
    supabase.rpc("ba_card_view", { p_account: accountId }).then(({ data }) => {
      if (alive && data?.ok) setV(data as CardView);
    });
    return () => {
      alive = false;
    };
  }, [accountId]);
  if (!v) return null;
  // fmtDate / fmtTime are on the company's clock already.
  const day = (iso: string) => fmtDate(iso, { month: "short", day: "numeric" });
  const time = (iso: string) => fmtTime(iso, { hour: "numeric", minute: "2-digit" });
  if (!v.card) {
    return (
      <div className="ac-small" style={{ marginTop: 8, display: "flex", gap: 6, alignItems: "baseline" }}>
        <span className="ac-dot" style={{ background: "var(--c-amber)" }} />
        <span>{t("accounts.cardNone")}</span>
      </div>
    );
  }
  const c = v.card;
  const brand = c.brand ? BRANDS[c.brand] ?? c.brand[0].toUpperCase() + c.brand.slice(1) : t("accounts.billingCard"); // i18n-ok: a network name
  const waiting = (v.rides ?? []).filter((r) => r.state === "card_declined" || r.state === "no_card").length;
  const bank = v.decline_code && BANK_SAYS[v.decline_code] ? t(`accounts.${BANK_SAYS[v.decline_code]}`) : null;
  const fix =
    v.reason === "soft" ? (v.retry_at ? t("accounts.cardFixSoft", { time: time(v.retry_at) }) : t("accounts.cardFixSoftNow"))
    : v.reason === "hard" ? t("accounts.cardFixHard")
    : v.reason === "budget" ? t("accounts.cardFixBudget")
    : v.reason === "auth" ? t("accounts.cardFixAuth")
    : null;
  return (
    <>
      <div className="ac-cof">
        <span className="ac-cof-brand">{(c.brand ?? "card").toUpperCase().slice(0, 4)}</span>
        <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
          <b style={{ fontSize: 13 }}>
            {t("accounts.cardOnFile", { brand, last4: c.last4 ?? "" })}
            {c.exp_month && c.exp_year
              ? ` · ${t("accounts.cardExpires", { date: `${String(c.exp_month).padStart(2, "0")}/${String(c.exp_year).slice(-2)}` })}`
              : ""}
          </b>
          {c.added_at && (
            <span className="ac-small" style={{ fontSize: 11 }}>
              {t("accounts.cardAddedBy", { who: c.added_by ?? "", date: day(c.added_at) })}
            </span>
          )}
        </span>
      </div>
      {fix && (
        <div className="ac-small" style={{ fontSize: 11, display: "flex", gap: 6, alignItems: "baseline" }}>
          <span className="ac-dot" style={{ background: "var(--c-red)", flexShrink: 0 }} />
          <span>
            {v.declined_at ? t("accounts.cardDeclinedOn", { date: day(v.declined_at) }) : ""}
            {waiting > 0 ? ` ${t("accounts.cardDeclinedRides", { count: waiting })}` : ""}
            {bank ? `: ${bank}` : ""}. {fix}
          </span>
        </div>
      )}
    </>
  );
}
