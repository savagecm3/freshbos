// Option lists for country / currency / timezone / locale pickers, derived from the
// browser's Intl data so no region is privileged. Defaults come from the browser.

const COUNTRY_CODES =
  "AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS " +
  "MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS " +
  "RU RW SA SB SC SD SE SG SH SI SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA " +
  "UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW";

/** Most common currency per country, used only to pre-select a sensible default. */
const COUNTRY_CURRENCY: Record<string, string> = {
  US: "USD",
  CA: "CAD",
  GB: "GBP",
  AU: "AUD",
  NZ: "NZD",
  IE: "EUR",
  DE: "EUR",
  FR: "EUR",
  ES: "EUR",
  IT: "EUR",
  NL: "EUR",
  BE: "EUR",
  AT: "EUR",
  PT: "EUR",
  FI: "EUR",
  GR: "EUR",
  LU: "EUR",
  SK: "EUR",
  SI: "EUR",
  EE: "EUR",
  LV: "EUR",
  LT: "EUR",
  MT: "EUR",
  CY: "EUR",
  HR: "EUR",
  CH: "CHF",
  SE: "SEK",
  NO: "NOK",
  DK: "DKK",
  PL: "PLN",
  CZ: "CZK",
  HU: "HUF",
  RO: "RON",
  BG: "BGN",
  JP: "JPY",
  CN: "CNY",
  HK: "HKD",
  SG: "SGD",
  IN: "INR",
  KR: "KRW",
  TW: "TWD",
  MX: "MXN",
  BR: "BRL",
  AR: "ARS",
  CL: "CLP",
  CO: "COP",
  ZA: "ZAR",
  NG: "NGN",
  KE: "KES",
  IL: "ILS",
  AE: "AED",
  SA: "SAR",
  TR: "TRY",
  PH: "PHP",
  MY: "MYR",
  TH: "THB",
  ID: "IDR",
  VN: "VND",
  PK: "PKR",
  EG: "EGP",
};

const FALLBACK_CURRENCIES = [
  "AUD",
  "BRL",
  "CAD",
  "CHF",
  "CNY",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "INR",
  "JPY",
  "MXN",
  "NOK",
  "NZD",
  "SEK",
  "SGD",
  "USD",
  "ZAR",
];

type IntlWithSupported = typeof Intl & { supportedValuesOf?: (key: string) => string[] };

function supported(key: string): string[] {
  try {
    return (Intl as IntlWithSupported).supportedValuesOf?.(key) ?? [];
  } catch {
    return [];
  }
}

export type Option = { value: string; label: string };

export function countryOptions(displayLocale?: string): Option[] {
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(displayLocale ? [displayLocale] : undefined, { type: "region" });
  } catch {
    names = null;
  }
  return COUNTRY_CODES.split(" ")
    .map((code) => ({ value: code, label: names?.of(code) ?? code }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function currencyOptions(displayLocale?: string): Option[] {
  const codes = supported("currency");
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(displayLocale ? [displayLocale] : undefined, {
      type: "currency",
    });
  } catch {
    names = null;
  }
  return (codes.length ? codes : FALLBACK_CURRENCIES).map((code) => ({
    value: code,
    label: `${code} — ${names?.of(code) ?? code}`,
  }));
}

export function timezoneOptions(): Option[] {
  const zones = supported("timeZone");
  const list = zones.length ? zones : ["UTC"];
  const browser = browserTimezoneOrUtc();
  if (!list.includes(browser)) list.unshift(browser);
  return list.map((z) => ({ value: z, label: z.replaceAll("_", " ") }));
}

function browserTimezoneOrUtc(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function browserLocale(): string {
  if (typeof navigator !== "undefined" && navigator.language) return navigator.language;
  return "en";
}

/** Region from the browser locale ("fr-CA" → "CA"), or "" when unknown. */
export function browserCountry(): string {
  try {
    const region = new Intl.Locale(browserLocale()).maximize().region;
    return region && COUNTRY_CODES.includes(region) ? region : "";
  } catch {
    return "";
  }
}

export function defaultCurrencyForCountry(country: string): string {
  return COUNTRY_CURRENCY[country] ?? "";
}

/** Common locales for number/date formatting, plus the browser's own. */
export function localeOptions(): Option[] {
  const base = [
    "en-US",
    "en-GB",
    "en-CA",
    "en-AU",
    "en-NZ",
    "en-IE",
    "en-IN",
    "fr-FR",
    "fr-CA",
    "de-DE",
    "es-ES",
    "es-MX",
    "it-IT",
    "nl-NL",
    "pt-PT",
    "pt-BR",
    "sv-SE",
    "nb-NO",
    "da-DK",
    "fi-FI",
    "pl-PL",
    "ja-JP",
    "zh-CN",
    "ko-KR",
  ];
  const browser = browserLocale();
  if (!base.includes(browser)) base.unshift(browser);
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(undefined, { type: "language" });
  } catch {
    names = null;
  }
  return base.map((l) => ({ value: l, label: `${names?.of(l) ?? l} (${l})` }));
}
