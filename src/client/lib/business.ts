// Client access to the configured business profile (currency, locale, timezone, identity).
import { useQuery } from "@tanstack/react-query";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import type { BusinessProfile } from "../../shared/business";
import { setFormatDefaults } from "./format";

export async function fetchBusinessProfile(): Promise<BusinessProfile> {
  const res = await fetch("/api/business-profile", { credentials: "same-origin" });
  if (!res.ok) return EMPTY_BUSINESS_PROFILE;
  const data = (await res.json()) as Partial<BusinessProfile> & { data?: Partial<BusinessProfile> };
  const p = { ...EMPTY_BUSINESS_PROFILE, ...(data.data ?? data) } as BusinessProfile;
  setFormatDefaults({ currency: p.currency, locale: p.locale });
  return p;
}

/** The configured business profile. Falls back to neutral defaults (never real data) while loading. */
export function useBusinessProfile(): BusinessProfile & { isLoading: boolean } {
  const q = useQuery({
    queryKey: ["business-profile"],
    queryFn: fetchBusinessProfile,
    staleTime: 60_000,
  });
  return { ...(q.data ?? EMPTY_BUSINESS_PROFILE), isLoading: q.isLoading };
}

/** Today's date (YYYY-MM-DD) in the business timezone. */
export function useToday(): string {
  const { timezone } = useBusinessProfile();
  return todayISO(timezone);
}
