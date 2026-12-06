export interface ParsedDevicePath {
  readonly kind:
    | "absolute"
    | "relative"
    | "home"
    | "drive-relative"
    | "current-drive"
    | "incomplete-unc"
    | "namespace";
  readonly root: string;
  readonly path: string;
  readonly basename: string;
  readonly trailingSeparator: boolean;
}

export interface DevicePathSyntax {
  readonly separator: "/" | "\\";
  parse(value: string): ParsedDevicePath;
  join(folder: string, child: string): string;
  parent(value: string): string | undefined;
  basename(value: string): string;
  isAbsolute(value: string): boolean;
  isRoot(value: string): boolean;
  withTrailingSeparator(value: string): string;
  normalizeFolderForSubmit(value: string): string;
}

const driveDesignator = /^[A-Za-z]:$/;

function createSyntax(
  separator: DevicePathSyntax["separator"],
): DevicePathSyntax {
  const windows = separator === "\\";

  function parse(value: string): ParsedDevicePath {
    const path = windows ? value.replaceAll("/", "\\") : value;
    let kind: ParsedDevicePath["kind"] = "relative";
    let root = "";
    if (path === "~" || path.startsWith(`~${separator}`)) {
      kind = "home";
      root = "~";
    } else if (!windows && path.startsWith("/")) {
      kind = "absolute";
      root = "/";
    } else if (windows && path.startsWith("\\\\")) {
      const [server, share] = path.slice(2).split("\\");
      if (server === "?" || server === ".") {
        kind = "namespace";
      } else if (
        !server ||
        server === ".." ||
        !share ||
        share === "." ||
        share === ".."
      ) {
        kind = "incomplete-unc";
      } else {
        kind = "absolute";
        root = `\\\\${server}\\${share}\\`;
      }
    } else if (windows && /^[A-Za-z]:/.test(path)) {
      if (path[2] === separator) {
        kind = "absolute";
        root = path.slice(0, 3);
      } else {
        kind = "drive-relative";
      }
    } else if (windows && path.startsWith(separator)) {
      kind = "current-drive";
    }
    const tail = path.slice(root.length);
    const segments = tail.split(separator).filter(Boolean);
    const basename =
      kind === "drive-relative"
        ? (path.slice(2).split(separator).filter(Boolean).at(-1) ?? "")
        : (segments.at(-1) ?? "");
    return {
      kind,
      root,
      path,
      basename,
      trailingSeparator: path.endsWith(separator),
    };
  }

  function trimSeparators(value: string): string {
    return value.replace(windows ? /\\+$/ : /\/+$/, "");
  }

  function normalize(value: string): string {
    const parsed = parse(value);
    if (parsed.kind === "absolute" && !parsed.basename) return parsed.root;
    return trimSeparators(parsed.path);
  }

  function withTrailingSeparator(value: string): string {
    const path = normalize(value);
    return path.endsWith(separator) ? path : path + separator;
  }

  return {
    separator,
    parse,
    join: (folder, child) =>
      folder ? withTrailingSeparator(folder) + child : child,
    parent(value) {
      const parsed = parse(value);
      if (!parsed.basename) return undefined;
      const path = normalize(value);
      const cut = path.lastIndexOf(separator);
      if (cut < 0) return undefined;
      if (cut < parsed.root.length) return parsed.root || undefined;
      return normalize(path.slice(0, cut));
    },
    basename: (path) => parse(path).basename,
    isAbsolute: (path) => parse(path).kind === "absolute",
    isRoot(path) {
      const parsed = parse(path);
      return parsed.kind === "absolute" && !parsed.basename;
    },
    withTrailingSeparator,
    normalizeFolderForSubmit(value) {
      const trimmed = value.trim();
      if (windows && driveDesignator.test(trimmed)) return trimmed + separator;
      return normalize(trimmed);
    },
  };
}

export const posixDevicePaths = createSyntax("/");
export const windowsDevicePaths = createSyntax("\\");

/** A Windows folder that requires an explicit drive/share or ordinary namespace. */
export function unsupportedWindowsFolder(value: string): boolean {
  const raw = value.trim();
  const { kind } = windowsDevicePaths.parse(raw);
  return (
    (kind === "drive-relative" && !driveDesignator.test(raw)) ||
    kind === "current-drive" ||
    kind === "incomplete-unc" ||
    kind === "namespace"
  );
}
