import type { AgentProfileProjection } from "@bd777/foundry-protocol";
import { accountErrorMessage } from "./account-error-message";
import { AccountUsageWindows } from "../../components/account-usage-windows";
import { useEffect, useRef } from "react";
import { Trans, useTranslation } from "react-i18next";
import { i18n } from "../../i18n";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { FormField } from "../../components/ui/form-field";
import { SelectMenu } from "../../components/ui/select-menu";
import { Badge } from "../../components/ui/badge";
import { Subheading } from "../../components/ui/subheading";
import { MutedText } from "../../components/ui/text";
import {
  checkInspection,
  resetInspectionSource,
  selectInspectionSource,
  useDeviceAccountInspection,
} from "./account-inspection-store";

export function AccountInspection({
  deviceId,
  identity,
  profileId,
  runtime,
  online,
  onChecked,
}: {
  deviceId: string;
  identity?: string;
  profileId?: string;
  runtime: AgentProfileProjection["runtime"];
  online: boolean;
  /** A new read also refreshed the device's agents on the server. */
  onChecked: () => Promise<void>;
}) {
  const { t } = useTranslation("profiles");
  const snapshot = useDeviceAccountInspection(
    deviceId,
    runtime,
    online,
    identity,
    profileId,
  );
  // Reads restored from an earlier mount are not new; only later ones are.
  const seenChecks = useRef(snapshot.accepted);
  useEffect(() => {
    if (snapshot.accepted === seenChecks.current) return;
    seenChecks.current = snapshot.accepted;
    void onChecked();
  }, [onChecked, snapshot.accepted]);

  // Identity for the configuration IN VIEW comes from that configuration's own
  // read (a response echoes the source set as it existed when checked), with
  // the store's last-accepted identity as fallback only — never from sorting
  // cached reads by checkedAt, which ties across same-second responses.
  const viewedSource = snapshot.selectedSource || snapshot.executionSource;
  const viewedResult = viewedSource
    ? snapshot.results[viewedSource]
    : undefined;
  const sources = viewedResult?.sources ?? snapshot.sources;
  const executionSource =
    viewedResult?.executionSource ?? snapshot.executionSource;
  const result = viewedResult;
  const sourceMissing =
    !!viewedSource && sources.length > 0 && !sources.includes(viewedSource);
  const errorKey = snapshot.selectedSource ?? "";
  const error = snapshot.errors[errorKey] ?? snapshot.errors[viewedSource];
  const loadingTarget = snapshot.loadingSource;
  const loading =
    loadingTarget !== undefined &&
    (loadingTarget === viewedSource ||
      (!snapshot.selectedSource && loadingTarget === ""));

  function checkCurrent() {
    checkInspection(
      deviceId,
      runtime,
      viewedSource || undefined,
      identity,
      profileId,
    );
  }
  function backToExecution() {
    if (!executionSource) return;
    if (snapshot.results[executionSource])
      resetInspectionSource(
        deviceId,
        runtime,
        executionSource,
        identity,
        profileId,
      );
    else
      selectInspectionSource(
        deviceId,
        runtime,
        executionSource,
        identity,
        profileId,
      );
  }

  const checkLabel = t(
    runtime === "antigravity"
      ? "inspection.checkIdentity"
      : "inspection.checkAccount",
  );
  const busyLabel = t("inspection.checking");

  return (
    <section
      className="fdy-account-inspection grid min-w-0 content-start gap-3"
      aria-label={t("inspection.sectionLabel", { runtime })}
      aria-busy={loading}
    >
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <Subheading as="h4" size="group">
          {t("inspection.title")}
        </Subheading>
        <Button
          size="sm"
          variant="secondary"
          busy={loading}
          disabled={!online}
          aria-label={checkLabel}
          onClick={checkCurrent}
        >
          {loading ? busyLabel : checkLabel}
        </Button>
      </header>
      {!online ? (
        <MutedText role="status">{t("inspection.offline")}</MutedText>
      ) : null}
      {error ? (
        <Alert
          actions={
            <Button size="sm" variant="secondary" onClick={checkCurrent}>
              {t("inspection.retry")}
            </Button>
          }
          size="compact"
          title={accountErrorMessage(error)}
          tone="warning"
        />
      ) : null}
      {result ? (
        <div className="grid gap-3" aria-live="polite">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone={result.status === "verified" ? "online" : "neutral"}>
              {t(`inspection.status.${result.status}`)}
            </Badge>
            <span className="text-ink">
              {result.accountLabel ||
                (runtime === "antigravity" && result.status === "verified"
                  ? t("inspection.identityUnavailable")
                  : "")}
              {result.plan ? ` · ${result.plan}` : ""}
            </span>
          </div>
          {result.message ? (
            <MutedText>{accountErrorMessage(result.message)}</MutedText>
          ) : null}
          <AccountUsageWindows windows={result.usage} />
          {sourceMissing ? (
            <MutedText role="status">
              <Trans
                ns="profiles"
                i18nKey={
                  result.status === "unavailable"
                    ? "inspection.sourceGoneUnavailable"
                    : "inspection.sourceGoneStale"
                }
                values={{ source: viewedSource }}
                components={{ code: <code className="font-mono text-2xs" /> }}
              />
            </MutedText>
          ) : null}
          {sources.length > 1 ? (
            <FormField>
              <span>{t("inspection.inspectAnother")}</span>
              <SelectMenu
                ariaLabel={t("inspection.inspectLabel")}
                disabled={loading}
                value={viewedSource}
                options={sources.map((source) => ({
                  value: source,
                  label: source,
                  meta:
                    source === executionSource
                      ? t("inspection.usedByFoundry")
                      : t("inspection.otherApp"),
                }))}
                onChange={(source) =>
                  selectInspectionSource(
                    deviceId,
                    runtime,
                    source,
                    identity,
                    profileId,
                  )
                }
              />
            </FormField>
          ) : null}
          {sourceMissing && executionSource ? (
            <Button
              size="sm"
              variant="secondary"
              className="justify-self-start"
              onClick={backToExecution}
            >
              {t("inspection.backToFoundry")}
            </Button>
          ) : null}
          <MutedText
            as="div"
            tone="faint"
            className="grid gap-0.5 text-2xs leading-relaxed [&_code]:font-mono [&_code]:text-ink-muted"
          >
            <span>
              <Trans
                ns="profiles"
                i18nKey="inspection.foundryUses"
                values={{ source: executionSource }}
                components={{ code: <code /> }}
              />
              {result.source !== executionSource
                ? t("inspection.viewingOther")
                : ""}
            </span>
            <span>
              {t("inspection.lastChecked", {
                time: new Date(result.checkedAt).toLocaleTimeString(
                  i18n.language,
                ),
              })}
            </span>
          </MutedText>
        </div>
      ) : sourceMissing ? (
        <div className="grid gap-3" aria-live="polite">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone="neutral">
              {t("inspection.configurationUnavailable")}
            </Badge>
          </div>
          <MutedText role="status">
            <Trans
              ns="profiles"
              i18nKey="inspection.fallback"
              values={{ source: viewedSource }}
              components={{ code: <code className="font-mono text-2xs" /> }}
            />
          </MutedText>
          {executionSource ? (
            <Button
              size="sm"
              variant="secondary"
              className="justify-self-start"
              onClick={backToExecution}
            >
              {t("inspection.backToFoundry")}
            </Button>
          ) : null}
          <MutedText
            as="div"
            tone="faint"
            className="text-2xs leading-relaxed [&_code]:font-mono [&_code]:text-ink-muted"
          >
            <Trans
              ns="profiles"
              i18nKey="inspection.foundryUses"
              values={{ source: executionSource }}
              components={{ code: <code /> }}
            />
          </MutedText>
        </div>
      ) : online && loading ? (
        <MutedText role="status">{t("inspection.asking")}</MutedText>
      ) : null}
    </section>
  );
}
