import {
  ChevronDown,
  Lock,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type {
  AgentModelOption,
  ClaudeEffort,
  ClaudePermissionMode,
  CodexApprovalPolicy,
  CodexReasoningEffort,
  CodexSandboxMode,
  CodexSpeed,
} from "@bd777/foundry-protocol";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { Button } from "../ui/button";
import { DropdownMenuPanel } from "../ui/row-menu-parts";
import { Tooltip } from "../ui/tooltip";
import { AgentAccessOptions } from "./agent-runtime-access-options";
import {
  describeModelAndEffort,
  describePermission,
  type ControlledRuntime,
} from "./agent-runtime-labels";
import {
  AgentSettingsPanels,
  type SettingsPanel,
} from "./agent-runtime-settings-panels";

/** The two composer triggers: a quiet pill that shrinks before Send does. */
const triggerClass =
  "h-8.5 items-center gap-1.5 rounded-full bg-transparent px-2 py-0 text-xs font-[560] leading-none text-ink hover:bg-control-ghost-hover aria-expanded:bg-control-ghost-hover";

/**
 * The menus' surface. Radix positions its wrapper, so the panel itself is
 * only relative and bounded by the room the menu was given.
 */
const popoverClass =
  "relative z-50 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto rounded-xl bg-panel text-ink shadow-floating";

/**
 * Whether the chat about to start is private: a toggle beside the
 * permissions, disabled with the reason its device cannot run one.
 */
export interface ComposerPrivateMode {
  on: boolean;
  onChange: (on: boolean) => void;
  disabledReason?: string;
}

export interface AgentRuntimeControlsProps {
  showPermissions?: boolean;
  /** A new chat may start private; absent: no toggle. */
  privateMode?: ComposerPrivateMode;
  /**
   * The workspace is read-only for this chat (a private one, or a new chat
   * about to start private): its sandbox refuses every write whatever the
   * runtime's permission mode, so the permissions show as one plain label.
   */
  readOnlyWorkspace?: boolean;
  disabled?: boolean;
  side?: "top" | "bottom";
  antigravityEffort?: string;
  antigravityPermissionMode?: string;
  onAntigravityPermissionModeChange?: (value: string) => void;
  onAntigravityEffortChange?: (value: string) => void;
  claudeEffort: ClaudeEffort | "";
  claudePermissionMode: ClaudePermissionMode;
  codexApprovalPolicy: CodexApprovalPolicy;
  codexReasoningEffort: CodexReasoningEffort | "";
  codexSandboxMode: CodexSandboxMode;
  codexSpeed: CodexSpeed;
  modelLoadFailed: boolean;
  modelLoading: boolean;
  modelOptions: AgentModelOption[];
  modelValue: string;
  onClaudeEffortChange: (value: ClaudeEffort | "") => void;
  onClaudePermissionModeChange: (value: ClaudePermissionMode) => void;
  onCodexApprovalPolicyChange: (value: CodexApprovalPolicy) => void;
  onCodexReasoningEffortChange: (value: CodexReasoningEffort | "") => void;
  onCodexSandboxModeChange: (value: CodexSandboxMode) => void;
  onCodexSpeedChange: (value: CodexSpeed) => void;
  onMenuOpenChange?: (open: boolean) => void;
  onModelChange: (value: string) => void;
  onResetControls: () => void;
  /** Re-runs the native metadata discovery; keeps the menu open while loading. */
  onRetryModels?: () => void;
  selectedRuntime: ControlledRuntime;
}

export function AgentRuntimeControls(props: AgentRuntimeControlsProps) {
  const { disabled = false, onMenuOpenChange } = props;
  const showPermissions =
    props.selectedRuntime === "antigravity"
      ? props.onAntigravityPermissionModeChange !== undefined &&
        (props.showPermissions ?? true)
      : (props.showPermissions ?? true);
  const [accessOpen, setAccessOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    onMenuOpenChange?.(accessOpen || settingsOpen);
  }, [accessOpen, onMenuOpenChange, settingsOpen]);

  useEffect(() => {
    if (!showPermissions || disabled) setAccessOpen(false);
    if (disabled) setSettingsOpen(false);
  }, [disabled, showPermissions]);

  return (
    <>
      {showPermissions && props.readOnlyWorkspace ? (
        <ReadOnlyWorkspaceLabel />
      ) : showPermissions ? (
        <AccessMenu
          controls={props}
          open={accessOpen}
          onOpenChange={(open) => {
            setAccessOpen(open);
            if (open) setSettingsOpen(false);
          }}
        />
      ) : null}
      {props.privateMode ? (
        <PrivateModeToggle disabled={disabled} mode={props.privateMode} />
      ) : null}
      <div className="min-w-1 flex-auto @max-[660px]/fdy-composer:min-w-0" />
      <SettingsMenu
        controls={props}
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (open) setAccessOpen(false);
        }}
      />
    </>
  );
}

