import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { FeishuCardCallbackHealth } from "@bd777/foundry-protocol";
import { Alert } from "../../components/ui/alert";
import { buttonVariants } from "../../components/ui/button";
import { CompactTime } from "../../components/ui/compact-time";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";
import { useSharedNow } from "../../lib/use-shared-now";

const setupSteps = ["open", "mode", "callback", "publish"] as const;

/** How long a test notice may wait for its press before the guide says it did not arrive. */
export const probeWaitMs = 2 * 60_000;

/**
 * What became of the last test notice while card buttons are not confirmed:
 * its press is still awaited, or it did not arrive in time. Undefined when
 * none was sent, or a press came back since.
 */
export function probeState(
  health: FeishuCardCallbackHealth,
  now: number,
): "waiting" | "missed" | undefined {
  if (health.status === "working" || !health.lastProbeAt) return undefined;
  const probeAt = Date.parse(health.lastProbeAt);
  const callbackAt = health.lastCallbackAt
    ? Date.parse(health.lastCallbackAt)
    : 0;
  if (Number.isNaN(probeAt) || callbackAt >= probeAt) return undefined;
  return now - probeAt < probeWaitMs ? "waiting" : "missed";
}

/**
 * The console steps that make a Feishu app's card buttons come back, then
 * the check: the test notice's button, with `testAction` (the setting's own
 * test notice action) beside it while the steps are not confirmed.
 */
function SetupSteps({
  health,
  testAction,
}: {
  health: FeishuCardCallbackHealth;
  testAction?: ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  const waiting = probeState(health, Date.now()) === "waiting";
  const now = Math.max(useSharedNow(waiting), Date.now());
  const probe = probeState(health, now);
  return (
    <>
      <ol className="my-1.5 list-decimal pl-5">
        {setupSteps.map((step) => (
          <li key={step}>
            <Trans
              components={{
                b: <strong />,
                code: <code />,
                console: (
                  <a
                    className={buttonVariants({
                      size: "inline",
                      variant: "link",
                    })}
                    href={health.consoleUrl}
                    rel="noreferrer"
                    target="_blank"
                  />
                ),
                icon: <ExternalLink aria-hidden size={12} />,
              }}
              i18nKey={`settings.entry.cardCallbacks.steps.${step}`}
              ns="personalAgent"
              values={{
                app: health.appName || health.appId,
                appId: health.appId,
              }}
            />
          </li>
        ))}
      </ol>
      <div className="flex flex-col gap-2" data-card-callbacks-check="">
        <p>{t("settings.entry.cardCallbacks.check")}</p>
        {testAction}
        {probe ? (
          <p data-probe={probe} role="status">
            {probe === "waiting"
              ? t("settings.entry.cardCallbacks.probeWaiting")
              : t("settings.entry.cardCallbacks.probeMissed")}
          </p>
        ) : null}
      </div>
    </>
  );
}

/**
 * Whether presses on the bot's card buttons reach Foundry, for one Feishu app:
 * the console steps stand out until a press came back, then fold into a
 * status line.
 */
export function FeishuCardCallbackStatus({
  health,
  testAction,
}: {
  health: FeishuCardCallbackHealth;
  /** The test notice action, shown at the check step while not confirmed. */
  testAction?: ReactNode;
}) {
  const { t } = useTranslation("personalAgent");
  if (health.status === "working") {
    return (
      <Disclosure data-card-callbacks={health.status}>
        <DisclosureSummary>
          {t("settings.entry.cardCallbacks.working")}{" "}
          <span className="text-ink-muted">
            · {t("settings.entry.cardCallbacks.lastReceived")}{" "}
            <CompactTime at={health.lastCallbackAt} />
          </span>
        </DisclosureSummary>
        <SetupSteps health={health} />
      </Disclosure>
    );
  }
  const notReceiving = health.status === "not_receiving";
  return (
    <Alert
      data-card-callbacks={health.status}
      size="compact"
      title={
        notReceiving
          ? t("settings.entry.cardCallbacks.notReceivingTitle")
          : t("settings.entry.cardCallbacks.unknownTitle")
      }
      tone={notReceiving ? "warning" : "info"}
    >
      <p>
        {notReceiving ? (
          <>
            {t("settings.entry.cardCallbacks.notReceiving")}{" "}
            <CompactTime at={health.lastButtonCardAt} />
          </>
        ) : (
          t("settings.entry.cardCallbacks.unknown")
        )}
      </p>
      <SetupSteps health={health} testAction={testAction} />
    </Alert>
  );
}
