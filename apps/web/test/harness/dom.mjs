// Reusable happy-dom + React test harness for `apps/web/test/`.
// Replaces per-file copy-pasted `new Window()` / `globalThis` / `i18n` /
// `createRoot` / `EventSource` / `fetch` setup boilerplate.
import { register } from "node:module";
import { Window } from "happy-dom";
import { act } from "react";
import { closeRadixDialogs, flushRadixTimers } from "../radix-cleanup.mjs";

let resolverRegistered = false;

export function ensureBundlerResolver() {
  if (resolverRegistered) return;
  register("../bundler-resolve.mjs", import.meta.url);
  resolverRegistered = true;
}

const DEFAULT_DOM_KEYS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "sessionStorage",
  "history",
  "location",
  "Node",
  "Element",
  "DocumentFragment",
  "HTMLElement",
  "HTMLAnchorElement",
  "HTMLButtonElement",
  "HTMLInputElement",
  "HTMLFormElement",
  "HTMLTextAreaElement",
  "HTMLSelectElement",
  "HTMLDivElement",
  "HTMLImageElement",
  "HTMLTableElement",
  "HTMLTableRowElement",
  "HTMLTableCellElement",
  "SVGElement",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "CustomEvent",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "FocusEvent",
  "InputEvent",
  "PopStateEvent",
  "ClipboardEvent",
  "DragEvent",
  "DataTransfer",
  "DOMParser",
  "NodeFilter",
  "DOMRect",
  "Range",
  "Selection",
];

/**
 * Installs a happy-dom `Window` onto `globalThis`, registers the bundler
 * resolver, initializes `i18n` (default `"en"`), and returns helpers for
 * mounting React trees and stubbing `fetch` / `EventSource`.
 */
export async function setupDom({
  url = "https://foundry.example/",
  language = "en",
  extraKeys = [],
  stubEventSource = false,
} = {}) {
  ensureBundlerResolver();
  const window = new Window({ url });
  const keys = [...new Set([...DEFAULT_DOM_KEYS, ...extraKeys])];
  for (const key of keys) {
    const value = key === "window" ? window : window[key];
    if (value === undefined) continue;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  Object.assign(globalThis, {
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  if (stubEventSource) {
    globalThis.EventSource = class NoopEventSource {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    };
  }
  const { createRoot } = await import("react-dom/client");
  if (language) {
    const { i18n } = await import("../../src/i18n/index.ts");
    await i18n.changeLanguage(language);
  }

  async function mount(element, { radix = false } = {}) {
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(element);
    });
    return {
      container,
      root,
      async rerender(nextElement) {
        await act(async () => {
          root.render(nextElement);
        });
      },
      async unmount() {
        if (radix) {
          await closeRadixDialogs(window);
        }
        await act(async () => {
          root.unmount();
        });
        if (radix) {
          await flushRadixTimers(window);
        }
        container.remove();
      },
    };
  }

  return { window, document: window.document, createRoot, act, mount };
}

/**
 * Installs a per-test happy-dom `Window` that automatically restores every
 * touched `globalThis` property and closes `window.happyDOM` when `t` finishes
 * (or when the returned `cleanup()` is called).
 */
export async function installScopedDom(
  t,
  {
    url = "https://foundry.example/",
    language = "en",
    extraKeys = [],
    fetch,
    stubEventSource = false,
  } = {},
) {
  ensureBundlerResolver();
  const window = new Window({ url });
  const keys = [...new Set([...DEFAULT_DOM_KEYS, ...extraKeys])];
  const descriptors = new Map();
  const setGlobal = (key, value) => {
    if (!descriptors.has(key)) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };
  for (const key of keys) {
    const value = key === "window" ? window : window[key];
    if (value === undefined) continue;
    setGlobal(key, value);
  }
  setGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  setGlobal("requestAnimationFrame", window.requestAnimationFrame.bind(window));
  setGlobal("cancelAnimationFrame", window.cancelAnimationFrame.bind(window));
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (fetch !== undefined) setGlobal("fetch", fetch);
  if (stubEventSource) {
    setGlobal(
      "EventSource",
      class NoopEventSource {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
  }
  const { createRoot } = await import("react-dom/client");
  let i18n;
  if (language) {
    ({ i18n } = await import("../../src/i18n/index.ts"));
    await i18n.changeLanguage(language);
  }
  const mounted = [];
  async function mount(element, { radix = false } = {}) {
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(element);
    });
    const handle = {
      container,
      root,
      async rerender(nextElement) {
        await act(async () => {
          root.render(nextElement);
        });
      },
      async unmount() {
        if (radix) await closeRadixDialogs(window);
        await act(async () => {
          root.unmount();
        });
        if (radix) await flushRadixTimers(window);
        container.remove();
      },
    };
    mounted.push(handle);
    return handle;
  }

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    while (mounted.length > 0) {
      const handle = mounted.pop();
      try {
        await handle.unmount();
      } catch {
        // Ignore if test already unmounted manually.
      }
    }
    for (const [key, desc] of descriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
    await window.happyDOM.close();
  }
  if (t?.after) t.after(cleanup);
  return {
    window,
    document: window.document,
    createRoot,
    act,
    i18n,
    mount,
    cleanup,
  };
}

/**
 * Installs a JSON-friendly `globalThis.fetch` mock and records every request.
 * `handler(method, url, body, init)` returns either a `Response`, a plain JSON
 * payload (status 200), or `undefined` (404).
 */
export function mockJsonFetch(handler, baseUrl = "https://foundry.example") {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), baseUrl);
    const method = (init.method ?? "GET").toUpperCase();
    let body;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, path: url.pathname, query: url.searchParams, body });
    const result = await handler(method, url, body, init);
    if (result instanceof Response) return result;
    if (result === undefined) {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = previous;
    },
  };
}
