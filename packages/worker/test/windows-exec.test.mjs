import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";
import {
  windowsEnv,
  windowsShimInvocation,
  withWindowsEnv,
} from "../dist/platform/windows.js";
import { execBounded, findOnPath } from "../dist/resources/exec.js";

const first = win32.join("D:\\", "工具 One");
const second = win32.join("E:\\", "Tool Bin");

test("Windows PATH search preserves directory and PATHEXT order", () => {
  const files = new Set(
    [
      win32.join(first, "Check.CMD"),
      win32.join(first, "check.exe"),
      win32.join(second, "check.BaT"),
    ].map((file) => file.toLowerCase()),
  );
  const env = { pAtH: `"${first}";;${second}`, PathExt: ".bAt; .CMD; .eXe" };
  const checked = [];
  const lookup = (candidate) => {
    checked.push(candidate);
    return files.has(candidate.toLowerCase());
  };
  assert.equal(
    findOnPath("CHECK", env, "win32", lookup),
    win32.join(first, "CHECK.cmd"),
  );
  assert.deepEqual(checked, [
    win32.join(first, "CHECK.bat"),
    win32.join(first, "CHECK.cmd"),
  ]);
  assert.equal(
    findOnPath("check", { ...env, PathExt: ".EXE;.CMD" }, "win32", lookup),
    win32.join(first, "check.exe"),
  );
  assert.equal(
    findOnPath("check.EXE", env, "win32", lookup),
    win32.join(first, "check.EXE"),
  );
  assert.equal(
    findOnPath(win32.join(second, "check"), env, "win32", lookup),
    win32.join(second, "check.bat"),
  );
  assert.equal(findOnPath("missing", env, "win32", lookup), undefined);
});

const shimArgs = [
  "",
  "two words",
  "a&b",
  "a^b",
  "%PATH%",
  'a" b&c',
  "E:\\尾部\\",
  "!keep!",
  "a,b;c=d",
  "a\tb",
];

test("Windows shim launch quotes the native argv through both cmd parsing passes", () => {
  const shim = win32.join(first, "A %PATH% & Co", "CHECK.CMD");
  const env = {
    systemroot: "C:\\Windows",
    foundry_shim_line: "old",
    PATH: second,
  };
  const invocation = windowsShimInvocation(shim, shimArgs, env);
  assert.equal(invocation.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(invocation.windowsVerbatimArguments, true);
  assert.deepEqual(invocation.args, [
    "/d",
    "/e:on",
    "/v:off",
    "/s",
    "/c",
    '"%FOUNDRY_SHIM_LINE%"',
  ]);
  assert.equal(invocation.env.foundry_shim_line, undefined);
  const line = invocation.env.FOUNDRY_SHIM_LINE;
  assert.ok(line.startsWith(`"${shim}" `));
  // Undo the two cmd caret-escaping passes. What remains is the raw
  // Windows command line that the native executable will split into argv.
  const unescape = (value) => value.replace(/\^(.)/gs, "$1");
  assert.equal(
    unescape(unescape(line.slice(shim.length + 3))),
    '"" "two words" "a&b" "a^b" "%PATH%" "a\\" b&c" "E:\\尾部\\\\" "!keep!" "a,b;c=d" "a\tb"',
  );
  assert.throws(() => windowsShimInvocation("CHECK.CMD", [], env), /absolute/);
  assert.throws(
    () => windowsShimInvocation(shim, ["two\nlines"], env),
    /single-line/,
  );
});

test(
  "cmd and bat shims round-trip argv to a native Node child",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "Foundry 测试 %PATH% & "));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const script = join(root, "show argv.cjs");
    writeFileSync(
      script,
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    const env = {
      ...process.env,
      FOUNDRY_SHIM_TEST_NODE: process.execPath,
      FOUNDRY_SHIM_TEST_SCRIPT: script,
    };
    const roundTripArgs = [...shimArgs, "100%", '"q"'];
    for (const extension of ["CMD", "BAT"]) {
      const shim = join(root, `Check.${extension}`);
      writeFileSync(
        shim,
        '@echo off\r\n"%FOUNDRY_SHIM_TEST_NODE%" "%FOUNDRY_SHIM_TEST_SCRIPT%" %*\r\n',
      );
      const name = join(root, "cHeCk");
      const launchEnv = { ...env, PATHEXT: `.${extension}` };
      const resolved = findOnPath(name, launchEnv);
      assert.equal(resolved?.toLowerCase(), shim.toLowerCase());
      const result = await execBounded(resolved, roundTripArgs, {
        env: launchEnv,
        timeoutMs: 10000,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), roundTripArgs);
    }
  },
);

test("Windows env copies replace PATH under every spelling", () => {
  const copied = { Path: `${first};${second}`, Other: "kept" };
  const tools = win32.join("C:\\", "Users", "me", ".foundry-tools", "bin");
  const env = withWindowsEnv(
    copied,
    "PATH",
    `${tools};${windowsEnv(copied, "PATH")}`,
  );
  assert.deepEqual(env, { Other: "kept", PATH: `${tools};${first};${second}` });
  assert.deepEqual(copied, { Path: `${first};${second}`, Other: "kept" });
});
