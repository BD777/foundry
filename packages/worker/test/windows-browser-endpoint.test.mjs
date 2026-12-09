import assert from "node:assert/strict";
import test from "node:test";
import { readCdpEndpoint } from "../dist/resources/windows-browser-endpoint.js";

const valid = "9222\n/devtools/browser/0a1b2c3d-4e5f-6789-abcd-ef0123456789\n";
const failing = (code) => () => {
  throw Object.assign(new Error(`${code}: busy`), { code });
};

test("a valid DevToolsActivePort names the browser's endpoint", () => {
  assert.equal(
    readCdpEndpoint("p", () => valid),
    "http://127.0.0.1:9222",
  );
  assert.equal(
    readCdpEndpoint("p", () => valid.replace(/\n/g, "\r\n")),
    "http://127.0.0.1:9222",
  );
});

test("a file that is missing, still held by the browser or half written is not ready yet", () => {
  for (const code of ["ENOENT", "EBUSY", "EPERM", "EACCES"])
    assert.equal(readCdpEndpoint("p", failing(code)), undefined, code);
  assert.equal(
    readCdpEndpoint("p", () => ""),
    undefined,
  );
  assert.equal(
    readCdpEndpoint("p", () => "9222\n"),
    undefined,
  );
  assert.equal(
    readCdpEndpoint("p", () => "70000\n/devtools/browser/ab\n"),
    undefined,
  );
  assert.equal(
    readCdpEndpoint("p", () => "9222\n/not-devtools\n"),
    undefined,
  );
});

test("any other read error still fails the launch", () => {
  assert.throws(() => readCdpEndpoint("p", failing("EIO")), /EIO/);
});
