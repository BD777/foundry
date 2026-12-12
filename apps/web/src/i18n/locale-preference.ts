// Which language the interface starts in. Dependency-free: the build reads
// preferenceKey too, for the inline script that starts the zh-CN download
// before the app runs (locale-preload.ts).

export const locales = ["en", "zh-CN"] as const;
export type Locale = (typeof locales)[number];
/** A person's choice: one of the locales, or "" to follow the browser. */
export type LocalePreference = Locale | "";

export const preferenceKey = "foundry.locale";

export function isLocale(value: string | undefined | null): value is Locale {
  return locales.includes(value as Locale);
}

/** The browser's language, narrowed to one the interface is translated into. */
export function browserLocale(
  languages: readonly string[] = typeof navigator === "undefined"
    ? []
    : navigator.languages,
): Locale {
  for (const language of languages) {
    if (/^zh\b/i.test(language)) return "zh-CN";
    if (/^en\b/i.test(language)) return "en";
  }
  return "en";
}

export function resolveLocale(preference?: string | null): Locale {
  return isLocale(preference) ? preference : browserLocale();
}

/** The preference remembered in this browser, used before sign-in. */
export function storedLocalePreference(): LocalePreference {
  try {
    const stored = window.localStorage.getItem(preferenceKey);
    return isLocale(stored) ? stored : "";
  } catch {
    return "";
  }
}
