// Small localStorage helpers. All app keys use the "freshbos:" prefix; older builds used "fb:" keys,
// which are migrated on first read.

/** Read a value, migrating it from `legacyKey` (then deleting the legacy key) when the new key is empty. */
export function readStorage(key: string, legacyKey?: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const current = window.localStorage.getItem(key);
    if (current !== null || !legacyKey) return current;
    const legacy = window.localStorage.getItem(legacyKey);
    if (legacy !== null) {
      window.localStorage.setItem(key, legacy);
      window.localStorage.removeItem(legacyKey);
    }
    return legacy;
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage full or disabled (private mode): the value just isn't persisted.
  }
}

export function removeStorage(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}
