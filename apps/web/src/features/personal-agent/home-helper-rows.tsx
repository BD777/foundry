import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import type { PersonalAgentTask } from "@bd777/foundry-protocol";
import type { TurnHandoffView } from "../../components/conversation/turn-handoffs";
import { Button, buttonVariants } from "../../components/ui/button";
import { chatHref } from "../../lib/in-app-navigation";
import type { AssistantLine } from "./assistant-model";
import type { OpenStartedChat } from "./assistant-direct-chat";
import { ItemWorkLog } from "./item-work-log";

// The Assistant home's own helpers (PA-40): one running under the person's
// message it came from, and its report folded into one row.

/** A helper of the home that works on no item, running under its message. */
export function helperRunView(
  task: PersonalAgentTask,
  t: TFunction<"personalAgent">,
): TurnHandoffView {
  const title = task.title.trim();
  return {
    id: `helper-run:${task.id}`,
    kind: "helper_run",
    ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    workspaceId: task.workspaceId,
    running: {
      label: title
        ? t("home.running.helper", { title })
        : t("home.running.helperUntitled"),
      since: task.createdAt,
    },
  };
}

/** How a helper's report or message to the home is summed up (PA-40). */
function helperReportKey(
  source: AssistantLine["inputSource"],
): "finished" | "failed" | "canceled" | "message" {
  if (source?.kind === "session") return "message";
  if (source?.status === "failed") return "failed";
  if (source?.status === "canceled" || source?.status === "cancelled")
    return "canceled";
  return "finished";
}

/**
 * A helper's report to the home, folded as an item's work log is (PA-40):
 * which helper finished, and a way into its chat; the home's reply to it
 * stays in full below.
 */
export function HelperReportLog({
  input,
  onOpenStartedChat,
  tasks,
}: {
  input: AssistantLine;
  onOpenStartedChat?: OpenStartedChat;
  tasks: readonly PersonalAgentTask[];
}) {
  const { t } = useTranslation("personalAgent");
  const source = input.inputSource;
  const sessionId = source?.sessionId ?? "";
  const task = tasks.find((entry) => entry.sessionId === sessionId);
  const title =
    task?.title.trim() || source?.title?.trim() || t("workLog.helper.untitled");
  const view = t("workLog.helper.view");
  const action = onOpenStartedChat ? (
    <Button
      aria-label={t("workLog.helper.viewLabel", { title })}
      onClick={(event) =>
        onOpenStartedChat(
          {
            sessionId,
            itemId: task?.itemId ?? "",
            workspaceId: task?.workspaceId ?? "",
            status: task?.status ?? "",
          },
          event.currentTarget,
        )
      }
      size="inline"
      variant="link"
    >
      {view}
    </Button>
  ) : (
    <a
      aria-label={t("workLog.helper.viewLabel", { title })}
      className={buttonVariants({ size: "inline", variant: "link" })}
      href={chatHref(sessionId, task?.workspaceId)}
      rel="noreferrer"
      target="_blank"
    >
      {view}
    </a>
  );
  return (
    <div data-helper-report={sessionId}>
      <ItemWorkLog
        action={action}
        lines={[input]}
        summary={
          <Trans
            components={{
              title: (
                <span
                  className="inline-block max-w-[32ch] truncate align-bottom font-medium text-ink"
                  title={title}
                />
              ),
            }}
            i18nKey={`workLog.helper.${helperReportKey(source)}`}
            ns="personalAgent"
            values={{ title }}
          />
        }
      />
    </div>
  );
}
