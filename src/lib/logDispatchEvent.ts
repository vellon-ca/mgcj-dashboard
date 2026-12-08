import { supabase } from "./supabase";

export type DispatchEventType =
  | "ride.created"
  | "ride.cancelled"
  | "ride.assigned"
  | "ride.reassigned"
  | "ride.scheduled_modified"
  // Emitted by the edit-ride Edge Function rather than this app, but it belongs
  // in the union: this list is the contract with the DB's CHECK constraint, and
  // the two drifting apart is what silently broke ride.flag_resolved and
  // settings.numbering_updated (see mgcj-app 20260923030000).
  | "ride.route_modified"
  | "ride.notes_added"
  | "ride.fare_changed"
  | "driver.suspended"
  | "driver.reactivated"
  | "driver.deleted"
  | "driver.removed"
  | "driver.vehicle_updated"
  | "driver.accessibility_updated"
  | "invite.created"
  | "invite.revoked"
  | "invite.sent"
  | "invite.renewed"
  | "discount.created"
  | "discount.deactivated"
  | "discount.deleted"
  | "report.reviewed"
  | "report.dismissed"
  | "report.printed"
  | "announcement.drivers"
  | "announcement.passengers"
  | "announcement.edited"
  | "announcement.ended"
  | "announcement.deleted"
  | "escalation.acknowledged"
  | "ride.flag_resolved"
  // Logged by the company-refund Edge Function, never from this app.
  | "ride.refunded"
  | "export.csv"
  | "export.pdf"
  | "invoice.printed"
  | "settings.pricing_updated"
  | "settings.contact_updated"
  | "settings.numbering_updated"
  | "driver.number_changed"
  | "driver.car_number_changed"
  | "settings.vehicle_class_created"
  | "settings.vehicle_class_updated"
  | "settings.vehicle_class_status_changed"
  | "dispatch_report.submitted"
  | "staff.created"
  | "staff.updated"
  | "staff.deactivated"
  | "staff.reactivated"
  | "settlement.resolved"
  // Courier (mgcj-app 20261207010000).
  | "settings.courier_updated"
  | "driver.deliveries_updated"
  | "delivery.pin_viewed";

export async function logDispatchEvent(params: {
  companyId: string;
  dispatcherId: string;
  eventType: DispatchEventType;
  rideId?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  const { error } = await supabase.from("dispatch_events").insert({
    company_id: params.companyId,
    dispatcher_id: params.dispatcherId,
    event_type: params.eventType,
    ride_id: params.rideId ?? null,
    details: params.details ?? {},
  });
  if (error) console.error("[logDispatchEvent]", params.eventType, error.message);
}
