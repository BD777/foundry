import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import vm from "node:vm";

register("./bundler-resolve.mjs", import.meta.url);

const { localePreloadScript } = await import("../src/i18n/locale-preload.ts");
const { preferenceKey, resolveLocale, storedLocalePreference } =
  await import("../src/i18n/locale-preference.ts");

const hrefs = ["/assets/zh-CN-abc.js", "/assets/shared-def.js"];

/** Runs index.html's script in a page whose storage and languages are given. */
function preloaded({ stored, languages, storageThrows = false }) {
  const links = [];
  const context = {
    window: {
      localStorage: {
        getItem(key) {
          if (storageThrows) throw new Error("blocked");
          assert.equal(key, preferenceKey);
          return stored ?? null;
        },
      },
    },
    navigator: { languages },
    document: {
      createElement: () => ({}),
      head: { appendChild: (link) => links.push(link) },
    },
  };
  vm.runInNewContext(localePreloadScript(hrefs), context);
  return links;
}

const pages = [
  { languages: ["zh-CN"] },
  { languages: ["zh-TW", "en-US"] },
  { languages: ["en-US", "zh-CN"] },
  { languages: ["fr-FR", "zh-CN"] },
  { languages: ["fr-FR", "de"] },
  { languages: ["ZH-hans"] },
  { languages: [] },
  { languages: undefined },
  { stored: "en", languages: ["zh-CN"] },
  { stored: "zh-CN", languages: ["en-US"] },
  { stored: "fr", languages: ["zh-CN"] },
  { stored: "", languages: ["en"] },
  { stored: "zh-CN", languages: [], storageThrows: false },
  { languages: ["zh-CN"], storageThrows: true },
];

test("the inline script preloads the zh-CN chunk exactly when the interface starts in Chinese", () => {
  for (const page of pages) {
    const links = preloaded(page);
    assert.equal(
      links.length > 0,
      appLocale(page) === "zh-CN",
      JSON.stringify(page),
    );
    if (links.length) {
      assert.deepEqual(
        links.map((link) => [link.rel, link.href]),
        hrefs.map((href) => ["modulepreload", href]),
      );
    }
  }
});

/** The language the app starts in for such a page: i18n's own rule, run for real. */
function appLocale({ stored, languages, storageThrows }) {
  const saved = Object.getOwnPropertyDescriptors({
    window: globalThis.window,
    navigator: globalThis.navigator,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem() {
          if (storageThrows) throw new Error("blocked");
          return stored ?? null;
        },
      },
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { languages: languages ?? [] },
  });
  try {
    return resolveLocale(storedLocalePreference());
  } finally {
    Object.defineProperty(globalThis, "window", saved.window);
    Object.defineProperty(globalThis, "navigator", saved.navigator);
  }
}
