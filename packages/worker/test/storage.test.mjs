import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hardenPrivateFile,
  setStorageAclRunnerForTests,
  writePrivateJSONAtomic,
  writePrivateJSONAtomicAsync,
  writePublicTextIfMissing,
} from "../dist/platform/storage.js";
import { windowsPrivateAclInvocation } from "../dist/platform/windows.js";

function mode(path) {
  return statSync(path).mode & 0o777;
}

function windowsAclShell(path, script) {
  const directory = statSync(path).isDirectory();
  const invocation = windowsPrivateAclInvocation(
    path,
    directory ? "directory" : "file",
  );
  // CI isolates the Windows profile. Read the NTFS descriptor directly so
  // the assertion does not depend on PowerShell module discovery.
  const prelude = `
    $ErrorActionPreference = 'Stop'
    $path = $env:FOUNDRY_PRIVATE_ACL_PATH
    $acl = [IO.${directory ? "Directory" : "File"}]::GetAccessControl($path, 'Access')
  `;

  return execFileSync(
    invocation.command,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(prelude + script, "utf16le").toString("base64"),
    ],
    {
      env: invocation.env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    },
  );
}

function assertPrivate(path, expectedMode, protectedAcl = true) {
  if (process.platform !== "win32") {
    assert.equal(mode(path), expectedMode);
    return;
  }
  const output = windowsAclShell(
    path,
    `
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $isPrivate = $acl.AreAccessRulesProtected -eq $${protectedAcl} -and $rules.Count -eq 1 -and
      $rules[0].IdentityReference.Value -eq $sid -and $rules[0].AccessControlType -eq 'Allow'
    [Console]::WriteLine($isPrivate)
  `,
  );
  assert.equal(output.trim(), "True");
}

