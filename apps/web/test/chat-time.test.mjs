import assert from "node:assert/strict";
import test from "node:test";
import { i18n } from "../src/i18n/index.ts";
import {
  latestChatTime,
  chatUpdateTime,
} from "../src/features/chat/chat-time.ts";
import { compactWhen, fullWhen } from "../src/lib/time-format.ts";

test("a chat's compact time keeps its full, localized update timestamp", () => {
  for (const value of [undefined, "invalid"]) {
    const display = chatUpdateTime(value);
    assert.equal(display.label, "Time unknown");
    assert.equal(display.dateTime, undefined);
  }
  const at = new Date(2026, 8, 8, 14, 5).toISOString();
  const display = chatUpdateTime(at, new Date(2026, 8, 8, 15));
  assert.equal(display.label, "55min");
  assert.equal(display.dateTime, at);
  assert.equal(display.title, `Last updated: ${fullWhen(at)}`);
});

test("latest update uses the newest valid activity across sessions and native history", () => {
  assert.equal(
    latestChatTime([
      undefined,
      "invalid",
      "2026-09-08T06:00:00Z",
      "2026-09-07T08:00:00Z",
      "2026-09-08T07:00:00Z",
    ]),
    "2026-09-08T07:00:00.000Z",
  );
  assert.equal(latestChatTime([undefined, "invalid"]), undefined);
});

test("compact ages use elapsed time and switch to localized dates at seven days", async (t) => {
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const now = new Date(2026, 11, 11, 12).getTime();
  const cases = [
    [0, "now", "刚刚"],
    [minute - 1, "now", "刚刚"],
    [minute, "1min", "1分钟"],
    [5 * minute, "5min", "5分钟"],
    [hour - 1, "59min", "59分钟"],
    [hour, "1h", "1小时"],
    [day - 1, "23h", "23小时"],
    [day, "1d", "1天"],
    [7 * day - 1, "6d", "6天"],
    [7 * day, "12/4", "12/4"],
    [now - new Date(2025, 11, 4, 12).getTime(), "12/4/2025", "2025/12/4"],
    [-minute, "12/11", "12/11"],
  ];
  const previousLocale = i18n.language;
  try {
    for (const [locale, index] of [
      ["en", 1],
      ["zh-CN", 2],
    ]) {
      await t.test(locale, async () => {
        await i18n.changeLanguage(locale);
        for (const entry of cases) {
          const iso = new Date(now - entry[0]).toISOString();
          assert.equal(compactWhen(iso, now), entry[index], iso);
        }
        assert.equal(compactWhen(undefined, now), "");
        assert.equal(compactWhen("invalid", now), "");
      });
    }
  } finally {
    await i18n.changeLanguage(previousLocale);
  }
});
