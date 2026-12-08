import type { AgentModelOption, ModelOption } from "@bd777/foundry-protocol";
import { i18n } from "../i18n";
import { dateTime } from "./time-format";

export type PickerModelOption = AgentModelOption & {
  admission?: ModelOption;
};

const availabilityReasons = [
  "subscription_threshold",
  "monthly_budget",
  "budget_unmeasurable",
  "concurrency",
  "qpm",
  "tpm",
  "account_unusable",
  "account_on_hold",
  "not_signed_in",
  "provider_not_enabled",
  "device_offline",
] as const;

export function modelAdmissionDetail(option?: ModelOption): string | undefined {
  if (!option) return;
  if (option.status === "available") {
    return option.costClass === "subscription" &&
      option.usedPercent === undefined
      ? i18n.t("agents:picker.admission.unknown")
      : undefined;
  }
  const reason = i18n.t(
    `agents:picker.admission.${availabilityReasons.find((status) => status === option.status) ?? "unavailable"}`,
  );
  if (!option.resetsAt || !Number.isFinite(option.resetsAt)) return reason;
  return i18n.t("agents:picker.admission.resets", {
    reason,
    time: dateTime(new Date(option.resetsAt * 1000).toISOString()),
  });
}
