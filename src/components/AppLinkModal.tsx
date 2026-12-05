import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import QRCode from "qrcode";
import { supabase } from "../lib/supabase";

/**
 * The company's own app link (go.vellon.ca/<slug>) and its QR code, one click
 * from the nav panel so a dispatcher can hand it to a caller mid-call without
 * leaving the board. With the app installed the link opens the app straight on
 * this company; without it, the go page shows the store buttons.
 *
 * The QR is plain black on white on purpose (Victor 2026-12-05) — cheap to
 * print, scans everywhere. The QR drawing, the downloads and the poster are
 * ported from vellon-dispatch-web's corporate JoinLink.tsx.
 *
 * Carries its own styles (al-*), like RefundRideModal.
 */

const GO_BASE = "https://go.vellon.ca/";

type Qr = { size: number; dark: (r: number, c: number) => boolean };

function makeQr(text: string): Qr {
  const m = QRCode.create(text, { errorCorrectionLevel: "M" }).modules;
  return { size: m.size, dark: (r, c) => !!m.get(r, c) };
}

const QUIET = 2; // modules of white border

function qrPath(qr: Qr): string {
  let d = "";
  for (let r = 0; r < qr.size; r++)
    for (let c = 0; c < qr.size; c++) if (qr.dark(r, c)) d += `M${c + QUIET} ${r + QUIET}h1v1h-1z`;
  return d;
}

function QrSvg({ qr, size, label }: { qr: Qr; size: number; label: string }) {
  const n = qr.size + QUIET * 2;
  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${n} ${n}`} shapeRendering="crispEdges" className="al-qr">
      <rect width={n} height={n} fill="#fff" />
      <path d={qrPath(qr)} fill="#000" />
    </svg>
  );
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadSvg(qr: Qr, name: string) {
  const n = qr.size + QUIET * 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${qrPath(qr)}" fill="#000"/></svg>`;
  save(new Blob([svg], { type: "image/svg+xml" }), name);
}

function downloadPng(qr: Qr, name: string) {
  const n = qr.size + QUIET * 2;
  const scale = Math.ceil(1024 / n);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = n * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  for (let r = 0; r < qr.size; r++)
    for (let c = 0; c < qr.size; c++) if (qr.dark(r, c)) ctx.fillRect((c + QUIET) * scale, (r + QUIET) * scale, scale, scale);
  canvas.toBlob((b) => b && save(b, name), "image/png");
}

// i18n-ok: CSS, not copy.
const STYLES = `
  .al-overlay { position: fixed; inset: 0; background: var(--c-scrim); display: flex; align-items: center; justify-content: center; z-index: 1100; backdrop-filter: blur(3px); }
  .al-modal { background: var(--c-surface); color: var(--c-text); border-radius: 14px; padding: 24px; width: 100%; max-width: 380px; border: 1px solid var(--c-border); max-height: 90vh; overflow-y: auto; box-shadow: 0 20px 60px var(--c-shadow); font-family: system-ui, -apple-system, sans-serif; }
  .al-title { font-size: 17px; font-weight: 700; margin-bottom: 4px; }
  .al-sub { font-size: 12.5px; line-height: 1.5; color: var(--c-text-2); margin-bottom: 16px; }
  .al-qr-wrap { display: flex; justify-content: center; margin-bottom: 14px; }
  .al-qr { border-radius: 6px; display: block; }
  .al-link-row { display: flex; gap: 8px; margin-bottom: 14px; }
  .al-link { flex: 1; min-width: 0; background: var(--c-input); border: 1px solid var(--c-border); border-radius: 8px; padding: 9px 11px; font-size: 13px; color: var(--c-text); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; user-select: all; }
  .al-btn { border-radius: 8px; padding: 9px 12px; font-size: 13px; cursor: pointer; font-family: inherit; background: transparent; color: var(--c-text); border: 1px solid var(--c-border); white-space: nowrap; }
  .al-btn:hover { border-color: var(--c-border-strong); }
  .al-btn.primary { background: var(--c-brand-fill); color: var(--c-on-brand); border: none; font-weight: 600; }
  .al-btn.primary:hover { background: var(--c-brand-fill-hover); }
  .al-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; }
  .al-actions .al-btn.wide { grid-column: 1 / -1; }
  .al-msg { font-size: 13px; color: var(--c-text-2); text-align: center; padding: 30px 0; }
  .al-error { color: var(--c-red); }
  .al-close { width: 100%; margin-top: 6px; color: var(--c-text-2); }

  .al-poster { display: none; }
  @media print {
    @page { size: letter portrait; margin: 16mm; }
    body.al-poster-print > *:not(.al-poster) { display: none !important; }
    body.al-poster-print { background: #fff !important; }
    body.al-poster-print .al-poster { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 22px; padding: 30px 24px; color: #000; background: #fff; font-family: system-ui, -apple-system, sans-serif; }
    .al-poster-title { font-size: 40px; font-weight: 700; line-height: 1.15; max-width: 620px; }
    .al-poster-sub { font-size: 22px; }
    .al-poster-link { font-family: ui-monospace, Menlo, monospace; font-size: 20px; }
    .al-poster-foot { font-size: 15px; color: #333; max-width: 520px; }
  }
`;

