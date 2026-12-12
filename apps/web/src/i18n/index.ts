import i18next, { type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";
import { resources } from "./resources";

/**
 * Interface copy for the whole web app. Every visible string lives in
 * ./locales/<locale>/<namespace>.ts and reaches components through `t`
 * (`useTranslation` in components, `i18n.t` in plain helpers).
 */

export const locales = ["en", "zh-CN"] as const;
export type Locale = (typeof locales)[number];
/** A person's choice: one of the locales, or "" to follow the browser. */
export type LocalePreference = Locale | "";

const preferenceKey = "foundry.locale";

function isLocale(value: string | undefined | null): value is Locale {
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

export const i18n = i18next.createInstance();

/**
 * The namespaces of a language the interface does not start in, read when
 * that language is first shown. English stays in the first load: it is what
 * every missing key falls back to.
 */
const lazyLocales: Record<
  Exclude<Locale, "en">,
  () => Promise<Record<string, unknown>>
> = {
  "zh-CN": () => import("./zh-CN").then((module) => module.zhCN),
};

const lazyLocaleBackend: BackendModule = {
  type: "backend",
  init() {},
  read(language, namespace, callback) {
    const load = lazyLocales[language as Exclude<Locale, "en">];
    if (!load) {
      callback(null, {});
      return;
    }
    load().then(
      (namespaces) => callback(null, namespaces[namespace] as never),
      (error: Error) => callback(error, null),
    );
  },
};

/**
 * Settles when the language the interface starts in is loaded; the page waits
 * for it before it renders, so no English shows first.
 */
export const i18nReady: Promise<unknown> = i18n
  .use(lazyLocaleBackend)
  .use(initReactI18next)
  .init({
    resources,
    partialBundledLanguages: true,
    lng: resolveLocale(
      typeof window === "undefined" ? undefined : storedLocalePreference(),
    ),
    fallbackLng: "en",
    supportedLngs: [...locales],
    defaultNS: "common",
    ns: Object.keys(resources.en),
    interpolation: { escapeValue: false },
  });

/**
 * Show the interface in the person's language: their account's choice when
 * signed in, else what this browser remembers, else the browser's language.
 */
export function applyLocalePreference(
  preference: LocalePreference | undefined,
): Promise<unknown> {
  try {
    if (preference) window.localStorage.setItem(preferenceKey, preference);
    else if (preference === "") window.localStorage.removeItem(preferenceKey);
  } catch {
    // The account keeps the choice; this browser just will not remember it.
  }
  const locale = resolveLocale(preference || storedLocalePreference());
  if (typeof document !== "undefined") document.documentElement.lang = locale;
  return i18n.language === locale
    ? Promise.resolve()
    : i18n.changeLanguage(locale);
}
