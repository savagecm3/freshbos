/**
 * Business profile and the businesses list: GET/PUT /api/business-profile, GET /api/businesses.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { businesses } from "../../db/schema";
import { ROLE_DEFINITIONS, getPrimaryBusiness } from "../services/auth-service";
import {
  getBusinessProfile,
  isValidCurrency,
  isValidTimezone,
  updateBusinessProfile,
} from "../settings-store";
import { defineOp, OpError } from "./types";

/** GET /api/business-profile: the BusinessProfile from settings, with neutral defaults. */
export const getProfile = defineOp({
  access: "session",
  run: ({ db }) => getBusinessProfile(db),
});

const optText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Partial BusinessProfile. `logoUrl` is derived and cannot be set here; unknown keys are dropped. */
export const BusinessProfileUpdateInput = z.object({
  name: optText(200),
  email: optText(254),
  phone: optText(40),
  address1: optText(200),
  address2: optText(200),
  city: optText(100),
  province: optText(100),
  postalCode: optText(20),
  country: optText(56),
  currency: optText(3),
  locale: optText(35),
  timezone: optText(64),
  taxNumber: optText(60),
});

/** PUT /api/business-profile (owners and admins). Returns the updated profile. */
export const updateProfile = defineOp({
  access: "session",
  input: BusinessProfileUpdateInput,
  run: (ctx, body) => {
    const auth = ctx.session!;
    if (auth.member.level < ROLE_DEFINITIONS.admin.level) {
      throw new OpError(403, "Only owners and admins can change the business profile");
    }
    if (body.currency && !isValidCurrency(body.currency.toUpperCase()))
      throw new OpError(400, "Unknown currency code");
    if (body.timezone && !isValidTimezone(body.timezone))
      throw new OpError(400, "Unknown timezone");
    const profile = updateBusinessProfile(ctx.db, body as Record<string, string>);
    ctx.services.recordEvent("business_profile.update", "settings-api", {
      userSourceId: auth.userSourceId,
      fields: Object.keys(body),
    });
    return profile;
  },
});

/** GET /api/businesses: the one business of this install (single tenant), named from the profile. */
export const listBusinesses = defineOp({
  access: "session",
  run: ({ db }) => {
    const biz = getPrimaryBusiness(db);
    const row = biz
      ? db.select().from(businesses).where(eq(businesses.sourceId, biz.sourceId)).get()
      : null;
    const data = row ? [{ ...row, name: getBusinessProfile(db).name || row.name }] : [];
    return { ok: true as const, data, activeBusiness: data[0] ?? null };
  },
});
