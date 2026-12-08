import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ItemSessionModelHistory,
  PersonalAgentItem,
  SessionModelBindingFacts,
  SessionModelSwitch,
} from "@bd777/foundry-protocol";
import { getPersonalAgentItem } from "../../api/personal-agent";
import { Alert } from "../../components/ui/alert";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { AppLink } from "../../components/ui/app-link";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  ContextHeading,
  ContextSection,
} from "../../components/ui/context-card";
import { serverErrorText } from "../../lib/errors";
import { chatHref } from "../../lib/in-app-navigation";
import { fullWhen } from "../../lib/time-format";

function ModelName({
  binding,
  showAccount = false,
}: {
  binding: SessionModelBindingFacts;
  showAccount?: boolean;
}) {
  const model = binding.model || binding.runtime;
  return (
    <span
      className={
        showAccount ? "min-w-0 truncate" : "max-w-[55%] shrink-0 truncate"
      }
      title={
        showAccount && binding.profileId
          ? `${model} · ${binding.profileId}`
          : model
      }
    >
      {model}
    </span>
  );
}

function SwitchEntry({ entry }: { entry: SessionModelSwitch }) {
  const { t } = useTranslation("personalAgent");
  const [expanded, setExpanded] = useState(false);
  const reasonId = useId();
  const reason = [...(entry.reason ?? "")].slice(0, 300).join("");
  return (
    <li className="grid min-w-0 gap-1 border-t border-line pt-2 text-xs">
      <time className="text-ink-muted" dateTime={entry.at}>
        {fullWhen(entry.at)}
      </time>
      <div className="flex min-w-0 items-center gap-1.5 font-medium text-ink">
        <ModelName binding={entry.from} showAccount />
        <ArrowRight
          aria-label="→"
          className="shrink-0 text-ink-muted"
          size={13}
        />
        <ModelName binding={entry.to} showAccount />
      </div>
      {reason ? (
        <>
          <p
            id={reasonId}
            className={
              expanded
                ? "m-0 text-ink-muted wrap-anywhere"
                : "m-0 line-clamp-2 text-ink-muted wrap-anywhere"
            }
          >
            {reason}
          </p>
          <Button
            aria-controls={reasonId}
            aria-expanded={expanded}
            className="justify-self-start"
            onClick={() => setExpanded(!expanded)}
            size="inline"
            variant="link"
          >
            {t(
              expanded
                ? "modelHistory.collapseReason"
                : "modelHistory.expandReason",
            )}
          </Button>
        </>
      ) : null}
    </li>
  );
}

export function ItemModelHistory({
  assistantId,
  itemId,
  histories,
  helpers,
}: {
  assistantId?: string;
  itemId: string;
  histories?: ItemSessionModelHistory[];
  helpers: PersonalAgentItem["helpers"];
}) {
  const { t } = useTranslation("personalAgent");
  if (!histories?.length) return null;
  return (
    <ContextSection className="grid min-w-0 gap-3 px-3 py-3">
      <ContextHeading>{t("modelHistory.title")}</ContextHeading>
      {histories.map((history) => (
        <HistoryRow
          key={history.sessionId}
          history={history}
          helper={helpers.find(
            ({ sessionId }) => sessionId === history.sessionId,
          )}
          load={(offset) =>
            getPersonalAgentItem(assistantId, itemId, {
              sessionId: history.sessionId,
              offset,
            })
          }
        />
      ))}
    </ContextSection>
  );
}

function HistoryRow({
  history,
  helper,
  load,
}: {
  history: ItemSessionModelHistory;
  helper?: PersonalAgentItem["helpers"][number];
  load: (offset: number) => ReturnType<typeof getPersonalAgentItem>;
}) {
  const { t } = useTranslation("personalAgent");
  const [extra, setExtra] = useState<{
    switches: SessionModelSwitch[];
    nextOffset?: number;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nextOffset = extra ? extra.nextOffset : history.nextOffset;
  const switches = [
    ...new Map(
      [...history.switches, ...(extra?.switches ?? [])].map((entry) => [
        entry.inputId,
        entry,
      ]),
    ).values(),
  ];

  async function showOlder() {
    if (nextOffset === undefined) return;
    setBusy(true);
    setError("");
    try {
      const detail = await load(nextOffset);
      const page = detail.modelHistory?.find(
        ({ sessionId }) => sessionId === history.sessionId,
      );
      if (page) {
        setExtra({
          switches: [...(extra?.switches ?? []), ...page.switches],
          nextOffset: page.nextOffset,
        });
      } else {
        setExtra({ switches: extra?.switches ?? [] });
      }
    } catch (reason) {
      setError(serverErrorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-w-0 gap-2 border-t border-line pt-2 text-sm">
      {helper ? (
        <AppLink
          className="flex min-w-0 items-center gap-1 text-xs text-ink underline-offset-2 hover:underline focus-visible:underline"
          href={chatHref(helper.sessionId, helper.workspaceId)}
          title={helper.title}
        >
          <span className="shrink-0 text-ink-muted">
            {t("modelHistory.sessionLabel")}
          </span>
          <span className="truncate">
            {helper.title || t("modelHistory.session")}
          </span>
          <ArrowUpRight
            aria-hidden
            className="shrink-0 text-ink-muted"
            size={12}
          />
        </AppLink>
      ) : null}
      <div className="flex min-w-0 items-center gap-2 font-medium text-ink">
        <ModelName binding={history.current} />
        <Badge dot={false} size="xs" className="shrink-0">
          {history.current.effort || t("modelHistory.defaultEffort")}
        </Badge>
        {history.current.profileId ? (
          <span
            className="min-w-0 flex-1 truncate text-xs font-normal text-ink-muted"
            title={history.current.profileId}
          >
            {history.current.profileId}
          </span>
        ) : null}
      </div>
      {switches.length ? (
        <ol className="m-0 grid list-none gap-2 p-0">
          {switches.map((entry) => (
            <SwitchEntry key={entry.inputId} entry={entry} />
          ))}
        </ol>
      ) : null}
      {nextOffset !== undefined ? (
        <Button
          className="justify-self-start"
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void showOlder()}
        >
          {t(busy ? "modelHistory.loading" : "modelHistory.older")}
        </Button>
      ) : null}
      {error ? <Alert tone="error" title={error} /> : null}
    </div>
  );
}
