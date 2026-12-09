#!/usr/bin/env node
// DEV-410: the chat panel's file tree on a deep synthetic workspace, and
// "Download" / "Download zip" through the real Server, Worker and Chromium.
//
// Checks at 1280 light/dark and 390 touch light/dark: one guide per level,
// names truncated with the extension kept, no horizontal overflow, the
// context menu by right click, Shift+F10 and the visible "…" button, a file
// download, and a folder zip built by the Worker (skips .git and outside
// symlinks) that arrives as a valid archive.
//
// Usage:
//   node scripts/e2e/file-tree-zip.mjs --server-binary <path> [--worker-cli <cli.js>] [--web-dist apps/web/dist] [--playwright <module>] [--screenshots <dir>] [--keep]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { HermeticStack, check } from "../lib/hermetic-stack.mjs";

const { values } = parseArgs({
  options: {
    "server-binary": { type: "string" },
    "worker-cli": { type: "string" },
    "web-dist": { type: "string", default: "apps/web/dist" },
    playwright: { type: "string" },
    screenshots: { type: "string" },
    keep: { type: "boolean" },
  },
});

async function loadPlaywright() {
  for (const mod of [
    values.playwright,
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "playwright-core",
  ].filter(Boolean)) {
    try {
      const loaded = await import(mod);
      if (loaded.chromium) return loaded;
      if (loaded.default?.chromium) return loaded.default;
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("Playwright is not installed; pass --playwright <module>.");
}

const longName =
  "deep_report_with_an_extremely_long_name_that_cannot_fit_in_a_narrow_panel.final.v2.md";
const deep = "recon/_work/raw_out_1209/real_samples/nested_one/nested_two";
const files = {
  "recon/README.md": "# recon\n",
  "recon/_work/drafts_1208/notes.md": "notes\n",
  "recon/_work/raw_out_1209/ppe/sample.json": '{"ppe":true}\n',
  "recon/_work/raw_out_1209/real_samples/card_A_DELETE.json": '{"card":"A"}\n',
  [`${deep}/nested_three/nested_four/${longName}`]: "# deep\n".repeat(50),
  [`${deep}/side.txt`]: "side\n",
  // Never in a zip: Git internals, and a link leaving the workspace.
  "recon/_work/.git/config": "[remote]\nurl = secret\n",
};

// Over the 100 MiB the in-page reads allow: only a native download carries it.
// Slow through a Worker without the DEV-402 reply window (minutes), so it is
// opt-in: FILE_TREE_ZIP_BIG=1.
const withBig = process.env.FILE_TREE_ZIP_BIG === "1";
const bigPath = "recon/_work/raw_out_1209/big.bin";
const bigBytes = 120 * 1024 * 1024;
const sha256 = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

function seedWorkspace(root) {
  if (withBig) {
    mkdirSync(dirname(join(root, bigPath)), { recursive: true });
    writeFileSync(join(root, bigPath), Buffer.alloc(bigBytes, 7));
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  symlinkSync(tmpdir(), join(root, "recon", "_work", "outside-link"));
}

const named = [...Object.keys(files), ...(withBig ? [bigPath] : [])].filter(
  (path) => !path.includes(".git/"),
);

async function treeMetrics(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll(".fdy-file-tree-row")];
    const tree = rows[0]?.closest('[role="group"]');
    return {
      overflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      treeOverflow: tree ? tree.scrollWidth - tree.clientWidth : -1,
      rows: rows.map((row) => ({
        depth: Number(row.dataset.depth),
        guides: row.querySelectorAll(".fdy-file-tree-guides > span").length,
        name: row.querySelector(".fdy-file-tree-name")?.textContent,
        title: row.getAttribute("title"),
        truncated: (() => {
          const stem = row.querySelector(".fdy-file-tree-name > .truncate");
          return stem ? stem.scrollWidth > stem.clientWidth : false;
        })(),
        kind: row.dataset.kind,
      })),
    };
  });
}

async function openFilesPanel(page) {
  const label = "Other files this chat wrote or named";
  const tree = page.getByRole("group", { name: label });
  // Wide windows show the details at once; narrow ones behind a button.
  await page
    .getByRole("button", { name: /^(Show|Hide) chat details$/ })
    .first()
    .waitFor({ timeout: 30_000 });
  await tree.waitFor({ timeout: 4_000 }).catch(async () => {
    await page.getByRole("button", { name: "Show chat details" }).click();
  });
  try {
    await tree.waitFor({ timeout: 30_000 });
  } catch (error) {
    if (values.screenshots) {
      mkdirSync(values.screenshots, { recursive: true });
      await page.screenshot({ path: join(values.screenshots, "failure.png") });
    }
    const info = await page.evaluate(() => ({
      width: innerWidth,
      buttons: [...document.querySelectorAll("button")]
        .map((b) =>
          (b.getAttribute("aria-label") || b.textContent.trim()).slice(0, 30),
        )
        .filter(Boolean)
        .slice(22, 80),
      groups: [...document.querySelectorAll('[role="group"]')].map((n) =>
        n.getAttribute("aria-label"),
      ),
      rows: document.querySelectorAll(".fdy-file-tree-row").length,
      headings: [...document.querySelectorAll("h2,h3,strong")]
        .map((n) => n.textContent.trim())
        .slice(0, 40),
    }));
    throw new Error(`${error.message}\nDIAG ${JSON.stringify(info)}`);
  }
  await page.locator(".fdy-file-tree-row").first().waitFor({ timeout: 15_000 });
  return tree;
}

