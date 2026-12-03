import type { NativeCli } from "@bd777/foundry-protocol";
import { useTranslation } from "react-i18next";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { HelpHint } from "../../components/ui/help-hint";
import { InfoRow } from "../../components/ui/info-row";
import { Subheading } from "../../components/ui/subheading";

export function AgentRuntimeStatus({
  cli,
  selfUpdating = false,
  online,
  busy,
  onCheck,
}: {
  cli: NativeCli;
  selfUpdating?: boolean;
  online: boolean;
  busy: boolean;
  onCheck: () => void;
}) {
  const { t } = useTranslation("profiles");
  const update = cli.update;
  return (
    <section className="grid min-w-0 content-start gap-2.5">
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Subheading as="h4" size="group">
            {t("runtimeUpdates.title")}
          </Subheading>
          <HelpHint label={t("runtimeUpdates.policyLabel")}>
            {t(
              selfUpdating
                ? "runtimeUpdates.selfUpdating"
                : "runtimeUpdates.policy",
            )}
          </HelpHint>
        </div>
        {!selfUpdating ? (
          <Button
            size="sm"
            variant="secondary"
            busy={busy}
            disabled={!online}
            onClick={onCheck}
          >
            {busy ? t("runtimeUpdates.checking") : t("runtimeUpdates.check")}
          </Button>
        ) : null}
      </header>
      <div className="grid min-w-0">
        <InfoRow
          density="compact"
          variant="keyValue"
          label={t("runtimeUpdates.current")}
        >
          <code>{cli.version ?? "—"}</code>
        </InfoRow>
        <InfoRow
          density="compact"
          variant="keyValue"
          label={t("runtimeUpdates.path")}
          endClassName="max-w-[65%]"
        >
          <code className="truncate" title={cli.path ?? undefined}>
            {cli.path ?? "—"}
          </code>
        </InfoRow>
        {!selfUpdating ? (
          <InfoRow
            density="compact"
            variant="keyValue"
            label={t("runtimeUpdates.target")}
          >
            <code>{update?.target ?? "—"}</code>
          </InfoRow>
        ) : null}
        {update?.sdkTarget ? (
          <InfoRow
            density="compact"
            variant="keyValue"
            label={t("runtimeUpdates.sdk")}
          >
            <code>{update.sdkTarget}</code>
          </InfoRow>
        ) : null}
        {!selfUpdating ? (
          <InfoRow
            density="compact"
            variant="keyValue"
            label={t("runtimeUpdates.status")}
          >
            <span>
              {t(`runtimeUpdates.states.${update?.state ?? "unknown"}`)}
            </span>
          </InfoRow>
        ) : null}
      </div>
      {update?.detail ? (
        <Alert
          size="compact"
          tone={update.state === "failed" ? "error" : "info"}
          title={update.detail}
        />
      ) : null}
    </section>
  );
}
