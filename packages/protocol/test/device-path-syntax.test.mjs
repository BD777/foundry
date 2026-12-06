import assert from "node:assert/strict";
import test from "node:test";
import {
  platformForDeviceSystem,
  posixDevicePaths,
  unsupportedWindowsFolder,
  windowsDevicePaths,
} from "../dist/index.js";

test("Windows normalization preserves qualified drive and share roots", () => {
  for (const [input, normalized] of [
    ["C:", "C:\\"],
    ["C:/", "C:\\"],
    ["C:\\", "C:\\"],
    ["C:\\Users\\x\\", "C:\\Users\\x"],
    ["c:/users", "c:\\users"],
    ["C:/Users\\x/", "C:\\Users\\x"],
    ["\\\\server\\share", "\\\\server\\share\\"],
    ["//server/share/dir", "\\\\server\\share\\dir"],
  ]) {
    assert.equal(
      windowsDevicePaths.normalizeFolderForSubmit(input),
      normalized,
    );
    assert.equal(
      windowsDevicePaths.normalizeFolderForSubmit(normalized),
      normalized,
    );
    assert.equal(windowsDevicePaths.isAbsolute(normalized), true);
  }
  assert.equal(windowsDevicePaths.parse("C:").kind, "drive-relative");
  assert.equal(windowsDevicePaths.isAbsolute("C:"), false);
  assert.equal(windowsDevicePaths.parent("C:\\Users"), "C:\\");
  assert.equal(windowsDevicePaths.parent("C:\\"), undefined);
  assert.equal(
    windowsDevicePaths.parent("//server/share/dir"),
    "\\\\server\\share\\",
  );
  assert.equal(windowsDevicePaths.parent("//server/share"), undefined);
  assert.equal(windowsDevicePaths.join("C:/", "Users"), "C:\\Users");
  for (const path of [
    "C:folder",
    "\\folder",
    "\\\\server",
    "\\\\?\\C:\\",
    "\\\\.\\C:\\",
  ])
    assert.equal(unsupportedWindowsFolder(path), true, path);
});

test("POSIX treats backslash as part of a folder name", () => {
  assert.equal(posixDevicePaths.parent("/"), undefined);
  assert.equal(posixDevicePaths.parent("/srv/"), "/");
  assert.equal(posixDevicePaths.basename("/srv/a\\b"), "a\\b");
  assert.equal(posixDevicePaths.join("~", "x"), "~/x");
  assert.equal(posixDevicePaths.isAbsolute("C:/"), false);
});

test("platform identity takes precedence over legacy OS labels", () => {
  assert.equal(platformForDeviceSystem({ os: "Windows" }).id, "windows");
  assert.equal(platformForDeviceSystem({ os: "Fedora" }).id, "linux");
  assert.equal(
    platformForDeviceSystem({ os: "Distro", kernel: "Linux 6.9" }).id,
    "linux",
  );
  assert.equal(
    platformForDeviceSystem({ platformId: "macos", os: "Windows" }).id,
    "macos",
  );
  assert.equal(
    platformForDeviceSystem({ platformId: "unknown", os: "Windows" }).id,
    "unknown",
  );
  assert.equal(
    platformForDeviceSystem({ platformId: "future-os" }).pathSyntax,
    posixDevicePaths,
  );
});
