/**
 * Convert a country name (as FreshBooks and other sources store it, e.g. "Canada",
 * "United States") or an ISO code into an ISO 3166-1 alpha-2 code.
 * Returns null when the value cannot be resolved. No country is assumed.
 */
let nameToCode: Map<string, string> | undefined;

function buildNameMap(): Map<string, string> {
  const map = new Map<string, string>();
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return map;
  }
  const A = "A".charCodeAt(0);
  for (let i = 0; i < 26; i += 1) {
    for (let j = 0; j < 26; j += 1) {
      const code = String.fromCharCode(A + i) + String.fromCharCode(A + j);
      let name: string | undefined;
      try {
        name = names.of(code);
      } catch {
        name = undefined;
      }
      if (name && name !== code) map.set(name.toLowerCase(), code);
    }
  }
  // Common aliases that differ from the CLDR English display name.
  const aliases: Record<string, string> = {
    usa: "US",
    "united states of america": "US",
    uk: "GB",
    "great britain": "GB",
    england: "GB",
  };
  for (const [alias, code] of Object.entries(aliases)) map.set(alias, code);
  return map;
}

export function countryToCode(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  nameToCode ??= buildNameMap();
  return nameToCode.get(trimmed.toLowerCase()) ?? null;
}

/**
 * Display name of a country for documents: "CA" → "Canada" (in `locale`, English by default).
 * Values that aren't ISO codes (a name typed by hand or imported) are returned as they are.
 */
export function countryDisplayName(value: string | null | undefined, locale?: string): string {
  const v = String(value ?? "").trim();
  if (!/^[A-Za-z]{2}$/.test(v)) return v;
  const code = v.toUpperCase();
  for (const loc of [locale, "en"]) {
    if (!loc) continue;
    try {
      const name = new Intl.DisplayNames([loc], { type: "region" }).of(code);
      if (name && name !== code) return name;
    } catch {
      // try the next locale
    }
  }
  return v;
}
