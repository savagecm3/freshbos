// Currency choices for reporting/accounting forms: the currencies already in use first,
// then every ISO 4217 code the browser knows, so any business currency can be used.

export function allCurrencyCodes(): string[] {
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    const list = intl.supportedValuesOf?.("currency");
    if (list && list.length > 0) return list;
  } catch {
    // ignore: older runtimes
  }
  return [];
}

/** `preferred` (deduplicated, in order) followed by all other ISO codes, alphabetically. */
export function currencyChoices(preferred: Array<string | null | undefined>): string[] {
  const head = Array.from(
    new Set(preferred.filter((c): c is string => Boolean(c)).map((c) => c.toUpperCase())),
  );
  const rest = allCurrencyCodes().filter((c) => !head.includes(c));
  return [...head, ...rest];
}
