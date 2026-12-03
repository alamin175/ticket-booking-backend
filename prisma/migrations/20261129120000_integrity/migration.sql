-- Last line of defence against double booking: one active booking item per seat per schedule.
CREATE UNIQUE INDEX "BookingItem_active_seat_key" ON "BookingItem" ("scheduleSeatId") WHERE "active" AND "scheduleSeatId" IS NOT NULL;
-- At most one successful payment per booking.
CREATE UNIQUE INDEX "Payment_one_success_key" ON "Payment" ("bookingId") WHERE "status" = 'SUCCESS';

ALTER TABLE "PriceTier" ADD CONSTRAINT "PriceTier_capacity_check" CHECK ("taken" >= 0 AND ("capacity" IS NULL OR "taken" <= "capacity"));
ALTER TABLE "PriceTier" ADD CONSTRAINT "PriceTier_price_check" CHECK ("price" >= 0);
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_amounts_check" CHECK ("subtotal" >= 0 AND "discount" >= 0 AND "discount" <= "subtotal" AND "total" = "subtotal" - "discount" + "fee");
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_usage_check" CHECK ("usedCount" >= 0 AND ("usageLimit" IS NULL OR "usedCount" <= "usageLimit"));
ALTER TABLE "Section" ADD CONSTRAINT "Section_owner_check" CHECK (("vehicleId" IS NULL) <> ("screenId" IS NULL));
ALTER TABLE "Schedule" ADD CONSTRAINT "Schedule_time_check" CHECK ("endsAt" > "startsAt");
ALTER TABLE "Review" ADD CONSTRAINT "Review_rating_check" CHECK ("rating" BETWEEN 1 AND 5);
