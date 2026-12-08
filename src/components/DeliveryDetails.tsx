import { useState } from "react";
import { useTranslation } from "react-i18next";
import { supabase } from "../lib/supabase";
import { logDispatchEvent } from "../lib/logDispatchEvent";
import { fmtTime } from "../i18n/format";
import type { RideDelivery } from "../lib/courier";

// A delivery's details in the ride panel and the ride-detail modal (courier
// slice 4). Read from ride_deliveries (staff read policy), loaded by
// DashboardPage.fetchRides onto ride.delivery.
//
// THE PIN is sensitive (Victor, 2026-12-07): never loaded with the ride, only
// fetched through delivery_pin() when a dispatcher clicks "Show PIN", hidden
// again when this panel closes or the ride changes, and every reveal is
// logged (dispatch_events delivery.pin_viewed). Dispatch needs it to read to
// a caller until the recipient's text exists (slice 7). Callers key it by
// ride id, so another ride never inherits a revealed PIN.

interface Props {
  rideId: string;
  delivery: RideDelivery | null | undefined;
  companyId: string;
  dispatcherId: string;
  /** Open the linked return ride, when there is one. */
  onOpenRide?: (rideId: string) => void;
  /** Slice 8c: this return's card was refused; it went ahead unpaid. */
  returnUnpaid?: boolean;
}

export default function DeliveryDetails({ rideId, delivery, companyId, dispatcherId, onOpenRide, returnUnpaid }: Props) {
  const { t } = useTranslation();
  const [pin, setPin] = useState<string | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState(false);

  if (!delivery) {
    return (
      <div className="dl-box">
        <div className="dl-head">📦 {t("courier.serviceDelivery")}</div>
        <div className="dl-muted">{t("common.loading")}</div>
        <DlStyle />
      </div>
    );
  }
  const d = delivery;
  const time = (iso: string | null) => (iso ? fmtTime(iso, { hour: "numeric", minute: "2-digit" }) : "");

  async function showPin() {
    setPinBusy(true);
    setPinError(false);
    const { data, error } = await supabase.rpc("delivery_pin", { p_ride_id: rideId });
    setPinBusy(false);
    if (error || !data) {
      setPinError(true);
      return;
    }
    setPin(String(data));
    logDispatchEvent({ companyId, dispatcherId, eventType: "delivery.pin_viewed", rideId });
  }

  const proof =
    d.delivered_at
      ? d.pin_verified_at
        ? t("courier.proofPinEntered")
        : d.pin_waived_at
          ? t("courier.proofPinWaived", { time: time(d.pin_waived_at) })
          : t("courier.proofNoPin")
      : d.proof_mode === "none"
        ? t("courier.proofNoneNeeded")
        : t("courier.proofPinNeeded");

  return (
    <div className="dl-box">
      <DlStyle />
      <div className="dl-head">
        📦 {t("courier.serviceDelivery")} · {t(`courier.size.${d.item_size}`)}
      </div>
      <Row label={t("courier.item")} value={d.item_description} />
      {d.handling_notes && <Row label={t("courier.handling")} value={d.handling_notes} />}
      <Row label={t("courier.recipient")} value={`${d.recipient_name} · ${d.recipient_phone}`} />
      {d.pickup_contact_name || d.pickup_contact_phone ? (
        <Row
          label={t("courier.pickupContact")}
          value={[d.pickup_contact_name, d.pickup_contact_phone].filter(Boolean).join(" · ")}
        />
      ) : null}
      {d.picked_up_at && <Row label={t("courier.pickedUp")} value={time(d.picked_up_at)} />}
      <Row
        label={t("courier.proof")}
        value={
          d.delivered_at && d.received_by_name
            ? `${proof} · ${t("courier.receivedBy", { name: d.received_by_name })}`
            : proof
        }
      />
      {d.failure_reason && (
        <Row
          label={t("courier.failure")}
          value={
            t(`courier.failureReason.${d.failure_reason}`) +
            (d.item_refused_reason ? ` · ${t(`courier.refusedReason.${d.item_refused_reason}`)}` : "")
          }
        />
      )}
      {d.return_of_ride_id && (
        <div className="dl-row">
          <span className="dl-label">{t("courier.returnOf")}</span>
          <button type="button" className="dl-link" onClick={() => onOpenRide?.(d.return_of_ride_id!)}>
            {t("courier.openOriginal")}
          </button>
        </div>
      )}
      {returnUnpaid && <div className="dl-warn">{t("courier.returnUnpaid")}</div>}
      {d.held_by_company_at && (
        <div className="dl-warn">{t("courier.heldByCompany", { time: time(d.held_by_company_at) })}</div>
      )}
      {d.return_ride_id && (
        <div className="dl-row">
          <span className="dl-label">{t("courier.returnRide")}</span>
          <button type="button" className="dl-link" onClick={() => onOpenRide?.(d.return_ride_id!)}>
            {t("courier.openReturn")}
          </button>
        </div>
      )}
      {d.sms_opted_out && <div className="dl-warn">{t("courier.smsOptedOut")}</div>}
      {d.proof_mode !== "none" && !d.delivered_at && (
        <div className="dl-row">
          <span className="dl-label">{t("courier.pin")}</span>
          {pin ? (
            <span className="dl-pin">
              {pin}
              <button type="button" className="dl-link" onClick={() => setPin(null)}>
                {t("courier.hidePin")}
              </button>
            </span>
          ) : (
            <button type="button" className="dl-link" disabled={pinBusy} onClick={showPin}>
              {pinError ? t("courier.pinFailed") : t("courier.showPin")}
            </button>
          )}
        </div>
      )}
      {pin && <div className="dl-muted">{t("courier.pinHint")}</div>}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="dl-row">
      <span className="dl-label">{label}</span>
      <span className="dl-value">{value}</span>
    </div>
  );
}

function DlStyle() {
  return (
    <style>{`
      .dl-box { border: 1px solid var(--c-border); border-radius: 10px; padding: 10px 12px; margin: 10px 0; display: flex; flex-direction: column; gap: 4px; }
      .dl-head { font-size: 13px; font-weight: 600; color: var(--c-text); margin-bottom: 2px; }
      .dl-row { display: flex; gap: 10px; font-size: 12px; align-items: baseline; }
      .dl-label { color: var(--c-text-2); min-width: 92px; }
      .dl-value { color: var(--c-text); word-break: break-word; }
      .dl-link { background: none; border: 0; padding: 0; color: var(--c-accent); cursor: pointer; font-size: 12px; }
      .dl-link:disabled { color: var(--c-text-2); cursor: default; }
      .dl-pin { font-family: ui-monospace, monospace; font-size: 14px; letter-spacing: 2px; color: var(--c-text); display: inline-flex; gap: 10px; align-items: baseline; }
      .dl-muted { font-size: 11px; color: var(--c-text-2); }
      .dl-warn { font-size: 11px; color: var(--c-amber-text); }
    `}</style>
  );
}
