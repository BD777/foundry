import type { AgentProfileProjection } from "@bd777/foundry-protocol";
import { useTranslation } from "react-i18next";
import type { AgentModelOption } from "@bd777/foundry-protocol";
import type { CreateAgentProfileInput } from "../../api-types";
import { cn } from "../../lib/cn";
import { FormField } from "../ui/form-field";
import { SelectMenu } from "../ui/select-menu";
import {
  antigravityPermissionOptions,
  claudeEffortOptions,
  claudePermissionOptions,
  codexApprovalOptions,
  codexEffortOptions,
  codexSandboxOptions,
  codexSpeedOptions,
} from "../../lib/runtime-options";
import { antigravityEffortOptions, catalogModel } from "../../lib/agent-effort";

type Values = Pick<
  CreateAgentProfileInput,
  | "antigravityEffort"
  | "antigravityPermissionMode"
  | "claudeEffort"
  | "claudePermissionMode"
  | "codexReasoningEffort"
  | "codexSandboxMode"
  | "codexApprovalPolicy"
  | "codexSpeed"
>;

/**
 * Shared by device accounts and model provider editors. Codex offers the
 * efforts of the model's own catalog entry: `catalog` is what the device read,
 * `model` the chosen model (blank: the account's default).
 */
export function RuntimeDefaultFields({
  runtime,
  value,
  onChange,
  insideDialog = false,
  inherit = false,
  catalog = [],
  model = "",
}: {
  runtime: AgentProfileProjection["runtime"];
  value: Values;
  onChange: (patch: Values) => void;
  insideDialog?: boolean;
  inherit?: boolean;
  catalog?: AgentModelOption[];
  model?: string;
}) {
  const { t } = useTranslation("agents");
  const acpEfforts = antigravityEffortOptions(catalogModel(catalog, model));
  const fields =
    runtime === "antigravity"
      ? [
          ...(acpEfforts.length
            ? [
                {
                  field: "antigravityEffort" as const,
                  label: t("controls.effort"),
                  options: acpEfforts,
                },
              ]
            : []),
          {
            field: "antigravityPermissionMode" as const,
            label: t("controls.permissions"),
            options: antigravityPermissionOptions(),
          },
        ]
      : runtime === "claude"
        ? [
            {
              field: "claudeEffort" as const,
              label: t("defaults.claudeEffort"),
              options: claudeEffortOptions(),
            },
            {
              field: "claudePermissionMode" as const,
              label: t("defaults.claudePermission"),
              options: claudePermissionOptions(),
            },
          ]
        : [
            {
              field: "codexReasoningEffort" as const,
              label: t("defaults.codexEffort"),
              options: codexEffortOptions(catalogModel(catalog, model)),
            },
            {
              field: "codexSandboxMode" as const,
              label: t("defaults.codexSandbox"),
              options: codexSandboxOptions(),
            },
            {
              field: "codexApprovalPolicy" as const,
              label: t("defaults.codexApproval"),
              options: codexApprovalOptions(),
            },
            {
              field: "codexSpeed" as const,
              label: t("defaults.codexSpeed"),
              options: codexSpeedOptions(),
            },
          ];
  return (
    <div
      className={cn(
        "grid gap-x-4 gap-y-4",
        fields.length > 1
          ? "grid-cols-2 max-[520px]:grid-cols-1"
          : "grid-cols-1",
      )}
    >
      {fields.map(({ field, label, options }) => (
        <FormField key={field}>
          <span>{label}</span>
          <SelectMenu
            ariaLabel={label}
            insideDialog={insideDialog}
            value={
              value[field] ??
              (field === "antigravityPermissionMode" && !inherit
                ? "bypassPermissions"
                : "")
            }
            options={
              inherit
                ? [
                    { value: "", label: t("defaults.foundryDefault") },
                    ...options,
                  ]
                : options
            }
            onChange={(next) => onChange({ [field]: next || undefined })}
          />
        </FormField>
      ))}
    </div>
  );
}
