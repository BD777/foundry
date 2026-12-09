import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Read errors that mean "not there yet": a browser that has not written its
 * DevToolsActivePort file, or still holds it while it does (Windows answers
 * EBUSY, EPERM or EACCES for a file another process has open without sharing).
 * The launcher polls again until its deadline.
 */
const notReadyYet = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES"]);

/**
 * The CDP endpoint a browser started with --remote-debugging-port=0 wrote to
 * its profile, or undefined while it is not ready (or not valid yet).
 */
export function readCdpEndpoint(
  profile: string,
  read: (path: string, encoding: "utf8") => string = readFileSync,
): string | undefined {
  try {
    const [port, path] = read(
      join(profile, "DevToolsActivePort"),
      "utf8",
    ).split(/\r?\n/);
    if (
      port &&
      /^[0-9]{1,5}$/.test(port) &&
      Number(port) > 0 &&
      Number(port) <= 65535 &&
      path &&
      /^\/devtools\/browser\/[0-9a-f-]+$/i.test(path)
    )
      return `http://127.0.0.1:${port}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !notReadyYet.has(code)) throw error;
  }
  return undefined;
}
