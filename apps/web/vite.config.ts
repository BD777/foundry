import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { localePreloadScript } from "./src/i18n/locale-preload";
import { buildMetaName, buildVersionFile } from "./src/lib/web-build";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Public hostname when the dev server sits behind a TLS reverse proxy
// (e.g. dev.example.com on :443). The browser must reach HMR through the
// proxy, not the local port.
const publicHost = process.env.FOUNDRY_WEB_PUBLIC_HOST?.trim();

/**
 * Names the build after what it contains: a hash of its output files' names,
 * which carry their contents' hashes, so a rebuild of the same sources keeps
 * the name. The page carries it in a meta tag of index.html; the deployment
 * says which build it serves in version.json, next to index.html, so a page
 * finds out a newer build was deployed from whatever serves the files.
 */
function foundryBuildVersion(): Plugin {
  let build: string | undefined;
  return {
    name: "foundry-build-version",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, { bundle }) {
        const files = Object.keys(bundle ?? {})
          .filter((file) => !file.endsWith(".html"))
          .sort();
        build = createHash("sha256")
          .update(files.join("\n"))
          .digest("hex")
          .slice(0, 16);
        return [
          {
            tag: "meta",
            attrs: { name: buildMetaName, content: build },
            injectTo: "head",
          },
        ];
      },
    },
    generateBundle: {
      order: "post",
      handler() {
        if (!build) this.error("index.html was not built: no build name");
        this.emitFile({
          type: "asset",
          fileName: buildVersionFile,
          source: `${JSON.stringify({ build })}\n`,
        });
      },
    },
  };
}

/**
 * Which vendor chunk a dependency belongs to; undefined leaves it to Rollup
 * (a dependency only one lazy page uses travels with that page).
 *
 * Chunks are split by what loads together, and by what changes together: a
 * vendor chunk holds only dependencies (never app code, and imports only
 * other vendor chunks), so an app change leaves its hash, and the browser's
 * cached copy, alone. The shell's dependencies (react, ui, icons, i18n) are
 * apart from the markdown and list stack, which only the pages that show
 * conversations load.
 */
const vendorChunks: ReadonlyArray<readonly [string, RegExp]> = [
  ["react-vendor", /^(react|react-dom|scheduler)$/],
  [
    "ui-vendor",
    /^(@radix-ui\/.+|@floating-ui\/.+|aria-hidden|react-remove-scroll(-bar)?|react-style-singleton|use-callback-ref|use-sidecar|get-nonce|tslib|tailwind-merge|class-variance-authority|clsx)$/,
  ],
  ["icons-vendor", /^lucide-react$/],
  [
    "i18n-vendor",
    /^(i18next|react-i18next|html-parse-stringify|void-elements)$/,
  ],
  ["virtuoso-vendor", /^react-virtuoso$/],
  [
    "markdown-vendor",
    /^(streamdown|remend|remark.*|rehype.*|unified|micromark.*|mdast.*|hast.*|unist.*|vfile.*|parse5|entities|marked|property-information|(comma|space)-separated-tokens|decode-named-character-reference|character-entities.*|ccount|bail|trough|is-plain-obj|zwitch|devlop|longest-streak|markdown-table|html-url-attributes|trim-lines|stringify-entities|style-to-.+|inline-style-parser|get-east-asian-width)$/,
  ],
];

function vendorChunk(id: string): string | undefined {
  // Vite's own helpers (the dynamic-import preloader, CommonJS interop) are
  // shared by every chunk; left to Rollup they land in whichever vendor chunk
  // imports them and tie its hash to the app. React's chunk is loaded first
  // by everything and imports nothing.
  if (id.startsWith("\0vite/") || id.startsWith("\0commonjs")) {
    return "react-vendor";
  }
  const marker = "node_modules/";
  const start = id.lastIndexOf(marker);
  if (start < 0) return undefined;
  const [first, second] = id.slice(start + marker.length).split("/");
  const name = first?.startsWith("@") ? `${first}/${second}` : first;
  return vendorChunks.find(([, pattern]) => name && pattern.test(name))?.[0];
}

/**
 * Puts the hashed zh-CN chunk into index.html's locale script, so a page that
 * starts in Chinese downloads it beside the entry (see locale-preload.ts).
 */
function foundryLocalePreload(): Plugin {
  let base = "/";
  return {
    name: "foundry-locale-preload",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, { bundle }) {
        const chunk = Object.values(bundle ?? {}).find(
          (file) =>
            file.type === "chunk" &&
            Object.keys(file.modules).some((id) =>
              id.endsWith("/src/i18n/zh-CN.ts"),
            ),
        );
        if (chunk?.type !== "chunk") {
          throw new Error("The zh-CN locale chunk was not built");
        }
        const hrefs = [chunk.fileName, ...chunk.imports].map(
          (file) => `${base}${file}`,
        );
        return [
          {
            tag: "script",
            children: localePreloadScript(hrefs),
            injectTo: "head",
          },
        ];
      },
    },
  };
}

export default defineConfig({
  build: {
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
  plugins: [
    tailwindcss(),
    react(),
    foundryBuildVersion(),
    foundryLocalePreload(),
  ],
  optimizeDeps: { include: ["react-diff-view", "diff", "modern-screenshot"] },
  server: {
    port: 31983,
    // Serve only the web app and what it imports. Vite's default is the whole
    // pnpm workspace, which exposes server data such as apps/server/.data
    // (database, secret key) to anyone who can reach this port.
    fs: {
      allow: [
        at("./"),
        at("../../packages/protocol"),
        at("../../node_modules"),
      ],
      deny: [".env", ".env.*", "*.{crt,pem,key}", "**/.data/**"],
    },
    ...(publicHost && {
      allowedHosts: [publicHost],
      hmr: { host: publicHost, protocol: "wss", clientPort: 443 },
    }),
  },
});
