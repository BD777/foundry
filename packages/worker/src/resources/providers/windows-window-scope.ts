import { randomUUID } from "node:crypto";
import type { ResourceAction } from "@bd777/foundry-protocol";
import {
  approvedWindowsWindow,
  sameWindow,
  type WindowsWindow,
} from "../cua-driver-windows.js";
import { ProviderError } from "../provider.js";
import type { McpToolResult } from "./mcp-stdio.js";

const actions = new Set([
  "list_windows",
  "select_window",
  "screenshot",
  "get_ui_tree",
  "find_elements",
  "click",
  "type_text",
  "wait",
]);

type Call = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<McpToolResult>;
type ApprovedWindow = typeof approvedWindowsWindow;

export class WindowsWindowScope {
  private selected?: WindowsWindow;
  private elements = new Set<string>();
  private frame?: {
    id: string;
    captureId: string;
    at: number;
    width: number;
    height: number;
  };

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly call: Call,
    private readonly approved: ApprovedWindow,
  ) {}

  private clearObservation(): void {
    this.elements.clear();
    this.frame = undefined;
  }

  async prepare(
    action: ResourceAction,
    signal: AbortSignal,
  ): Promise<ResourceAction> {
    if (!actions.has(action.op))
      throw new ProviderError(
        "backend_unsupported",
        `${action.op} is unavailable for Windows window control`,
      );
    const args = action.args ?? {};
    if (
      args.scope !== undefined ||
      (args.delivery_mode != null && args.delivery_mode !== "background")
    )
      throw new ProviderError(
        "backend_unsupported",
        "Windows Computer Use allows background delivery to an approved window only",
      );
    if (action.op === "wait") return action;
    if (action.op === "select_window") {
      this.selected = undefined;
      this.clearObservation();
      return action;
    }
    if (action.op === "list_windows") return action;
    let allowed: WindowsWindow;
    try {
      const capture =
        action.op === "screenshot" ||
        (action.op === "get_ui_tree" && args.include_screenshot === true);
      allowed = await this.approved(this.env, signal, capture);
    } catch (error) {
      this.clearObservation();
      throw error;
    }
    if (!this.selected || !sameWindow(this.selected, allowed)) {
      this.selected = undefined;
      this.clearObservation();
      throw new ProviderError(
        "target_required",
        "Select the currently approved window first",
      );
    }
    this.checkTarget(args, allowed);
    if (action.op === "type_text" && typeof args.element_token !== "string")
      throw new ProviderError(
        "backend_unsupported",
        "Background typing on Windows needs a fresh element_token for a writable UI Automation control",
      );
    if (
      action.op === "click" &&
      (args.modifier !== undefined ||
        (args.button != null && args.button !== "left") ||
        (args.count != null && args.count !== 1))
    )
      throw new ProviderError(
        "backend_unsupported",
        "Windows window control supports a single left click without modifiers",
      );
    if (typeof args.element_token === "string") {
      if (args.x !== undefined || args.y !== undefined)
        throw new ProviderError(
          "invalid_args",
          "Supply an element_token or a pixel point",
        );
      if (!this.elements.has(args.element_token))
        throw new ProviderError(
          "stale_element_token",
          "Read the approved window's UI tree again and use an element_token from that result",
        );
    }
    return {
      ...action,
      args: { ...args, pid: allowed.pid, window_id: allowed.window_id },
    };
  }

  private checkTarget(
    args: Record<string, unknown>,
    allowed: WindowsWindow,
  ): void {
    if (
      (args.pid != null && args.pid !== allowed.pid) ||
      (args.window_id != null && args.window_id !== allowed.window_id)
    )
      throw new ProviderError(
        "window_not_approved",
        "This PID and HWND are outside the window approved on the device",
      );
  }

  async list(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolResult> {
    const allowed = await this.approved(this.env, signal);
    if (args.pid != null && args.pid !== allowed.pid)
      return { structuredContent: { windows: [] } };
    const result = await this.call(
      "list_windows",
      { pid: allowed.pid, on_screen_only: true },
      signal,
    );
    const windows = result.structuredContent?.windows;
    if (result.isError || !Array.isArray(windows))
      throw new ProviderError(
        "backend_unavailable",
        "The pinned driver could not enumerate the approved window",
      );
    const record = windows.find(
      (window) =>
        window?.pid === allowed.pid &&
        window.window_id === allowed.window_id &&
        window.is_on_screen === true &&
        window.minimized === false,
    );
    const live = await this.approved(this.env, signal);
    if (!sameWindow(live, allowed))
      throw new ProviderError(
        "target_changed",
        "Window approval changed during enumeration",
      );
    if (!record)
      throw new ProviderError(
        "background_unavailable",
        "The approved window is unavailable on the current Windows desktop",
      );
    const { title, bounds } = record;
    return {
      structuredContent: {
        windows: [
          {
            pid: allowed.pid,
            window_id: allowed.window_id,
            process_name: allowed.processName,
            title,
            bounds,
            is_on_screen: true,
            minimized: false,
          },
        ],
      },
    };
  }

  async select(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolResult> {
    this.clearObservation();
    const allowed = await this.approved(this.env, signal);
    this.checkTarget(args, allowed);

    const result = await this.call(
      "get_window_state",
      {
        pid: allowed.pid,
        window_id: allowed.window_id,
        include_screenshot: false,
        include_accessibility_tree: true,
        tree_format: "elements",
        max_elements: 250,
      },
      signal,
    );
    await this.verifyResult(allowed, result, signal);
    if (!result.isError) {
      this.selected = allowed;
      this.observe(result);
      result.structuredContent = {
        ...result.structuredContent,
        foundry_window_scope: {
          pid: allowed.pid,
          window_id: allowed.window_id,
          process_name: allowed.processName,
          default_delivery: "background",
          coordinates:
            "Take a screenshot and pass its frameId as frame_id for a pixel click.",
        },
      };
    }
    return result;
  }

  private async verifyResult(
    allowed: WindowsWindow,
    result: McpToolResult,
    signal: AbortSignal,
    capture = false,
  ): Promise<void> {
    const live = await this.approved(this.env, signal, capture);
    if (
      !sameWindow(live, allowed) ||
      (!result.isError &&
        (result.structuredContent?.pid !== live.pid ||
          result.structuredContent?.window_id !== live.window_id))
    )
      throw new ProviderError(
        "target_changed",
        "The driver observation could not be bound to the approved window",
      );
  }

  async invoke(
    action: ResourceAction,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolResult> {
    if (action.op === "list_windows") return this.list(args, signal);
    const selected = this.selected;
    if (!selected)
      throw new ProviderError(
        "target_required",
        "Select the approved window first",
      );
    const frame = this.frame;
    this.clearObservation();
    if (
      tool === "click" &&
      typeof args.x === "number" &&
      typeof args.y === "number"
    ) {
      if (
        !frame ||
        action.args?.frame_id !== frame.id ||
        Date.now() - frame.at > 30_000
      )
        throw new ProviderError(
          "stale_frame",
          "Take a fresh window screenshot and pass its frameId as frame_id",
        );
      if (
        args.x < 0 ||
        args.y < 0 ||
        args.x >= frame.width ||
        args.y >= frame.height
      )
        throw new ProviderError(
          "invalid_args",
          "Click coordinates must be inside the captured window image",
        );
      args.capture_id = frame.captureId;
    }
    // The pinned MCP defaults to Markdown, which omits the structured
    // element tokens used to fence input to the current observation.
    if (tool === "get_window_state" && args.include_accessibility_tree === true)
      args.tree_format = "elements";
    const result = await this.call(tool, args, signal);
    if (tool === "get_window_state") {
      await this.verifyResult(
        selected,
        result,
        signal,
        args.include_screenshot === true,
      );
      if (
        !result.isError &&
        args.include_screenshot &&
        !result.content?.some((block) => block.type === "image")
      )
        throw new ProviderError(
          "background_unavailable",
          "The driver could not capture an image of the approved window",
        );
      this.observe(result);
    }
    return result;
  }

  private observe(result: McpToolResult): void {
    if (result.isError) return;
    const state = result.structuredContent;
    if (!state) return;
    if (Array.isArray(state.elements))
      for (const item of state.elements)
        if (typeof item?.element_token === "string")
          this.elements.add(item.element_token);
    if (!result.content?.some((block) => block.type === "image")) return;
    const { capture_id, screenshot_width, screenshot_height } = state;
    if (
      typeof capture_id !== "string" ||
      !capture_id ||
      typeof screenshot_width !== "number" ||
      !Number.isSafeInteger(screenshot_width) ||
      screenshot_width <= 0 ||
      typeof screenshot_height !== "number" ||
      !Number.isSafeInteger(screenshot_height) ||
      screenshot_height <= 0
    )
      throw new ProviderError(
        "backend_unsupported",
        "The driver did not provide a capture ID and pixel dimensions",
      );
    const id = `frame_${randomUUID()}`;
    this.frame = {
      id,
      captureId: capture_id,
      at: Date.now(),
      width: screenshot_width,
      height: screenshot_height,
    };
    state.foundry_frame_id = id;
  }
}

export const createWindowsWindowScope = (
  env: NodeJS.ProcessEnv,
  call: Call,
  approved: ApprovedWindow = approvedWindowsWindow,
): WindowsWindowScope => new WindowsWindowScope(env, call, approved);