export default function AppLinkModal({
  companyId,
  companyName,
  onClose,
}: {
  companyId: string;
  companyName: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // undefined = loading, null = this company has no slug (so no link).
  const [slug, setSlug] = useState<string | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [poster, setPoster] = useState(false);

  useEffect(() => {
    let alive = true;
    supabase
      .from("companies")
      .select("slug")
      .eq("id", companyId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!alive) return;
        if (error) setFailed(true);
        else setSlug(data?.slug ?? null);
      });
    return () => {
      alive = false;
    };
  }, [companyId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const link = slug ? GO_BASE + slug : null;
  const qr = useMemo(() => (link ? makeQr(link) : null), [link]);
  const shown = link ? link.replace(/^https:\/\//, "") : "";
  const name = companyName ?? t("appLink.yourCompany");
  const fileBase = `app-link-${slug ?? ""}`;

  // Print the poster: hide the whole page but the poster, print, put it back.
  useEffect(() => {
    if (!poster) return;
    document.body.classList.add("al-poster-print");
    const done = () => setPoster(false);
    window.addEventListener("afterprint", done);
    const timer = setTimeout(() => window.print(), 50);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("afterprint", done);
      document.body.classList.remove("al-poster-print");
    };
  }, [poster]);

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard refused (permissions / insecure context): the link field is
         user-select: all, so it can still be copied by hand. */
    }
  }

  return (
    <>
      <style>{STYLES}</style>
      <div className="al-overlay" onClick={onClose}>
        <div className="al-modal" role="dialog" aria-modal="true" aria-labelledby="al-title" onClick={e => e.stopPropagation()}>
          <div className="al-title" id="al-title">{t("appLink.title")}</div>
          <div className="al-sub">{t("appLink.sub", { company: name })}</div>

          {failed ? (
            <div className="al-msg al-error" role="alert">{t("appLink.loadError")}</div>
          ) : slug === undefined ? (
            <div className="al-msg">{t("appLink.loading")}</div>
          ) : !qr || !link ? (
            <div className="al-msg">{t("appLink.noSlug")}</div>
          ) : (
            <>
              <div className="al-qr-wrap">
                <QrSvg qr={qr} size={200} label={t("appLink.qrLabel")} />
              </div>
              <div className="al-link-row">
                <span className="al-link" title={link}>{shown}</span>
                <button className="al-btn primary" onClick={copy}>
                  {copied ? t("appLink.copied") : t("appLink.copy")}
                </button>
              </div>
              <div className="al-actions">
                <button className="al-btn" onClick={() => downloadPng(qr, fileBase + ".png")}>{t("appLink.downloadPng")}</button>
                <button className="al-btn" onClick={() => downloadSvg(qr, fileBase + ".svg")}>{t("appLink.downloadSvg")}</button>
                <button className="al-btn wide" onClick={() => setPoster(true)}>{t("appLink.printPoster")}</button>
              </div>
            </>
          )}

          <button className="al-btn al-close" onClick={onClose}>{t("common.close")}</button>
        </div>
      </div>

      {poster && qr && link &&
        createPortal(
          <div className="al-poster" aria-hidden="true">
            <div className="al-poster-title">{t("appLink.posterTitle", { company: name })}</div>
            <div className="al-poster-sub">{t("appLink.posterSub")}</div>
            <QrSvg qr={qr} size={380} label="" />
            <div className="al-poster-link">{shown}</div>
            <div className="al-poster-foot">{t("appLink.posterFoot")}</div>
          </div>,
          document.body,
        )}
    </>
  );
}
