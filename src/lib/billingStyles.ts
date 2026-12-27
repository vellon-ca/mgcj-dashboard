// Buttons shared by the Vellon billing panel, its card form and the board reminder.
import type { CSSProperties } from "react";

export const billingBtn: CSSProperties = {
  minHeight: 40, padding: "0 20px", borderRadius: 9, border: "none", background: "var(--c-brand-fill)", // i18n-ok
  color: "var(--c-on-brand)", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
};
export const billingBtn2: CSSProperties = {
  ...billingBtn, border: "1px solid var(--c-border-strong)", background: "transparent", color: "var(--c-text)", // i18n-ok
};
export const billingLink: CSSProperties = {
  background: "none", border: "none", padding: 0, color: "var(--c-brand)", font: "inherit", cursor: "pointer", textAlign: "left",
};