async function download(page, act) {
  const [file] = await Promise.all([page.waitForEvent("download"), act()]);
  const target = join(
    tmpdir(),
    `fdy-tree-${Date.now()}-${file.suggestedFilename()}`,
  );
  await file.saveAs(target);
  return { name: file.suggestedFilename(), path: target, url: file.url() };
}

async function runSuite(stack, workspace, playwright) {
  const browser = await playwright.chromium.launch({ headless: true });
  const pageErrors = [];
  const shot = async (page, name) => {
    if (!values.screenshots) return;
    mkdirSync(values.screenshots, { recursive: true });
    // The panel and menus fade in.
    await page.waitForTimeout(700);
    await page.screenshot({
      path: join(values.screenshots, `${name}.png`),
      fullPage: false,
    });
  };
  try {
    const root = realpathSync(stack.workspace);
    seedWorkspace(root);
    const client = stack.sessionClient(workspace.id);
    const session = await client.start(
      `List them [FOUNDRY_E2E_NAME_FILES ${named.map((path) => join(root, path)).join(" ")}]`,
    );
    const settled = await client.settle(session.id);
    check(settled.status === "completed", `session ended ${settled.status}`);
    const detail = await client.get(session.id);
    console.log(
      "session panel:",
      JSON.stringify(detail.panel ?? detail).slice(0, 600),
    );
    console.log("response:", String(settled.response).slice(0, 300));

    const [cookieName, ...cookieValue] = stack.cookie.split("=");
    const contexts = [
      { name: "1280-light", width: 1280, height: 800, scheme: "light" },
      { name: "1280-dark", width: 1280, height: 800, scheme: "dark" },
      {
        name: "390-light",
        width: 390,
        height: 844,
        scheme: "light",
        touch: true,
      },
      {
        name: "390-dark",
        width: 390,
        height: 844,
        scheme: "dark",
        touch: true,
      },
    ];
    for (const spec of contexts) {
      const context = await browser.newContext({
        acceptDownloads: true,
        colorScheme: spec.scheme,
        hasTouch: spec.touch,
        isMobile: spec.touch,
        viewport: { width: spec.width, height: spec.height },
      });
      await context.addCookies([
        { name: cookieName, value: cookieValue.join("="), url: stack.base },
      ]);
      const page = await context.newPage();
      page.on("pageerror", (error) =>
        pageErrors.push(`${spec.name}: ${error.message}`),
      );
      await page.goto(
        `${stack.base}/chats/${session.id}?workspace=${workspace.id}`,
        { waitUntil: "domcontentloaded" },
      );
      if (spec.scheme === "dark")
        await page
          .getByRole("button", { name: "Switch to dark mode" })
          .first()
          .click();
      await openFilesPanel(page);
      await page.locator(".fdy-file-tree-row").last().scrollIntoViewIfNeeded();
      const metrics = await treeMetrics(page);
      check(
        metrics.overflow <= 0,
        `${spec.name}: page overflows by ${metrics.overflow}px`,
      );
      check(
        metrics.treeOverflow <= 0,
        `${spec.name}: tree overflows by ${metrics.treeOverflow}px`,
      );
      for (const row of metrics.rows)
        check(
          row.guides === row.depth,
          `${spec.name}: ${row.name} has ${row.guides} guides at depth ${row.depth}`,
        );
      check(
        Math.max(...metrics.rows.map((row) => row.depth)) >= 5,
        `${spec.name}: the fixture reaches six levels`,
      );
      const long = metrics.rows.find((row) => row.name === longName);
      check(long?.truncated, `${spec.name}: the long name is truncated`);
      check(
        long.title.endsWith(longName),
        `${spec.name}: its tooltip is the full path`,
      );
      const folderNames = metrics.rows
        .filter((row) => row.kind === "folder")
        .map((row) => row.name);
      check(
        folderNames.some((name) => name.includes(" / ")),
        `${spec.name}: a chain of single folders is one row: ${folderNames.join("|")}`,
      );
      await shot(page, `tree-${spec.name}`);

      const rowByName = (name) =>
        page.locator(".fdy-file-tree-row", {
          has: page.locator(".fdy-file-tree-name", {
            hasText: new RegExp(`^${name}$`),
          }),
        });

      if (spec.touch) {
        // Touch: the "…" button is shown at rest and keeps its room.
        const more = page.getByRole("button", {
          name: "Actions for README.md",
        });
        check(
          (await more.evaluate(
            (node) => getComputedStyle(node.parentElement).opacity,
          )) === "1",
          "390: the … button is visible without hover",
        );
        await more.click();
        await page.getByRole("menuitem", { name: "Download" }).waitFor();
        await shot(page, `menu-${spec.name}`);
        await page.keyboard.press("Escape");
      } else {
        // Mouse: right click a folder, then a file.
        await rowByName("_work").click({ button: "right" });
        const zipItem = page.getByRole("menuitem", { name: "Download zip" });
        await zipItem.waitFor();
        await shot(page, `menu-${spec.name}`);
        if (spec.name === "1280-light") {
          const zip = await download(page, () => zipItem.click());
          check(zip.name === "_work.zip", `zip name: ${zip.name}`);
          const listing = execFileSync("unzip", ["-Z1", zip.path], {
            encoding: "utf8",
          })
            .split("\n")
            .filter(Boolean);
          check(
            listing.includes("_work/drafts_1208/notes.md"),
            `zip holds notes.md: ${listing.join(",")}`,
          );
          check(
            listing.some((entry) => entry.endsWith(longName)),
            "zip holds the deep file",
          );
          check(
            !listing.some(
              (entry) =>
                entry.includes(".git") || entry.includes("outside-link"),
            ),
            `zip leaves out .git and the outside link: ${listing.join(",")}`,
          );
          execFileSync("unzip", ["-tq", zip.path]);
          // The browser's own download manager fetched it from a one-use link.
          check(
            new URL(zip.url).pathname.startsWith("/api/downloads/"),
            `the zip came from ${zip.url}`,
          );
          const again = await page.request.get(zip.url);
          check(
            again.status() === 404,
            `a used link answers ${again.status()}`,
          );
          // A file: through its "…" button.
          const sample = await download(page, async () => {
            await rowByName("sample.json").hover();
            await page
              .getByRole("button", { name: "Actions for sample.json" })
              .click();
            await page.getByRole("menuitem", { name: "Download" }).click();
          });
          check(sample.name === "sample.json", `file name: ${sample.name}`);
          check(
            readFileSync(sample.path, "utf8") ===
              files["recon/_work/raw_out_1209/ppe/sample.json"],
            "the file arrives byte for byte",
          );
          // A file over 100 MiB: the browser's download manager writes it.
          if (withBig) {
            const big = await download(page, async () => {
              await rowByName("big.bin").hover();
              await page
                .getByRole("button", { name: "Actions for big.bin" })
                .click();
              await page.getByRole("menuitem", { name: "Download" }).click();
            });
            check(big.name === "big.bin", `big file name: ${big.name}`);
            check(
              readFileSync(big.path).length === bigBytes &&
                sha256(big.path) === sha256(join(root, bigPath)),
              "the 120 MiB file arrives byte for byte",
            );
          }
          // Keyboard: Shift+F10 on a focused row.
          await rowByName("notes.md").focus();
          await page.keyboard.press("Shift+F10");
          await page.getByRole("menuitem", { name: "Download" }).waitFor();
          await page.keyboard.press("Escape");
          // Radix hands focus back once the menu has faded out.
          await page.waitForFunction(
            () =>
              document.activeElement?.classList.contains("fdy-file-tree-row") &&
              document.activeElement.textContent.startsWith("notes"),
            null,
            { timeout: 5_000 },
          );
        } else {
          await page.keyboard.press("Escape");
        }
      }
      await context.close();
    }
    check(
      pageErrors.length === 0,
      `uncaught page errors: ${pageErrors.join("; ")}`,
    );
    console.log(
      "✔ file-tree-zip: deep tree, truncation, guides, menus (mouse, keyboard, touch), file download and folder zip at 1280/390 light/dark",
    );
  } finally {
    await browser.close();
  }
}

const playwright = await loadPlaywright();
const stack = new HermeticStack({
  serverBinary: values["server-binary"],
  workerCLI: values["worker-cli"],
  webDistDir: resolve(values["web-dist"]),
  ownerUsername: "e2e-owner",
  prefix: "foundry-tree-zip-e2e-",
});
let failed = false;
try {
  await stack.boot();
  const workspace = await stack.waitWorkerOnline();
  await runSuite(stack, workspace, playwright);
} catch (error) {
  failed = true;
  console.error(`✖ file-tree-zip: ${error.stack ?? error.message}`);
  stack.printLogTails();
} finally {
  await stack.teardown(values.keep);
}
process.exitCode = failed || stack.leaked ? 1 : 0;
