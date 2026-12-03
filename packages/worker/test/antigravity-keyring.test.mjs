import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityKeyring } from "../dist/harness/native/antigravity-keyring.js";

function withEnv(patch, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test(
  "auto-initializes 0600 passwordless default keyring when none exists, and unlocks across restarts",
  { skip: process.platform !== "linux" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "agy-keyring-init-"));
    const dataHome = join(root, "share");
    const stateFile = join(root, "daemon-state");
    const lockedFile = join(root, "daemon-locked");
    writeFileSync(lockedFile, "true");

    // Fake gnome-keyring-daemon that marks daemon reloaded when --replace runs.
    writeFileSync(
      join(root, "gnome-keyring-daemon"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gnome-keyring-daemon: 46.0"; exit 0; fi
if [ -f "${dataHome}/keyrings/Default_keyring.keyring" ]; then
  echo "loaded" > "${stateFile}"
fi
exit 0
`,
      { mode: 0o755 },
    );

    // Fake dbus-send reflecting the daemon state.
    writeFileSync(
      join(root, "dbus-send"),
      `#!/bin/sh
case "$*" in
  *org.freedesktop.Secret.Service.ReadAlias*)
    if [ -f "${stateFile}" ]; then
      echo '   object path "/org/freedesktop/secrets/collection/Default_5fkeyring"'
    else
      echo '   object path "/"'
    fi
    ;;
  *org.freedesktop.DBus.Properties.Get*string:Locked)
    if [ -f "${lockedFile}" ]; then
      echo '   variant       boolean true'
    else
      echo '   variant       boolean false'
    fi
    ;;
  *org.freedesktop.Secret.Service.Unlock*)
    rm -f "${lockedFile}"
    echo '   array ['
    echo '      object path "/org/freedesktop/secrets/collection/Default_5fkeyring"'
    echo '   ]'
    echo '   object path "/"'
    ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );

    try {
      withEnv(
        {
          PATH: `${root}:${process.env.PATH ?? ""}`,
          XDG_DATA_HOME: dataHome,
        },
        () => {
          // 1. Fresh headless box: initializes 0600 keyring + reloads + unlocks.
          assert.equal(antigravityKeyring(), undefined);
          const krPath = join(dataHome, "keyrings", "Default_keyring.keyring");
          const ptrPath = join(dataHome, "keyrings", "default");
          assert.equal(existsSync(krPath), true);
          assert.equal(existsSync(ptrPath), true);
          assert.equal(statSync(krPath).mode & 0o777, 0o600);
          assert.equal(statSync(ptrPath).mode & 0o777, 0o600);
          assert.equal(readFileSync(ptrPath, "utf8"), "Default_keyring");

          // 2. Simulated reboot: Locked starts true again, D-Bus Unlock unlocks silently.
          writeFileSync(lockedFile, "true");
          assert.equal(antigravityKeyring(), undefined);
          assert.equal(existsSync(lockedFile), false);
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "never overwrites existing keyring files and dismisses password prompts cleanly",
  { skip: process.platform !== "linux" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "agy-keyring-safe-"));
    const dataHome = join(root, "share");
    const krDir = join(dataHome, "keyrings");
    mkdirSync(krDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(krDir, "login.keyring"), "existing-encrypted-data", {
      mode: 0o600,
    });
    const dismissedLog = join(root, "dismissed");
    const modeFile = join(root, "mode");
    writeFileSync(modeFile, "no-alias");

    writeFileSync(
      join(root, "gnome-keyring-daemon"),
      `#!/bin/sh
echo "gnome-keyring-daemon: 46.0"
exit 0
`,
      { mode: 0o755 },
    );

    writeFileSync(
      join(root, "dbus-send"),
      `#!/bin/sh
MODE=$(cat "${modeFile}")
case "$*" in
  *org.freedesktop.Secret.Service.ReadAlias*)
    if [ "$MODE" = "no-alias" ]; then
      echo '   object path "/"'
    else
      echo '   object path "/org/freedesktop/secrets/collection/login"'
    fi
    ;;
  *org.freedesktop.DBus.Properties.Get*string:Locked)
    echo '   variant       boolean true'
    ;;
  *org.freedesktop.Secret.Service.Unlock*)
    echo '   array ['
    echo '   ]'
    echo '   object path "/org/freedesktop/secrets/prompt/u7"'
    ;;
  *org.freedesktop.Secret.Prompt.Dismiss*)
    echo "$*" >> "${dismissedLog}"
    exit 0
    ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );

    try {
      withEnv(
        {
          PATH: `${root}:${process.env.PATH ?? ""}`,
          XDG_DATA_HOME: dataHome,
        },
        () => {
          // Existing login.keyring present: refuses to create Default_keyring.
          assert.equal(antigravityKeyring(), "locked");
          assert.equal(
            existsSync(join(krDir, "Default_keyring.keyring")),
            false,
          );
          assert.equal(
            readFileSync(join(krDir, "login.keyring"), "utf8"),
            "existing-encrypted-data",
          );

          // Password-protected login collection: Unlock gets prompt -> dismissed -> stays locked.
          writeFileSync(modeFile, "encrypted-login");
          assert.equal(antigravityKeyring(), "locked");
          assert.match(
            readFileSync(dismissedLog, "utf8"),
            /\/org\/freedesktop\/secrets\/prompt\/u7/,
          );
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