interface MenuProps {
  controls: AgentRuntimeControlsProps;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** The permissions menu: the runtime's access, sandbox and approval. */
function AccessMenu({ controls, open, onOpenChange }: MenuProps) {
  const { t } = useTranslation("agents");
  const permission = describePermission({
    runtime: controls.selectedRuntime,
    antigravityPermissionMode: controls.antigravityPermissionMode,
    claudePermissionMode: controls.claudePermissionMode,
    codexSandboxMode: controls.codexSandboxMode,
  });
  return (
    <div className="relative min-w-0 flex-initial">
      <DropdownMenu.Root modal={false} open={open} onOpenChange={onOpenChange}>
        <DropdownMenu.Trigger asChild>
          <Button
            aria-label={permission.triggerDescription}
            title={permission.triggerDescription}
            disabled={controls.disabled ?? false}
            className={cn(
              triggerClass,
              "fdy-chat-access-trigger min-w-0 data-[mode=danger]:text-error-text",
              "@max-[580px]/fdy-composer:flex-none @max-[580px]/fdy-composer:gap-0 @max-[580px]/fdy-composer:px-2.25",
            )}
            data-mode={permission.danger ? "danger" : "normal"}
            variant="ghost"
          >
            <ShieldAlert className="flex-none" size={16} />
            <span className="min-w-0 truncate @max-[580px]/fdy-composer:hidden">
              {permission.triggerLabel}
            </span>
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenuPanel
            aria-label={t("controls.permissions")}
            side={controls.side ?? "top"}
            sideOffset={12}
            align="start"
            collisionPadding={12}
            className={cn(
              popoverClass,
              "w-[min(480px,calc(100vw-48px))] p-3.5",
            )}
          >
            <AgentAccessOptions
              antigravityPermissionMode={controls.antigravityPermissionMode}
              onAntigravityPermissionChange={(value) => {
                controls.onAntigravityPermissionModeChange?.(value);
                onOpenChange(false);
              }}
              claudePermission={permission.claudePermission}
              codexApprovalPolicy={controls.codexApprovalPolicy}
              codexSandboxMode={controls.codexSandboxMode}
              onClaudePermissionChange={(value) => {
                controls.onClaudePermissionModeChange(value);
                onOpenChange(false);
              }}
              onCodexApprovalPolicyChange={controls.onCodexApprovalPolicyChange}
              onCodexSandboxModeChange={controls.onCodexSandboxModeChange}
              selectedRuntime={controls.selectedRuntime}
            />
          </DropdownMenuPanel>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}

/** What stands for the permissions menu while the workspace is read-only. */
function ReadOnlyWorkspaceLabel() {
  const { t } = useTranslation("agents");
  return (
    <Tooltip content={t("controls.readOnlyWorkspaceHint")} variant="hint">
      <span
        className={cn(
          triggerClass,
          "fdy-chat-access-readonly inline-flex min-w-0 flex-initial text-ink-muted hover:bg-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(color:--fdy-accent)",
          "@max-[580px]/fdy-composer:flex-none @max-[580px]/fdy-composer:gap-0 @max-[580px]/fdy-composer:px-2.25",
        )}
        tabIndex={0}
      >
        <ShieldCheck aria-hidden="true" className="flex-none" size={16} />
        <span className="min-w-0 truncate @max-[580px]/fdy-composer:hidden">
          {t("controls.readOnlyWorkspace")}
        </span>
      </span>
    </Tooltip>
  );
}

/** The private-mode toggle: pressed while the new chat will start private. */
function PrivateModeToggle({
  disabled,
  mode,
}: {
  disabled: boolean;
  mode: ComposerPrivateMode;
}) {
  const { t } = useTranslation("agents");
  // Unavailable while on (the device went offline): it can still be turned
  // off, and says why the private chat cannot start.
  const unavailable = Boolean(mode.disabledReason) && !mode.on;
  const hint = mode.disabledReason
    ? mode.disabledReason
    : mode.on
      ? t("controls.privateOnHint")
      : t("controls.privateOffHint");
  return (
    <Button
      aria-label={t("controls.privateMode")}
      aria-pressed={mode.on}
      className={cn(
        triggerClass,
        "fdy-chat-private-toggle min-w-0 flex-none text-ink-muted data-[active=true]:bg-control-ghost-hover data-[active=true]:text-ink",
        "@max-[580px]/fdy-composer:gap-0 @max-[580px]/fdy-composer:px-2.25",
      )}
      data-active={mode.on ? "true" : "false"}
      disabled={disabled || unavailable}
      disabledReason={mode.disabledReason}
      onClick={() => mode.onChange(!mode.on)}
      title={unavailable ? undefined : hint}
      variant="ghost"
    >
      <Lock aria-hidden="true" className="flex-none" size={15} />
      <span className="min-w-0 truncate @max-[580px]/fdy-composer:hidden">
        {t("controls.privateMode")}
      </span>
    </Button>
  );
}

/** The model-and-effort menu, with the panel it shows. */
function SettingsMenu({ controls, open, onOpenChange }: MenuProps) {
  const { t } = useTranslation("agents");
  const [panel, setPanel] = useState<SettingsPanel>("main");
  const { codexSpeed, selectedRuntime } = controls;
  const view = describeModelAndEffort({
    runtime: selectedRuntime,
    antigravityEffort: controls.antigravityEffort,
    claudeEffort: controls.claudeEffort,
    codexReasoningEffort: controls.codexReasoningEffort,
    modelLoadFailed: controls.modelLoadFailed,
    modelLoading: controls.modelLoading,
    modelOptions: controls.modelOptions,
    modelValue: controls.modelValue,
  });
  const applyEffort = (value: string): void => {
    if (selectedRuntime === "antigravity") {
      controls.onAntigravityEffortChange?.(value);
      return;
    }
    if (selectedRuntime === "claude") {
      controls.onClaudeEffortChange(value as ClaudeEffort);
    } else {
      controls.onCodexReasoningEffortChange(value as CodexReasoningEffort);
    }
  };
  return (
    <div className="relative min-w-0 flex-initial">
      <DropdownMenu.Root
        modal={false}
        open={open}
        onOpenChange={(next) => {
          onOpenChange(next);
          setPanel("main");
        }}
      >
        <DropdownMenu.Trigger asChild>
          <Button
            aria-label={view.triggerDescription}
            title={view.triggerDescription}
            disabled={controls.disabled ?? false}
            className={cn(
              triggerClass,
              "fdy-chat-settings-trigger min-w-0 justify-center whitespace-nowrap",
              "@max-[660px]/fdy-composer:justify-start @max-[400px]/fdy-composer:px-2.25",
            )}
            variant="ghost"
          >
            <SlidersHorizontal
              aria-hidden="true"
              className="flex-none"
              size={15}
            />
            {selectedRuntime === "codex" && codexSpeed === "fast" ? (
              <Zap size={15} />
            ) : null}
            <span className="min-w-0 truncate @max-[400px]/fdy-composer:hidden">
              {view.modelLabel}
            </span>
            <em className="font-medium text-ink-faint not-italic @max-[580px]/fdy-composer:hidden">
              {view.effortOptions.length > 0 ? view.effortLabel : ""}
            </em>
            <ChevronDown size={15} />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenuPanel
            aria-label={t("controls.modelAndEffort")}
            side={controls.side ?? "top"}
            sideOffset={12}
            align="end"
            collisionPadding={12}
            className={cn(
              popoverClass,
              "flex min-w-75 max-w-[calc(100vw-60px)] p-2.5",
              "max-sidebar:max-w-[calc(100vw-24px)] max-[680px]:min-w-0 max-[680px]:flex-wrap",
            )}
            data-panel={panel}
          >
            <AgentSettingsPanels
              codexSpeed={codexSpeed}
              modelLoading={controls.modelLoading}
              modelOptions={controls.modelOptions}
              modelValue={controls.modelValue}
              onCodexSpeedChange={controls.onCodexSpeedChange}
              onDone={() => {
                onOpenChange(false);
                setPanel("main");
              }}
              onEffortChange={applyEffort}
              onModelChange={controls.onModelChange}
              onOpenPanel={(next) => {
                setPanel(next);
                onOpenChange(true);
              }}
              onResetControls={controls.onResetControls}
              onRetryModels={controls.onRetryModels}
              panel={panel}
              selectedRuntime={selectedRuntime}
              view={view}
            />
          </DropdownMenuPanel>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}