test("private JSON writes are atomic and owner-only", () => {
  const root = mkdtempSync(join(tmpdir(), "foundry-storage-"));
  try {
    const path = join(root, "state", "daemon-config.json");
    writePrivateJSONAtomic(path, { deviceCredential: "secret" });
    writePrivateJSONAtomic(path, { deviceCredential: "updated" });

    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
      deviceCredential: "updated",
    });
    assertPrivate(join(root, "state"), 0o700);
    assertPrivate(path, 0o600, false);
    assert.deepEqual(
      readdirSync(join(root, "state")).filter((name) => name.endsWith(".tmp")),
      [],
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("existing state permissions are hardened without rewriting contents", () => {
  const root = mkdtempSync(join(tmpdir(), "foundry-storage-"));
  try {
    const directory = join(root, "state");
    const path = join(directory, "device.json");
    mkdirSync(directory, { mode: 0o755 });
    writeFileSync(path, '{"id":"device"}\n', { mode: 0o644 });
    if (process.platform === "win32") {
      // A pre-existing explicit Users grant must be replaced, as well as
      // any inherited grants.
      windowsAclShell(
        path,
        `
        $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users, 'Read', 'Allow'))
        [IO.File]::SetAccessControl($path, $acl)
      `,
      );
    } else {
      chmodSync(directory, 0o755);
      chmodSync(path, 0o644);
    }

    hardenPrivateFile(path);

    assert.equal(readFileSync(path, "utf8"), '{"id":"device"}\n');
    assertPrivate(directory, 0o700);
    assertPrivate(path, 0o600);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("write-if-missing preserves existing public templates", () => {
  const root = mkdtempSync(join(tmpdir(), "foundry-storage-"));
  try {
    const path = join(root, ".foundry", "skills.yaml");
    writePublicTextIfMissing(path, "first\n", 0o700);
    writePublicTextIfMissing(path, "second\n", 0o700);

    assert.equal(readFileSync(path, "utf8"), "first\n");
    assertPrivate(join(root, ".foundry"), 0o700);
    if (process.platform !== "win32") assert.equal(mode(path), 0o644);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("Windows ACL specs use the current SID and keep paths out of PowerShell code", () => {
  const path = "E:\\State 测试\\a & 'b' %PATH%.json";
  const env = { SystemRoot: "D:\\Windows", foundry_private_acl_path: "old" };
  for (const operation of ["directory", "file"]) {
    const invocation = windowsPrivateAclInvocation(path, operation, env);
    assert.equal(
      invocation.command,
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    assert.deepEqual(invocation.env, {
      SystemRoot: env.SystemRoot,
      FOUNDRY_PRIVATE_ACL_PATH: path,
    });
    const script = Buffer.from(invocation.args.at(-1), "base64").toString(
      "utf16le",
    );
    assert.ok(!script.includes(path));
    assert.ok(script.includes("WindowsIdentity]::GetCurrent().User.Value"));
    assert.ok(script.includes("ReparsePoint"));
    assert.ok(script.includes("AreAccessRulesProtected"));
    // An already private object is left alone: re-setting a directory's ACL
    // rewrites every descendant.
    assert.ok(
      script.indexOf("if (Test-PrivateAcl) { exit 0 }") <
        script.indexOf("SetAccessControl"),
    );
    assert.ok(
      script.includes(
        operation === "directory"
          ? "D:P(A;OICI;FA;;;$sid)"
          : "D:P(A;;FA;;;$sid)",
      ),
    );
  }
});

test("async private writes protect the file in a parent left at its existing permissions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "foundry-storage 测试-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "device.json");
  const temp = join(root, "known.tmp");
  const parentAcl = () =>
    windowsAclShell(
      root,
      "[Console]::WriteLine($acl.GetSecurityDescriptorSddlForm('Access'))",
    ).trim();
  const before = process.platform === "win32" ? parentAcl() : mode(root);
  await writePrivateJSONAtomicAsync(
    path,
    { value: 1 },
    { hardenParent: false, fsyncDirectory: true, tempPath: temp },
  );
  assertPrivate(path, 0o600, false);
  writeFileSync(temp, "unrelated");
  await assert.rejects(
    writePrivateJSONAtomicAsync(
      path,
      { value: 2 },
      { hardenParent: false, tempPath: temp },
    ),
    { code: "EEXIST" },
  );
  assert.equal(readFileSync(temp, "utf8"), "unrelated");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { value: 1 });
  assert.equal(process.platform === "win32" ? parentAcl() : mode(root), before);
});

test("Windows ACL setup runs once for mixed sync and async writes in one directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "foundry-acl-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [];
  t.after(
    setStorageAclRunnerForTests("win32", (path, kind) =>
      calls.push([path, kind]),
    ),
  );
  const path = join(root, "primary.json");
  writePrivateJSONAtomic(path, { value: 1 });
  hardenPrivateFile(path);
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      writePrivateJSONAtomicAsync(join(root, `row-${i}.json`), { i }),
    ),
  );
  writePrivateJSONAtomic(path, { value: 2 });
  hardenPrivateFile(path);
  assert.deepEqual(calls, [[root, "directory"]]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { value: 2 });
});

test("Windows ACL failures are retried before any private bytes are written", (t) => {
  const root = mkdtempSync(join(tmpdir(), "foundry-acl-retry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  t.after(
    setStorageAclRunnerForTests("win32", () => {
      if (++calls === 1) throw new Error("ACL verification failed");
    }),
  );
  const path = join(root, "private.json");
  assert.throws(
    () => writePrivateJSONAtomic(path, { value: 1 }),
    /ACL verification failed/,
  );
  assert.deepEqual(readdirSync(root), []);
  writePrivateJSONAtomic(path, { value: 2 });
  assert.equal(calls, 2);
});

test("Windows private staging is reused when the caller opts out of hardening the parent", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "foundry-acl-staging-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [];
  t.after(
    setStorageAclRunnerForTests("win32", (path, kind) =>
      calls.push([path, kind]),
    ),
  );
  const path = join(root, "private.json");
  const journalPath = join(root, "journal.tmp");
  writePrivateJSONAtomic(
    path,
    { value: 1 },
    { hardenParent: false, tempPath: journalPath },
  );
  await writePrivateJSONAtomicAsync(
    path,
    { value: 2 },
    { hardenParent: false },
  );
  const stagingPath = join(root, ".foundry-private-writes");
  assert.deepEqual(calls, [[stagingPath, "directory"]]);
  assert.deepEqual(readdirSync(stagingPath), []);
  assert.deepEqual(readdirSync(root).sort(), [
    ".foundry-private-writes",
    "private.json",
  ]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { value: 2 });
});
