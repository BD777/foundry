import { ExternalLink } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import type { FeishuCardCallbackHealth } from "@bd777/foundry-protocol";
import { Alert } from "../../components/ui/alert";
import { buttonVariants } from "../../components/ui/button";
import { CompactTime } from "../../components/ui/compact-time";
import { Disclosure, DisclosureSummary } from "../../components/ui/disclosure";

const setupSteps = ["open", "mode", "callback", "publish"] as const;

/** The console steps that make a Feishu app's card buttons come back. */
function SetupSteps({ health }: { health: FeishuCardCallbackHealth }) {
  const { t } = useTranslation("personalAgent");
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
      <p>{t("settings.entry.cardCallbacks.check")}</p>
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
}: {
  health: FeishuCardCallbackHealth;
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
      <SetupSteps health={health} />
    </Alert>
  );
}
