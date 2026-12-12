import { toast } from "../../components/ui/toast";
import { FieldHint } from "../../components/ui/field";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  PersonalAgentRunControl,
  PersonalAgentRunSnapshot,
  WorkspaceProjection,
  DeviceProjection,
} from "@bd777/foundry-protocol";
import { stopPersonalAgentRun } from "../../api";
import { assistantRuns, useLive, useLiveRefresh } from "../../live";
import { Button } from "../../components/ui/button";
import { Alert } from "../../components/ui/alert";
import { serverErrorText } from "../../lib/errors";
import { navigateToChat } from "../../lib/in-app-navigation";
import { SettingsGroup } from "./settings-field";
import { PaMuted } from "./pa-muted";
import { DividedList } from "../../components/ui/divided-list";
import { ButtonRow } from "../../components/ui/button-row";
const noRuns: PersonalAgentRunControl[] = [];
const noSnapshots: PersonalAgentRunSnapshot[] = [];

export function RoleRuns({
  assistantId,
  workspaces,
  devices,
}: {
  assistantId?: string;
  workspaces: WorkspaceProjection[];
  devices: DeviceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  // Read every few seconds by the live resource while a run is monitored.
  const params = { assistantId };
  const { data, error: readError } = useLive(assistantRuns, params);
  const read = useLiveRefresh(assistantRuns, params);
  const runs = data?.runs ?? noRuns;
  const snapshots = data?.snapshots ?? noSnapshots;
  const [actionError, setActionError] = useState("");
  const error = readError ? serverErrorText(readError) : actionError;
  const [busy, setBusy] = useState("");
  async function stop(run: PersonalAgentRunControl) {
    setBusy(run.id);
    setActionError("");
    try {
      await stopPersonalAgentRun(assistantId, run.id);
      await read();
    } catch (e) {
      toast({
        tone: "error",
        title: t("runs.failed"),
        description: serverErrorText(e),
      });
    } finally {
      setBusy("");
    }
  }
  return (
    <SettingsGroup title={t("runs.title")}>
      <FieldHint>{t("runs.boundaries")}</FieldHint>
      {error ? (
        <Alert tone="error" title={t("runs.failed")}>
          {error}
        </Alert>
      ) : null}
      <Button
        size="sm"
        onClick={() =>
          void read().catch((e) => setActionError(serverErrorText(e)))
        }
      >
        {t("runs.refresh")}
      </Button>
      <DividedList density="cozy">
        {[
          ...runs.filter((r) =>
            ["monitoring", "stop_requested"].includes(r.state),
          ),
          ...runs
            .filter((r) => !["monitoring", "stop_requested"].includes(r.state))
            .slice(0, 30),
        ].map((run) => {
          const snapshot = snapshots.find((s) => s.id === run.snapshotId);
          const state =
            run.state === "monitoring"
              ? t("runs.monitoring")
              : run.state === "stop_requested"
                ? t("runs.stopRequested")
                : run.state === "stopped"
                  ? t("runs.stopped")
                  : run.state === "input_moved"
                    ? t("runs.inputMoved")
                    : t("runs.settled");
          return (
            <li key={run.id} className="grid min-w-0 gap-1.5 wrap-anywhere">
              <p>
                {isFlow(run.role)
                  ? t(`settings.models.flows.${run.role}.title`)
                  : run.role}{" "}
                · {state}
              </p>
              {run.waitingReason ? (
                <FieldHint>
                  {t(`runs.waitReasons.${run.waitingReason}` as never, {
                    defaultValue: run.waitingReason,
                  })}
                </FieldHint>
              ) : null}
              {snapshot ? (
                <>
                  <FieldHint>
                    {t("runs.configuration", {
                      account: snapshot.profileId,
                      model: snapshot.model || t("runs.defaultValue"),
                      effort: snapshot.effort || t("runs.defaultValue"),
                      device:
                        devices.find((d) => d.id === snapshot.deviceId)
                          ?.label ?? snapshot.deviceId,
                      workspace:
                        workspaces.find((w) => w.id === snapshot.workspaceId)
                          ?.name ?? snapshot.workspaceId,
                    })}
                  </FieldHint>
                  <FieldHint>{t("runs.requestedOnly")}</FieldHint>
                </>
              ) : null}
              {run.stopReason ? (
                <p>{t("runs.reason", { reason: run.stopReason })}</p>
              ) : null}
              <ButtonRow gap="wide">
                <Button
                  size="sm"
                  onClick={() =>
                    navigateToChat(run.sessionId, snapshot?.workspaceId)
                  }
                >
                  {t("runs.open")}
                </Button>
                <Button
                  size="sm"
                  disabled={Boolean(busy) || run.state !== "monitoring"}
                  onClick={() => void stop(run)}
                >
                  {run.state === "stop_requested"
                    ? t("runs.stopRequested")
                    : t("runs.stopInput")}
                </Button>
              </ButtonRow>
            </li>
          );
        })}
      </DividedList>
      {runs.length === 0 ? <PaMuted>{t("runs.empty")}</PaMuted> : null}
    </SettingsGroup>
  );
}

/** A run role the settings name as one of the assistant's flows (§g). */
function isFlow(
  role: string,
): role is "coordinator" | "executor" | "digest" | "memory" | "governance" {
  return ["coordinator", "executor", "digest", "memory", "governance"].includes(
    role,
  );
}
