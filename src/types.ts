export interface Profile {
  id: string;
  company_id: string | null;
  name: string | null;
  phone: string | null;
  role: "passenger" | "driver" | "admin" | "dispatcher";
  avatar_url: string | null;
  is_active: boolean;
  deactivation_pending: boolean;
  deleted_at: string | null;
  created_at: string;
  /** BCP-47 tag the dispatcher last explicitly chose, so the choice follows
   *  them to another machine. Source 2 of the precedence in
   *  src/i18n/LocaleContext.tsx; NULL = never chosen. */
}

export interface Driver {
  id: string;
  vehicle_make: string | null;
  vehicle_model: string | null;
  vehicle_year: number | null;
  plate_number: string | null;
  // RESTRICTED-TIER MEMBERSHIP, normally null — not "the driver's class".
  // Matching reads `seats`; see migration 20261005010000.
  vehicle_class_id: string | null;
  seats: number | null;
  // Admin-set only: a false claim strands a wheelchair user at the curb.
  wheelchair_accessible: boolean | null;
  // Courier (mgcj-app 20261207010000): the company allows this driver
  // deliveries (admin), the driver opted in (driver only), and the generated
  // AND of the two, which is what matching reads.
  deliveries_allowed?: boolean | null;
  delivery_opt_in?: boolean | null;
  accepts_deliveries?: boolean | null;
  is_active: boolean;
  current_lat: number | null;
  current_lng: number | null;
  updated_at: string;
  profile?: Profile;
}

export interface Ride {
  id: string;
  // Human-readable reference (20260774). Frozen at insert and unique
  // platform-wide — this is what a passenger or driver quotes on the phone.
  ride_ref: string;
  // The car that did the ride, frozen at assignment (20260775). Not the
  // driver's current car_number: a car number is a reassignable slot.
  car_number_at_assignment: string | null;
  // A passenger's accessibility requirement. A hard dispatch filter, never
  // priced — see migration 20261005010000.
  requires_wheelchair: boolean | null;
  // Courier (mgcj-app 20261206030000): 'ride' | 'delivery', immutable. A
  // delivery's item and recipient are on `delivery` (ride_deliveries), loaded
  // separately by fetchRides; absent on a ride.
  service_type?: "ride" | "delivery";
  delivery_speed?: "standard" | "priority" | null;
  delivery?: import("./lib/courier").RideDelivery | null;
  // Set by scheduled-release in the final minutes before a pickup it would
  // otherwise miss, permitting a LARGER vehicle. Server-controlled.
  allow_larger_vehicle: boolean | null;
  // Frozen class name/surcharge, so a rename or delete cannot rewrite history.
  vehicle_class_name_at_booking: string | null;
  vehicle_class_surcharge_at_booking: number | null;
  status:
    | "pending"
    | "offered"
    | "assigned"
    | "driver_arriving"
    | "in_progress"
    | "completed"
    | "cancelled"
    | "scheduled";
  pickup_address: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_address: string;
  dropoff_lat: number;
  dropoff_lng: number;
  fare_estimate: number | null;
  fare_final: number | null;
  // Pre-discount fare. Written at booking and read back to seed the edit form,
  // which is why the box means the same thing whether or not an address moved.
  pre_discount_fare: number | null;
  // Passenger booking fee (mgcj-app booking-fee-design.md), tax-included.
  // Cash, once completed: includes the round-up. NULL = no fee.
  booking_fee?: number | string | null;
  // Vellon's flat fee frozen at booking (a delivery's courier fee, plus the
  // Priority fee); priority_fee is the Priority part of it. Server-owned.
  vellon_ride_fee?: number | string | null;
  priority_fee?: number | string | null;
  booking_fee_waived?: boolean | null;
  // "Change price": set by edit-ride, with the reason and the usual fare.
  fare_custom?: boolean | null;
  fare_custom_reason?: string | null;
  fare_usual?: number | string | null;
  payment_method: string;
  // Billed to a business account (payment_method 'account', mgcj-app
  // 20261114030000): the name and team are frozen at booking (050000).
  business_account_id?: string | null;
  account_name?: string | null;
  account_team_name?: string | null;
  account_billing?: string | null;
  // Set while the rider can no longer bill the account (mgcj-app 20261117010000).
  account_issue?: "not_member" | "suspended" | "card_declined" | "no_card" | null;
  booked_by_profile_id?: string | null;
  // The card that paid, frozen by capture-payment (20261023010000). NULL for
  // cash and for rides captured before it.
  card_brand?: string | null;
  card_last4?: string | null;
  card_wallet?: string | null;
  scheduled_at: string | null;
  cancelled_reason: string | null;
  // Trigger-stamped server-side on entry to driver_arriving / on a filed
  // no-show (mgcj-app 20260741). The evidence behind a no-show dispute.
  arrived_at: string | null;
  no_show_at: string | null;
  /** Courier slice 8a: a charged cancellation / no-show (card only). */
  cancellation_fee?: number | null;
  cancellation_vellon_fee?: number | null;
  cancellation_fee_at?: string | null;
  created_at: string;
  passenger_id: string;
  driver_id: string | null;
  vehicle_class_id: string | null;
  preferred_driver_id: string | null;
  declined_by: string[] | null;
  settlement_route: string | null;
  stripe_transfer_id: string | null;
  stripe_fee: number | null;
  platform_fee_percent_at_completion: number | null;
  // Direct charges (the company's own Stripe account); all null on a platform charge.
  stripe_charge_account_id: string | null;
  application_fee_cents: number | null;
  // GST/HST on Vellon's fee, inside application_fee_cents. Null = untaxed.
  application_fee_tax_cents: number | null;
  // Vellon's fee handed back to the company (vellon-ops); null = not returned.
  application_fee_returned_cents: number | null;
  application_fee_tax_returned_cents: number | null;
  stripe_processing_fee_cents: number | null;
  refund_note: string | null;
  // Synced from Stripe (stripe-webhook / capture-payment); never written here.
  payment_status: string | null;
  stripe_dispute_id: string | null;
  settlement_resolved_at: string | null;
  settlement_resolved_by: string | null;
  refunded_amount_cents: number | null;
  transfer_reversed_cents: number | null;
  refunded_at: string | null;
  refund_reason: string | null;
  refund_absorbed_by: string | null;
  passenger?: Profile;
  driver?: Driver & { profile?: Profile };
}

export interface DriverInvite {
  id: string;
  phone: string;
  name: string;
  // Drivers who ride (20261204010000): written by create_driver_invite.
  first_name: string | null;
  last_name: string | null;
  code: string;
  used: boolean;
  created_by: string | null;
  created_at: string;
  expires_at: string;
  sent_at: string | null;
  send_count: number;
}
