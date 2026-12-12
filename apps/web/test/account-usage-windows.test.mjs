import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountUsageWindows } from "../src/components/account-usage-windows.tsx";
import { i18n } from "../src/i18n/index.ts";
import { compactCountdown } from "../src/lib/time-format.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

test("quota countdowns floor to the requested units in both languages", async (t) => {
  const inputs = [
    1,
    minute - 1,
    minute,
    12 * minute,
    hour - 1,
    hour,
    5 * hour + 12 * minute,
    day - 1,
    day,
    3 * day + 5 * hour + 59 * minute,
  ];
  const labels = {
    en: [
      "<1m",
      "<1m",
      "1m",
      "12m",
      "59m",
      "1h 0m",
      "5h 12m",
      "23h 59m",
      "1d 0h",
      "3d 5h",
    ],
    "zh-CN": [
      "<1分钟",
      "<1分钟",
      "1分钟",
      "12分钟",
      "59分钟",
      "1小时0分",
      "5小时12分",
      "23小时59分",
      "1天0小时",
      "3天5小时",
    ],
  };
  const previous = i18n.language;
  try {
    for (const [locale, expected] of Object.entries(labels)) {
      await t.test(locale, async () => {
        await i18n.changeLanguage(locale);
        assert.deepEqual(inputs.map(compactCountdown), expected);
        for (const stale of [0, -1, NaN, Infinity]) {
          assert.equal(compactCountdown(stale), undefined);
        }
      });
    }
  } finally {
    await i18n.changeLanguage(previous);
  }
});

test("a quota window switches from absolute time and countdown to reset at the deadline", () => {
  const reset = new Date(2026, 11, 12, 3).getTime();
  const windows = [
    {
      id: "weekly",
      usedPercent: 34,
      windowMinutes: 10080,
      resetsAt: reset / 1000,
    },
  ];
  const render = (resetAsOf) =>
    renderToStaticMarkup(
      createElement(AccountUsageWindows, { windows, resetAsOf }),
    );

  const before = render(reset - 3 * day - 5 * hour);
  assert.match(before, /34% used/);
  assert.match(before, /Resets Dec 12, 03:00/);
  assert.match(before, /in 3d 5h/);

  for (const now of [reset, reset + minute]) {
    const after = render(now);
    assert.match(after, /Reset since observation/);
    assert.doesNotMatch(after, /34% used|<progress|<time/);
  }
});

test("labelled and credit windows name what they meter", async () => {
  const previous = i18n.language;
  try {
    await i18n.changeLanguage("en");
    const html = renderToStaticMarkup(
      createElement(AccountUsageWindows, {
        windows: [
          { id: "seven_day", usedPercent: 5, windowMinutes: 10080 },
          {
            id: "seven_day_overage_included",
            label: "Fable",
            usedPercent: 3,
            windowMinutes: 10080,
          },
          { id: "overage", usedPercent: 12 },
        ],
      }),
    );
    assert.match(html, />7-day window</);
    assert.match(html, />Fable · 7-day window</);
    assert.match(html, />Extra usage</);
  } finally {
    await i18n.changeLanguage(previous);
  }
});
