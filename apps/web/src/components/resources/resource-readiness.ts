import type {
  ResourceBackend,
  ResourceReadiness,
} from "@bd777/foundry-protocol";
import { i18n } from "../../i18n";

/** Backends with the remotely operated ones first. */
export function leadingBackendsFirst(
  backends: readonly ResourceBackend[],
): ResourceBackend[] {
  return [
    ...backends.filter((backend) => backend.mode === "remote_ops"),
    ...backends.filter((backend) => backend.mode !== "remote_ops"),
  ];
}

/** Localize known setup gaps and preserve other detector explanations. */
export function readinessText(readiness: ResourceReadiness): string {
  if (readiness.ready) {
    const level = i18n.t(`resources:levels.${readiness.level}`, {
      defaultValue: readiness.level,
    });
    return i18n.t("resources:readiness.ready", { level });
  }
  const translated = (readiness.missing ?? [])
    .map((code) => i18n.t(`resources:missing.${code}`, { defaultValue: "" }))
    .filter(Boolean)
    .join(", ");
  const reason = translated || readiness.reason;
  return reason
    ? i18n.t("resources:readiness.withReason", { reason })
    : i18n.t("resources:readiness.notReady");
}

/** "foundry-worker 0.9.1 (detected)", "cua-driver (operated through Foundry)". */
export function backendLabel(backend: ResourceBackend): string {
  const name = backend.version
    ? i18n.t("resources:backend.named", {
        id: backend.id,
        version: backend.version,
      })
    : backend.id;
  return i18n.t("resources:backend.withMode", {
    name,
    mode: i18n.t(`resources:backend.${backend.mode}`, {
      defaultValue: backend.mode,
    }),
  });
}

/** What is missing, in words: "Accessibility permission, …". */
export function missingText(missing: readonly string[]): string {
  return missing
    .map((code) => i18n.t(`resources:missing.${code}`, { defaultValue: code }))
    .join(", ");
}
