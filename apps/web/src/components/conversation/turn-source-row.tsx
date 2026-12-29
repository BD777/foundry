import {
  AlarmClock,
  CircleCheck,
  FileText,
  Info,
  MessagesSquare,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import type {
  AgentBackgroundTaskOutput,
  AgentSessionNotice,
} from "@bd777/foundry-protocol";
import { CodeBlockCopyButton } from "streamdown";
import {
  getAgentSessionAnswer,
  isAbortError,
  isNotFoundForCaller,
} from "../../api";
import { readBackgroundOutput } from "../../live";
import { cn } from "../../lib/cn";
import { chatHref, itemHref, pendingHref } from "../../lib/in-app-navigation";
import { clockTime, fullWhen } from "../../lib/time-format";
import { AppLink } from "../ui/app-link";
import { Button, buttonVariants } from "../ui/button";
import { CodeBlock, codeBlockActionClass } from "../ui/code-block";
import { LoadingState } from "../ui/loading";
import { AnnotatedText } from "./annotation-reference";
import { MarkdownContent } from "./markdown-content";
import { markdownPreview } from "./markdown-preview";
import { RelayedMessage } from "./relayed-message";
import {
  continuationTitle,
  personWordsEntry,
  sourceBody,
  type TurnSource,
} from "./turn-source";
import type {
  ChatMessageItem,
  ConversationBackgroundTask,
} from "./conversation-types";
import { MetaLine } from "../ui/meta-line";
import { TraceChevron } from "../ui/trace";

const sourceIcons: Partial<Record<TurnSource["kind"], LucideIcon>> = {
  session: MessagesSquare,
  report: FileText,
  background: CircleCheck,
  scheduled: AlarmClock,
  notice: Info,
  automatic: Zap,
};

/** About six lines of the row's text-sm/1.45 body: 14px × 1.45 × 6. */
const LONG_BODY_LINES = 6;
/** As much of a task's log as its source row shows: its end. */
const OUTPUT_TAIL_CHARS = 2 * 1024;

function isLongBody(text: string): boolean {
  return (
    text.split(/\r?\n/).length > LONG_BODY_LINES ||
    // Wrapping means a single long paragraph can exceed six lines too.
    text.length > LONG_BODY_LINES * 70
  );
}

/** A child report's status in words; an unknown status stays as it came. */
function reportStatus(
  status: string | undefined,
  t: ReturnType<typeof useTranslation<"conversation">>["t"],
): string | undefined {
  switch (status) {
    case "completed":
      return t("turnSource.status.completed");
    case "failed":
      return t("turnSource.status.failed");
    case "canceled":
      return t("turnSource.status.canceled");
    default:
      return status;
  }
}

/** How a finished background task ended, in words. */
function taskOutcome(
  task: ConversationBackgroundTask,
  t: ReturnType<typeof useTranslation<"conversation">>["t"],
): string | undefined {
  const parts: string[] = [];
  if (task.status === "failed") parts.push(t("turnSource.status.failed"));
  if (task.status === "stopped") parts.push(t("turnSource.status.stopped"));
  if (task.status === "ended") parts.push(t("turnSource.status.ended"));
  if (task.exitCode !== undefined)
    parts.push(t("turnSource.exitCode", { code: task.exitCode }));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** A task's description, short enough for the title line; an id is no name. */
function taskDescription(task: ConversationBackgroundTask): string | undefined {
  const text = task.description.trim();
  if (!text || text === task.id) return undefined;
  return text.length > 80 ? `${text.slice(0, 80).trimEnd()}…` : text;
}

function SourceLabel({
  source,
  title,
  onOpenSession,
}: {
  source: TurnSource;
  title?: string;
  onOpenSession?: ChatMessageItem["onOpenNoticeSession"];
}) {
  const { t } = useTranslation("conversation");
  const status = reportStatus(source.status, t);
  switch (source.kind) {
    case "session":
      return (
        <>
          <span>{t("turnSource.fromSession")}</span>{" "}
          <SourceSessionLink source={source} title={title} />
        </>
      );
    case "report":
      return (
        <MetaLine as="span" separatorClassName="font-normal">
          <span>
            <SourceSessionLink source={source} title={title} />{" "}
            <span>{t("turnSource.reported")}</span>
          </span>
          {status ? (
            <span className="font-normal text-ink-muted">{status}</span>
          ) : null}
        </MetaLine>
      );
    case "background":
      return <BackgroundLabel source={source} />;
    case "scheduled":
      return (
        <span>
          {title
            ? t("turnSource.scheduledWith", { title })
            : t("turnSource.scheduled")}
        </span>
      );
    case "notice":
      if (source.trackedChatNotice)
        return (
          <TrackedChatLabel
            notice={source.trackedChatNotice}
            status={source.status}
          />
        );
      if (source.notices?.length === 1 && source.notices[0])
        return (
          <NoticeLabel
            entry={source.notices[0]}
            onOpenSession={onOpenSession}
          />
        );
      if (source.notices && source.notices.length > 1) {
        const names = [
          ...new Set(source.notices.flatMap(({ title }) => title || [])),
        ];
        return (
          <MetaLine as="span" separatorClassName="font-normal">
            <span>{t("turnSource.notices.inbox_batch")}</span>
            {names.length ? (
              <span className="font-normal text-ink-muted">
                {names.join(t("turnSource.nameSeparator"))}
              </span>
            ) : null}
          </MetaLine>
        );
      }
      return <span>{t("turnSource.notice")}</span>;
    case "automatic":
      return (
        <span>
          {source.raw
            ? t("turnSource.automaticWith", { kind: source.raw })
            : t("turnSource.automatic")}
        </span>
      );
    case "channel":
      return null;
  }
}

function NoticeLabel({
  entry,
  onOpenSession,
}: {
  entry: AgentSessionNotice;
  onOpenSession?: ChatMessageItem["onOpenNoticeSession"];
}) {
  const { t } = useTranslation("conversation");
  const labels = t("turnSource.notices", { returnObjects: true });
  const label = Object.hasOwn(labels, entry.kind)
    ? labels[entry.kind as keyof typeof labels]
    : t("turnSource.notice");
  const title = continuationTitle(entry.title);
  const displayTitle =
    title && !/^(?:sess|pai|pnd|dev|ws)_[\w-]+$/.test(title)
      ? title
      : undefined;
  const { sessionId } = entry;
  const href = sessionId
    ? chatHref(sessionId, entry.workspaceId)
    : entry.itemId
      ? itemHref(entry.itemId)
      : entry.pendingItemId
        ? pendingHref(entry.pendingItemId)
        : undefined;
  return (
    <MetaLine as="span" separatorClassName="font-normal">
      <span>{label}</span>
      {displayTitle &&
        (href ? (
          <NoticeLink
            href={href}
            onOpen={
              sessionId && onOpenSession
                ? (trigger) => onOpenSession(sessionId, trigger)
                : undefined
            }
          >
            {displayTitle}
          </NoticeLink>
        ) : (
          <span>{displayTitle}</span>
        ))}
    </MetaLine>
  );
}

function NoticeLink({
  href,
  onOpen,
  children,
}: {
  href: string;
  onOpen?: (trigger: HTMLElement) => void;
  children?: ReactNode;
}) {
  return (
    <AppLink
      className={buttonVariants({ size: "inline", variant: "link" })}
      href={href}
      onClick={(event) => {
        if (
          !onOpen ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        onOpen(event.currentTarget);
      }}
    >
      {children}
    </AppLink>
  );
}

function TrackedChatLabel({
  notice: { chat, ended },
  status,
}: {
  notice: NonNullable<TurnSource["trackedChatNotice"]>;
  status?: string;
}) {
  const { t } = useTranslation("conversation");
  const label =
    status === "queued" ||
    status === "running" ||
    status === "blocked" ||
    status === "completed"
      ? t(`turnSource.trackedChat.${status}`)
      : reportStatus(status, t);
  return (
    <MetaLine as="span" separatorClassName="font-normal">
      <span>
        {chat ? (
          <Trans
            ns="conversation"
            i18nKey={
              ended
                ? "turnSource.trackedChat.endedWith"
                : "turnSource.trackedChat.linkedWith"
            }
            values={{ title: chat.title }}
            components={{
              chat: <NoticeLink href={chat.href} onOpen={chat.onOpen} />,
            }}
          />
        ) : (
          t(
            ended
              ? "turnSource.trackedChat.ended"
              : "turnSource.trackedChat.linked",
          )
        )}
      </span>
      {label ? (
        <span className="font-normal text-ink-muted">{label}</span>
      ) : null}
    </MetaLine>
  );
}

/**
 * A background turn's title: the work's kind and description, then how it
 * ended. The command itself stays under the row's expansion (DEV-249).
 */
function BackgroundLabel({ source }: { source: TurnSource }) {
  const { t } = useTranslation("conversation");
  const tasks = source.tasks ?? [];
  if (tasks.length === 1) {
    const task = tasks[0]!;
    const description = taskDescription(task);
    const outcome = taskOutcome(task, t);
    return (
      <MetaLine as="span" separatorClassName="font-normal text-ink-faint">
        <span>{t("turnSource.background")}</span>
        <span className="font-normal text-ink-muted">
          {t(`turnSource.taskKind.${task.kind}`)}
        </span>
        {description ? (
          <span className="min-w-0 font-normal text-ink-muted [overflow-wrap:anywhere]">
            {description}
          </span>
        ) : null}
        {outcome ? (
          <span className="font-normal text-ink-muted">{outcome}</span>
        ) : null}
      </MetaLine>
    );
  }
  if (tasks.length > 1)
    return (
      <span>{t("turnSource.backgroundMany", { count: tasks.length })}</span>
    );
  return <span>{t("turnSource.background")}</span>;
}

function SourceSessionLink({
  source,
  title,
}: {
  source: TurnSource;
  title?: string;
}) {
  const { t } = useTranslation("conversation");
  if (!title) return null;
  if (source.onOpen)
    return (
      <Button
        onClick={source.onOpen}
        size="inline"
        title={t("message.openSender", { title })}
        variant="link"
      >
        {title}
      </Button>
    );
  if (!source.sessionId)
    return <strong className="font-medium text-ink">{title}</strong>;
  return (
    <Button asChild size="inline" variant="link">
      <AppLink
        href={chatHref(source.sessionId)}
        title={t("message.openSender", { title })}
      >
        {title}
      </AppLink>
    </Button>
  );
}

/**
 * Whether a report row's text may be only the start of the answer: long
 * enough to clamp, or cut by the server (it ends the excerpt with "…").
 */
export function reportCut(text: string): boolean {
  return isLongBody(text) || /(?:…|\.\.\.)\s*$/.test(text);
}

/**
 * A helper's report: the start the row carries, clamped, and on request
 * the whole final answer read from the helper's session in its place.
 */
function ReportBody({
  sessionId,
  inputId,
  at,
  text,
}: {
  sessionId: string;
  /** The helper's turn the report carries: its answer, exactly. */
  inputId?: string;
  at: string;
  text: string;
}) {
  const { t } = useTranslation("conversation");
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<string>();
  // gone: the session no longer has that answer (or is not the reader's);
  // failed: the read did not get through and may on another try.
  const [failure, setFailure] = useState<"" | "gone" | "failed">("");
  const [attempt, setAttempt] = useState(0);
  const failed = failure !== "";
  useEffect(() => {
    if (!open || full !== undefined) return undefined;
    const controller = new AbortController();
    setFailure("");
    getAgentSessionAnswer(sessionId, inputId ? { inputId } : { at }, {
      signal: controller.signal,
    })
      .then((answer) => {
        if (!controller.signal.aborted) setFull(answer.text);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        setFailure(isNotFoundForCaller(error) ? "gone" : "failed");
      });
    return () => controller.abort();
  }, [open, full, sessionId, inputId, at, attempt]);
  const shown = open && full?.trim() ? full : text;
  return (
    <div
      className="grid min-w-0 gap-1"
      data-full-report={open && full ? "true" : undefined}
    >
      <div
        className={cn(
          "min-w-0 text-sm text-ink-muted [overflow-wrap:anywhere]",
          !open && "max-h-[122px] overflow-hidden",
        )}
      >
        <MarkdownContent compact>{shown}</MarkdownContent>
      </div>
      {open && full === undefined && !failed ? (
        <LoadingState label={t("turnSource.fullReportLoading")} />
      ) : null}
      {open && failure === "gone" ? (
        <p className="text-xs text-ink-muted" role="status">
          {t("turnSource.fullReportGone")}
        </p>
      ) : null}
      {open && failure === "failed" ? (
        <p
          className="flex flex-wrap items-center gap-x-2 text-xs text-ink-muted"
          role="alert"
        >
          {t("turnSource.fullReportFailed")}
          <Button
            className="font-semibold"
            onClick={() => setAttempt((value) => value + 1)}
            size="inline"
            variant="link"
          >
            {t("turnSource.fullReportRetry")}
          </Button>
        </p>
      ) : null}
      <Button
        aria-expanded={open}
        className="justify-self-start font-semibold text-ink-muted"
        onClick={() => setOpen((value) => !value)}
        size="inline"
        variant="link"
      >
        {t(open ? "turnSource.hideFullReport" : "turnSource.fullReport")}
      </Button>
    </div>
  );
}

function SourceBody({
  markdown = false,
  text,
}: {
  /** A report or another session's message: render its Markdown. */
  markdown?: boolean;
  text: string;
}) {
  const { t } = useTranslation("conversation");
  const [open, setOpen] = useState(false);
  const long = isLongBody(text);
  // The body fills the row: a shrink-to-fit body would take the width of a
  // table or code block in the text and push the row's prose out of view.
  return (
    <div className="grid min-w-0 gap-1">
      <div
        className={cn(
          "min-w-0 text-sm text-ink-muted [overflow-wrap:anywhere]",
          !markdown && "leading-[1.45] whitespace-pre-wrap",
          long && !open && "max-h-[122px] overflow-hidden",
        )}
      >
        {markdown ? (
          <MarkdownContent compact>{text}</MarkdownContent>
        ) : (
          <AnnotatedText text={text} />
        )}
      </div>
      {long ? (
        <Button
          aria-expanded={open}
          className="justify-self-start font-semibold text-ink-muted"
          onClick={() => setOpen((value) => !value)}
          size="inline"
          variant="link"
        >
          {t(open ? "turnSource.hideBody" : "turnSource.showBody")}
        </Button>
      ) : null}
    </div>
  );
}

/** A task's command as the app's code block, with the copy control. */
function TaskCode({
  code,
  language,
}: {
  code: string;
  language: "bash" | "text";
}) {
  const { t } = useTranslation("conversation");
  return (
    <CodeBlock
      actions={
        <CodeBlockCopyButton
          className={codeBlockActionClass}
          code={code}
          title={t("diagram.controls.copyCode")}
        />
      }
      code={code}
      language={language}
    />
  );
}

/** A finished background task's command and output, read as a member. */
function BackgroundTaskDetails({ task }: { task: ConversationBackgroundTask }) {
  const { t } = useTranslation("conversation");
  const [state, setState] = useState<{
    loading: boolean;
    output?: AgentBackgroundTaskOutput;
    membersOnly?: boolean;
    error?: string;
  }>({ loading: true });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setState({ loading: true });
    readBackgroundOutput(task.sessionId, task.id, {
      signal: controller.signal,
    })
      .then((output) => {
        if (!cancelled) setState({ loading: false, output });
      })
      .catch((reason) => {
        if (cancelled || isAbortError(reason)) return;
        const status = (reason as { status?: number }).status;
        if (status === 403) {
          setState({ loading: false, membersOnly: true });
          return;
        }
        setState({
          loading: false,
          error: reason instanceof Error ? reason.message : String(reason),
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [task.sessionId, task.id]);

  if (state.loading)
    return <LoadingState label={t("turnSource.loadingDetails")} />;
  if (state.membersOnly)
    return (
      <p className="text-xs leading-[1.45] text-ink-muted">
        {t("turnSource.detailsMembersOnly")}
      </p>
    );
  if (state.error)
    return (
      <p className="text-xs leading-[1.45] text-ink-muted">
        {t("turnSource.detailsFailed", { error: state.error })}
      </p>
    );
  const output = state.output;
  const command = output?.command?.trim();
  const content =
    output?.kind === "text" ? output.content.replace(/^\n+/, "") : "";
  const tailCut = content.length > OUTPUT_TAIL_CHARS;
  // A cut log starts at the next whole line, so its first row reads.
  const tailStart = tailCut ? content.length - OUTPUT_TAIL_CHARS : 0;
  const nextLine = tailCut ? content.indexOf("\n", tailStart) + 1 : 0;
  const tail = tailCut
    ? content.slice(nextLine > tailStart ? nextLine : tailStart)
    : content;
  if (!command && !tail)
    return (
      <p className="text-xs leading-[1.45] text-ink-muted">
        {output?.kind === "binary"
          ? t("turnSource.outputBinary")
          : t("turnSource.outputMissing")}
      </p>
    );
  return (
    <div className="grid min-w-0 gap-2">
      {command ? (
        <div className="grid min-w-0 gap-1">
          <p className="text-xs font-[650] text-ink-muted">
            {t("turnSource.command")}
          </p>
          <TaskCode code={command} language="bash" />
        </div>
      ) : null}
      {tail ? (
        <div className="grid min-w-0 gap-1">
          <p className="text-xs font-[650] text-ink-muted">
            {t("turnSource.output")}
          </p>
          <TaskCode code={tail} language="text" />
          {tailCut ? (
            <p className="text-xs leading-[1.45] text-ink-faint">
              {t("turnSource.outputTail", {
                size: OUTPUT_TAIL_CHARS / 1024,
              })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** What a background or timer row shows under its expansion. */
function SourceDetails({ source }: { source: TurnSource }) {
  const { t } = useTranslation("conversation");
  return (
    <div className="grid min-w-0 gap-3 pt-1">
      {source.tasks?.length ? (
        source.tasks.map((task) => {
          const outcome = taskOutcome(task, t);
          return (
            <div className="grid min-w-0 gap-1.5" key={task.id}>
              {source.tasks!.length > 1 ? (
                <p className="text-xs leading-[1.45] font-[650] text-ink-muted">
                  {taskDescription(task) ??
                    t(`turnSource.taskKind.${task.kind}`)}
                  {outcome ? (
                    <span className="font-normal"> · {outcome}</span>
                  ) : null}
                </p>
              ) : null}
              <BackgroundTaskDetails task={task} />
            </div>
          );
        })
      ) : source.detail ? (
        <div className="max-h-[min(50vh,420px)] min-w-0 overflow-y-auto text-sm leading-[1.45] whitespace-pre-wrap text-ink-muted [overflow-wrap:anywhere]">
          {source.detail}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A turn the person did not start: who or what started it, when, and — for
 * a message another session sent — what it said, quiet and compact, never
 * in the person's bubble. The answer after it renders as usual.
 */
export function TurnSourceRow({
  message,
  onToggleTurn,
  source,
}: {
  message: ChatMessageItem;
  onToggleTurn?: (inputId: string) => void;
  source: TurnSource;
}) {
  if (source.relay)
    return <RelayedMessage at={message.at} relay={source.relay} />;

  const notices = source.notices?.map((entry) => ({
    entry,
    relay: personWordsEntry(
      entry.kind,
      entry.title,
      entry.body,
      entry.pendingItemId,
    ),
  }));
  if (notices?.some(({ relay }) => relay))
    return (
      <div className="grid min-w-0 gap-2">
        {notices.map(({ entry, relay }, index) =>
          relay ? (
            <RelayedMessage at={message.at} key={index} relay={relay} />
          ) : (
            <SystemSourceRow
              key={index}
              message={message}
              source={{ ...source, notices: [entry] }}
            />
          ),
        )}
      </div>
    );

  return (
    <SystemSourceRow
      message={message}
      onToggleTurn={onToggleTurn}
      source={source}
    />
  );
}

/** Opens or closes a compact turn, named for what it does. */
function CompactTurnToggle({
  onToggle,
  opened,
}: {
  onToggle: () => void;
  opened: boolean;
}) {
  const { t } = useTranslation("conversation");
  return (
    <Button
      aria-expanded={opened}
      className="group/trace -my-1 ml-auto h-6 flex-none gap-1 px-1.5 text-xs text-ink-muted"
      onClick={onToggle}
      size="sm"
      variant="ghost"
    >
      {t(opened ? "turnSource.closeTurn" : "turnSource.openTurn")}
      <TraceChevron size={13} />
    </Button>
  );
}

/** The start of what a compact turn answered, two lines at most. */
function CompactTurnAnswer({ answer }: { answer: string }) {
  const { t } = useTranslation("conversation");
  const preview = useMemo(() => markdownPreview(answer), [answer]);
  return (
    <p className="line-clamp-2 min-w-0 text-sm leading-[1.5] text-ink [overflow-wrap:anywhere]">
      {preview?.kind === "text"
        ? preview.text
        : t("turnSource.turnWithoutText")}
    </p>
  );
}

function SystemSourceRow({
  message,
  onToggleTurn,
  source,
}: {
  message: ChatMessageItem;
  onToggleTurn?: (inputId: string) => void;
  source: TurnSource;
}) {
  const { t } = useTranslation("conversation");
  const Icon = sourceIcons[source.kind];
  const title = source.title;
  const body = message.kind === "boundary" ? message.text : sourceBody(message);
  const text = typeof body === "string" ? body.trim() : "";
  // A continuation's own line ("Claude continued…") is the title's business;
  // its prompt or summary is the detail under the expansion (DEV-249).
  const continuation =
    source.kind === "background" || source.kind === "scheduled";
  // A helper's report, another session's message or a Foundry notice arrives
  // as Markdown. Channel text keeps its own rendering.
  const markdownBody =
    source.kind === "report" ||
    source.kind === "session" ||
    source.kind === "notice";
  // A helper's report row shows the start of its answer; the whole comes
  // from the helper's session.
  const reportSession =
    source.kind === "report"
      ? message.inputSource?.sessionId || message.sentBy?.sessionId
      : undefined;
  const detailText = source.detail?.trim();
  const hasDetails = Boolean(source.tasks?.length || detailText);
  const [open, setOpen] = useState(false);
  const when = message.at ? new Date(message.at) : undefined;
  const validWhen = when && !Number.isNaN(when.getTime()) ? when : undefined;
  const { compactTurn } = message;
  const closed = Boolean(compactTurn && !compactTurn.opened);
  return (
    <section
      className="fdy-chat-turn-source flex min-w-0 items-start gap-2.5 rounded-lg bg-panel-soft px-3 py-2 text-sm"
      data-source={source.kind}
    >
      {Icon ? (
        <Icon
          aria-hidden="true"
          className="mt-0.5 flex-none text-ink-faint"
          size={15}
        />
      ) : null}
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-normal text-ink-muted">
          <span className="font-[650]">
            <SourceLabel
              source={source}
              title={title}
              onOpenSession={message.onOpenNoticeSession}
            />
          </span>
          {validWhen ? (
            <time
              className="flex-none text-ink-faint tabular-nums"
              dateTime={message.at}
              title={fullWhen(message.at)}
            >
              {clockTime(validWhen, { date: "2-digit", hour12: false })}
            </time>
          ) : null}
          {compactTurn && onToggleTurn ? (
            <CompactTurnToggle
              onToggle={() => onToggleTurn(message.id)}
              opened={compactTurn.opened}
            />
          ) : null}
        </div>
        {closed && compactTurn ? (
          <CompactTurnAnswer answer={compactTurn.answer} />
        ) : null}
        {!closed && !continuation && text ? (
          reportSession && message.at && reportCut(text) ? (
            <ReportBody
              at={message.at}
              inputId={message.inputSource?.inputId}
              sessionId={reportSession}
              text={text}
            />
          ) : (
            <SourceBody markdown={markdownBody} text={text} />
          )
        ) : null}
        {(closed ? undefined : source.notices)?.map((entry, index, entries) =>
          entries.length > 1 || entry.body ? (
            <div className="grid min-w-0 gap-1" key={index}>
              {entries.length > 1 ? (
                <div className="text-xs font-[650] text-ink-muted">
                  <NoticeLabel
                    entry={entry}
                    onOpenSession={message.onOpenNoticeSession}
                  />
                </div>
              ) : null}
              {entry.body ? (
                <SourceBody
                  markdown={
                    entry.kind !== "question_answer" &&
                    entry.kind !== "decision_note"
                  }
                  text={entry.body}
                />
              ) : null}
            </div>
          ) : null,
        )}
        {source.caughtUp && text ? <SourceBody text={text} /> : null}
        {hasDetails ? (
          <Button
            aria-expanded={open}
            className="justify-self-start font-semibold text-ink-muted"
            onClick={() => setOpen((value) => !value)}
            size="inline"
            variant="link"
          >
            {t(open ? "turnSource.hideDetails" : "turnSource.showDetails")}
          </Button>
        ) : null}
        {open && hasDetails ? <SourceDetails source={source} /> : null}
      </div>
    </section>
  );
}
