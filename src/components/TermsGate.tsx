import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocale } from "../i18n/LocaleContext";
import { intlLocale } from "../i18n/format";
import { supabase } from "../lib/supabase";
import Icon from "./Icon";

/**
 * Vellon's terms, agreed to once by each admin and dispatcher
 * (mgcj-app docs/claude/terms-agreement.md; same tables as the app).
 *
 * Asked only when the page loads or someone signs in, never in the middle of a
 * shift (Victor 2026-12-30: no bar either). Once `children` have been shown,
 * nothing here takes them away until the next load.
 *
 * Fails open: no answer in 4 s, or a save that fails, lets them in and the next
 * load asks again. Dispatch must never be locked out by this.
 */
const WAIT_MS = 4000;
const SAVE_MS = 8000;
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const SITE = "https://dispatch.vellon.ca";

type Prompt = {
  state: "agree" | "notice";
  version: string;
  effective_on: string;
  changes: Record<string, string[]>;
};

const within = <T,>(p: PromiseLike<T>, ms: number): Promise<T | null> =>
  Promise.race([
    Promise.resolve(p).catch(() => null),
    new Promise<null>((done) => setTimeout(() => done(null), ms)),
  ]);

// Private windows can refuse localStorage; then "Not now" lasts until the next load.
function snoozed(version: string) {
  try {
    return Date.now() - Number(localStorage.getItem("terms_snooze:" + version)) < SNOOZE_MS;
  } catch {
    return false;
  }
}

export default function TermsGate({ accountId, onSignOut, children }: {
  accountId: string;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  // undefined: waiting. null: nothing to show.
  const [prompt, setPrompt] = useState<Prompt | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const askedFor = useRef<string | null>(null);

  useEffect(() => {
    if (askedFor.current === accountId) return;
    askedFor.current = accountId;
    setPrompt(undefined);
    void within(supabase.rpc("my_terms_status"), WAIT_MS).then((res) => {
      if (askedFor.current !== accountId) return;
      if (res?.error) console.warn("[Terms] my_terms_status failed:", res.error.message);
      const p = res?.data as Prompt | null | undefined;
      const show = p?.state === "agree" || (p?.state === "notice" && !snoozed(p.version));
      setPrompt(show && p ? p : null);
    });
  }, [accountId]);

  if (prompt === null) return <>{children}</>;

  const page = {
    minHeight: "100vh", boxSizing: "border-box", padding: 24, background: "var(--c-bg)", color: "var(--c-text)",
    display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Inter', system-ui, sans-serif", // i18n-ok
  } as const;
  if (prompt === undefined) return <div style={{ ...page, color: "var(--c-text-2)" }}>{t("common.loading")}</div>;

  const canWait = prompt.state === "notice";
  const changes = prompt.changes?.[locale] ?? prompt.changes?.en ?? [];
  // A calendar day, the same everywhere: no company's zone applies.
  const date = new Date(`${prompt.effective_on}T12:00:00Z`).toLocaleDateString(
    intlLocale(),
    { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" },
  );
  const [title, body] = canWait
    ? [t("terms.changingTitle"), t("terms.changingBody", { date })]
    : changes.length > 0
      ? [t("terms.changedTitle"), t("terms.changedBody", { date })]
      : [t("terms.title"), t("terms.body")];
  const points = changes.length > 0 ? changes : [t("terms.ruleData"), t("terms.ruleSignIn"), t("terms.ruleTexts")];

  async function agree() {
    if (busy || !prompt) return;
    setBusy(true);
    const res = await within(
      supabase.rpc("agree_to_terms", {
        p_version: prompt.version, p_us: false, p_locale: locale, p_platform: "web", p_app_version: null,
      }),
      SAVE_MS,
    );
    if (res?.error) console.warn("[Terms] agree_to_terms failed:", res.error.message);
    setPrompt(null);
  }

  function notNow() {
    try {
      localStorage.setItem("terms_snooze:" + prompt!.version, String(Date.now()));
    } catch {
      // See snoozed().
    }
    setPrompt(null);
  }

  const quiet = {
    background: "none", border: "none", color: "var(--c-text-2)", font: "inherit", fontSize: 13,
    padding: 8, cursor: "pointer",
  } as const;

  return (
    <main style={page}>
      <div style={{
        width: "100%", maxWidth: 440, boxSizing: "border-box", background: "var(--c-surface)", borderRadius: 20,
        border: "1px solid var(--c-border)", boxShadow: "0 24px 64px var(--c-shadow)", padding: "36px 36px 24px",
        display: "flex", flexDirection: "column", gap: 16,
      }}>
        <div style={{ fontFamily: "'Rajdhani', system-ui, sans-serif", fontSize: 32, lineHeight: 1, fontWeight: 700, letterSpacing: "0.1em", textAlign: "center" }}>
          {/* i18n-ok */}
          VELLON
        </div>
        <h1 style={{ margin: 0, fontSize: 20, lineHeight: 1.4, fontWeight: 700, textAlign: "center" }}>{title}</h1>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, color: "var(--c-text-2)", textAlign: "center" }}>{body}</p>
        <div style={{ border: "1px solid var(--c-border)", borderRadius: 10, padding: "0 14px" }}>
          {(["terms", "privacy"] as const).map((doc, i) => (
            <a
              key={doc}
              href={`${SITE}${locale.startsWith("fr") ? "/fr" : ""}/${doc}`}
              target="_blank"
              rel="noreferrer"
              style={{
                display: "flex", alignItems: "center", justifyContent: "space-between", height: 46, fontSize: 14,
                fontWeight: 600, color: "var(--c-text)", textDecoration: "none",
                borderTop: i ? "1px solid var(--c-border)" : "none",
              }}
            >
              {t(doc === "terms" ? "terms.termsLink" : "terms.privacyLink")}
              <Icon name="external" size={16} />
            </a>
          ))}
        </div>
        <div style={{ background: "var(--c-surface-alt)", borderRadius: 10, padding: "12px 14px" }}>
          <h2 style={{ margin: "0 0 6px", fontSize: 13, lineHeight: 1.5, fontWeight: 600 }}>
            {t(changes.length > 0 ? "terms.whatChanges" : "terms.rulesTitle")}
          </h2>
          <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4, fontSize: 13, lineHeight: 1.5, color: "var(--c-text-2)" }}>
            {points.map((p) => <li key={p}>{p}</li>)}
          </ul>
        </div>
        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--c-text-2)", textAlign: "center" }}>
          {canWait ? t("terms.fineLater", { date }) : t("terms.fine")}
        </p>
        <button
          type="button"
          onClick={() => void agree()}
          disabled={busy}
          style={{
            height: 46, border: "none", borderRadius: 10, background: "var(--c-brand-fill)", color: "var(--c-on-brand)",
            font: "inherit", fontSize: 14, fontWeight: 600, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1,
          }}
        >
          {t("terms.agree")}
        </button>
        <button type="button" onClick={canWait ? notNow : onSignOut} disabled={busy} style={quiet}>
          {canWait ? t("terms.notNow") : t("common.signOut")}
        </button>
      </div>
    </main>
  );
}
