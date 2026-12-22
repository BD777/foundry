import { Fragment, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  ArrowUpRight,
  Ban,
  Check,
  CircleAlert,
  CircleCheck,
  CornerDownLeft,
  Hand,
  Hourglass,
  Inbox,
  Info,
  KeyRound,
  MessageCircleQuestion,
  ListChecks,
  MessagesSquare,
  PackageX,
  RotateCcw,
  ScrollText,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  ChatAttachment,
  ItemWaitSelection,
} from "@bd777/foundry-protocol";
import { type PendingItem, type PendingSettableState } from "../../api";
import {
  emptyQuestionResponse,
  questionAnswer,
  QuestionFields,
} from "../../components/conversation/question-fields";
import { Alert } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { IconBox } from "../../components/ui/icon-box";
import { MetaLine } from "../../components/ui/meta-line";
import { RowMenu, type RowMenuItem } from "../../components/ui/row-menu";
import { pendingDecisionQuestion } from "../../lib/pending-display";
import { CompactTime } from "../../components/ui/compact-time";
import { compactWhen, fullWhen } from "../../lib/time-format";
import {
  pendingApprovalDetail,
  pendingCanReply,
  pendingFailure,
  pendingFailureHint,
  pendingHeadline,
  pendingNoticeText,
  pendingOptionLabel,
  pendingOrigin,
  pendingPersonal,
  pendingPrimary,
  pendingResolved,
  pendingStatusKey,
  pendingTitle,
  textContains,
  textCovers,
} from "./pending-model";
import { usePendingDraft, type PendingDrafts } from "./use-pending-draft";
import type { PendingItems } from "./use-pending-items";
import { PendingSourceLine } from "./pending-source-line";
import { ConnectorWriteCard } from "./connector-write-set-card";
import { PendingReply } from "./pending-reply";
import { InboxItemCard } from "./inbox-item-card";
import { NoticeItemCard } from "./notice-item-card";
import {
  QuestionForm,
  initialQuestionResponse,
} from "../../components/conversation/question-form";
import {
  isApprovalCard,
  nativeQuestionAnswer,
  PendingItemApprovalActions,
} from "./pending-approval-actions";
import { PendingQuestionSet } from "./pending-question-set";
import {
  PendingOriginLine,
  pendingQuestionChoices,
  PendingQuestionContent,
  PendingQuestionHeader,
} from "./pending-question-card";

import {
  PendingCardBody,
  PendingCardFrame,
  PendingCardHeader,
  type PendingCardRowHeader,
} from "./pending-card-frame";

/** What kind of thing waits, by shape and tone: never by color alone. */
export const pendingKindIcon = {
  question: { icon: MessageCircleQuestion, tone: "brass" },
  assistant_inbox: { icon: Inbox, tone: "warn" },
  issue_question: { icon: MessageCircleQuestion, tone: "brass" },
  turn_failed: { icon: CircleAlert, tone: "error" },
  needs_hands: { icon: Hand, tone: "warn" },
  account: { icon: KeyRound, tone: "warn" },
  connector: { icon: KeyRound, tone: "warn" },
  helper_stuck: { icon: Hourglass, tone: "warn" },
  bundle_update: { icon: PackageX, tone: "error" },
  message_channel: { icon: MessagesSquare, tone: "warn" },
  connector_write: { icon: MessagesSquare, tone: "warn" },
  notice: { icon: Info, tone: "brass" },
  assistant_question: { icon: MessagesSquare, tone: "brass" },
  item_wait: { icon: ListChecks, tone: "brass" },
  reminder: { icon: Info, tone: "brass" },
  digest: { icon: ScrollText, tone: "brass" },
  item_done: { icon: CircleCheck, tone: "green" },
  item_attention: { icon: TriangleAlert, tone: "warn" },
} as const;

/** Pending item actions and layout shared by the inbox, chat and item views. */
export function PendingItemCard({
  item,
  onOpenMessage,
  pending,
  density = "comfortable",
  drafts,
  where = "page",
  currentSessionId,
  hideItemSource,
  homeHref,
  askedHere = false,
  readOnly = false,
  showOrigin = false,
  questionSet,
  rowHeader,
}: {
  item: PendingItem;
  /** Opens the transcript at the item's message (or its Issue). */
  onOpenMessage: (item: PendingItem) => void;
  pending: Pick<
    PendingItems,
    "changeState" | "reply" | "replySet" | "retry" | "decide"
  >;
  questionSet?: PendingItem[];
  rowHeader?: PendingCardRowHeader;
  density?: "comfortable" | "compact";
  where?: "page" | "chat" | "item";
  currentSessionId?: string;
  hideItemSource?: boolean;
  /** Where the request is asked on its assistant's home (PA-40). */
  homeHref?: string;
  /** Shown in the conversation that asked it: its source is not repeated. */
  askedHere?: boolean;
  drafts?: PendingDrafts;
  /** Shown, not acted on: an item the person's assistant handles. */
  readOnly?: boolean;
  /** Name the assistant, chat or project the item came from. */
  showOrigin?: boolean;
}) {
  const { t } = useTranslation("pending");
  const { t: chat } = useTranslation("conversation");
  const { t: agent, i18n: agentI18n } = useTranslation("personalAgent");
  const titleId = useId();
  const recommendedId = useId();
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const [shown, setShown] = useState<"" | "context" | "error">("");
  const [replying, setReplying] = usePendingDraft(
    drafts,
    item.id,
    "replying",
    false,
  );
  const [draft, setDraft] = usePendingDraft(drafts, item.id, "text", "");
  const [responses, setResponses] = usePendingDraft(
    drafts,
    item.id,
    "questionAnswers",
    {},
  );
  const [response, setResponse] = usePendingDraft(
    drafts,
    item.id,
    "answer",
    emptyQuestionResponse,
  );
  const [busy, setBusy] = useState<"" | "send" | "state">("");
  const [sendingOption, setSendingOption] = useState("");
  const [error, setError] = useState("");
  const questions = item.questions;
  const approvalCard = isApprovalCard(item);
  const questionForm = Boolean(questions?.length) && !approvalCard;
  const grouped = Boolean(
    questions?.length || (questionSet && questionSet.length > 1),
  );
  const sourceLine = (
    <PendingSourceLine
      currentSessionId={askedHere ? item.sessionId : currentSessionId}
      hideGroupedSource={where === "page" || askedHere}
      hideItem={hideItemSource || askedHere || where === "item"}
      homeHref={homeHref}
      item={item}
      questionRequest={grouped}
    />
  );
  if (questionSet && questionSet.length > 1)
    return (
      <PendingQuestionSet
        compact={density === "compact"}
        drafts={drafts}
        key={questionSet.map((question) => question.id).join(":")}
        onOpenMessage={onOpenMessage}
        questions={questionSet}
        readOnly={readOnly}
        replySet={pending.replySet}
        rowHeader={rowHeader}
        sourceLine={sourceLine}
      />
    );
  if (item.source === "assistant_inbox")
    return (
      <InboxItemCard
        item={item}
        onOpenMessage={onOpenMessage}
        pending={pending}
        rowHeader={rowHeader}
        sourceLine={sourceLine}
      />
    );
  if (item.source === "connector_write")
    return (
      <ConnectorWriteCard
        item={item}
        pending={pending}
        rowHeader={rowHeader}
        sourceLine={sourceLine}
      />
    );
  if (
    item.source === "notice" ||
    item.source === "reminder" ||
    item.source === "digest" ||
    item.source === "item_done"
  )
    return (
      <NoticeItemCard
        item={item}
        onOpenMessage={onOpenMessage}
        pending={pending}
        rowHeader={rowHeader}
        sourceLine={sourceLine}
      />
    );
  const resolved = pendingResolved(item);
  const decision = pendingDecisionQuestion(item);
  // An item waiting on the person, or in trouble after its follower was
  // told, is answered through the item: its words reach whoever follows it.
  const itemRequest =
    item.source === "item_wait" || item.source === "item_attention";
  // On the item's own page the item is already in view: the card opens
  // nothing and repeats none of its words.
  const onItsItem = where === "item" && itemRequest;
  const question = decision || itemRequest || item.approval === true;
  // An item in trouble names what went wrong in the items page's words.
  const attentionKey = `items.activity.label.${item.rule ?? ""}`;
  const attentionLabel =
    item.source === "item_attention" &&
    item.rule &&
    agentI18n.exists(attentionKey, { ns: "personalAgent" })
      ? agent(attentionKey as never)
      : "";
  const topic = itemRequest
    ? [t(`source.${item.source}`), attentionLabel].filter(Boolean).join(" · ")
    : item.questionDetails?.header?.trim() ||
      item.itemText ||
      (decision ? t("item.questionTopic") : t(`source.${item.source}`));
  const own = pendingPersonal(item);
  const failure = pendingFailure(item);
  const known = failure && failure.kind !== "other";
  const primary = pendingPrimary(item);
  const headline = own
    ? {
        text: item.title,
        showExcerpt:
          item.source === "bundle_update" || item.source === "message_channel",
      }
    : pendingHeadline(item);
  const title = pendingTitle(item, t);
  const origin = pendingOrigin(
    item,
    t("page.untitled"),
    t("page.personal"),
    t("page.defaultAssistant"),
  );
  const hint = known ? pendingFailureHint(failure, t) : "";
  const noticeText = pendingNoticeText(item, t);
  // What the assistant said when the item came to the person (§h). An item
  // it made from its own words shows their first line as its title, so the
  // note shows only when it says more (a draft on later lines, a cut title).
  const note = (item.note ?? "").trim();
  // The assistant handed it over itself: its words say why it needs the
  // person. An item made from those words already shows them as its title,
  // so only the fact of the hand-over is shown then.
  const handedByAssistant =
    item.handler !== "assistant" && item.handedReason === "assistant";
  // A long text's title is the text cut short; the note or excerpt that holds
  // all of it leads instead, once, so the card never shows it twice.
  const lead =
    item.itemWaitText ??
    [handedByAssistant ? note : "", headline.showExcerpt ? item.excerpt : ""]
      .map((text) => text.trim())
      .find(
        (text) => textContains(text, title) && !textContains(title, text),
      ) ??
    "";
  const handedNote =
    handedByAssistant && !textContains(lead || title, note) ? note : "";
  // The words the card leads with are the assistant's own when it wrote them
  // handing the item over: its "I" is the assistant, its "you" the person.
  const leadSpeaker =
    handedByAssistant && note !== "" && textContains(note, lead || title)
      ? t("item.speaker", {
          name: item.assistantName || t("page.defaultAssistant"),
        })
      : "";
  const handedReasonText =
    item.handler !== "assistant" &&
    item.handedReason &&
    item.handedReason !== "assistant"
      ? t(`item.handed.${item.handedReason}`)
      : "";
  const assistantDecided = resolved && item.outcome === "assistant_answered";
  // The assistant closed it with a reason and no answer: not a decision.
  const assistantClosed = resolved && item.outcome === "assistant_closed";
  const closeReason = (item.closeReason ?? "").trim();
  const approvalDetail = pendingApprovalDetail(item);
  // A classified failure says what to do; its raw error waits in the menu.
  const detail =
    known ||
    !headline.showExcerpt ||
    textCovers(lead || title, item.excerpt) ||
    (handedNote !== "" && textCovers(handedNote, item.excerpt))
      ? ""
      : item.excerpt;
  const canReply = !resolved && !readOnly && pendingCanReply(item);
  const resolvedAt = item.resolvedAt || item.updatedAt;
  const compact = density === "compact";
  const { icon: KindIcon, tone } = pendingKindIcon[item.source];

  const openReply = () => {
    setReplying(true);
    setError("");
    window.requestAnimationFrame(() => replyRef.current?.focus());
  };
  const send = async (
    text: string,
    option = "",
    attachments: ChatAttachment[] = [],
    selection?: ItemWaitSelection,
    answers?: string[],
    questionSelections?: ItemWaitSelection[],
  ) => {
    if (!text.trim() || busy) return false;
    setBusy("send");
    setSendingOption(option);
    setError("");
    try {
      if (questionSelections)
        await pending.reply(
          item,
          text,
          attachments,
          selection,
          answers,
          questionSelections,
        );
      else if (selection || answers)
        await pending.reply(item, text, attachments, selection, answers);
      else await pending.reply(item, text, attachments);
      setResponse(emptyQuestionResponse);
      setDraft("");
      setReplying(false);
      return true;
    } catch (reason) {
      setError(
        t("item.sendFailed", {
          error: reason instanceof Error ? reason.message : String(reason),
        }),
      );
      return false;
    } finally {
      setBusy("");
      setSendingOption("");
    }
  };
  const change = async (state: PendingSettableState) => {
    setBusy("state");
    setError("");
    try {
      await pending.changeState(item, state);
    } catch (reason) {
      setError(
        t("item.changeFailed", {
          error: reason instanceof Error ? reason.message : String(reason),
        }),
      );
    } finally {
      setBusy("");
    }
  };

  const openLabel =
    item.source === "bundle_update"
      ? t("item.openSkillLibrary")
      : item.source === "message_channel"
        ? t("item.openMessageChannels")
        : own
          ? t("item.openConnectors")
          : item.issueId
            ? t("page.openIssue")
            : itemRequest
              ? t("item.openItem")
              : where === "chat"
                ? t("item.jumpToMessage")
                : t("item.openMessage");
  const primaryOpenLabel =
    item.source === "turn_failed" && !item.issueId
      ? where === "chat"
        ? t("item.jumpToMessage")
        : t("item.fixInChat")
      : openLabel;

  const menu: RowMenuItem[] = [];
  if ((primary !== "open" || readOnly) && !onItsItem)
    menu.push({
      key: "open",
      label: openLabel,
      icon: <ArrowUpRight aria-hidden="true" size={15} />,
      onSelect: () => onOpenMessage(item),
    });
  if (item.context && !question && !onItsItem)
    menu.push({
      key: "context",
      label:
        shown === "context" ? t("item.hideContext") : t("item.showContext"),
      icon: <ScrollText aria-hidden="true" size={15} />,
      onSelect: () =>
        setShown((value) => (value === "context" ? "" : "context")),
    });
  if (known)
    menu.push({
      key: "error",
      label: shown === "error" ? t("item.hideError") : t("item.showError"),
      icon: <CircleAlert aria-hidden="true" size={15} />,
      onSelect: () => setShown((value) => (value === "error" ? "" : "error")),
    });
  const canClose = !resolved && !readOnly;
  const closeActions = [
    {
      state: "done",
      Icon: Check,
      label: t(decision ? "item.closeQuestionDone" : "item.done"),
    },
    {
      state: "abandoned",
      Icon: Ban,
      label: t(decision ? "item.closeQuestionAbandoned" : "item.abandon"),
    },
    {
      state: "dismissed",
      Icon: X,
      label: t(decision ? "item.closeQuestionDismissed" : "item.notNeeded"),
    },
  ] as const;
  if ((decision || item.approval || where === "item") && canClose)
    for (const { state, Icon, label } of closeActions)
      menu.push({
        key: state,
        label,
        icon: <Icon aria-hidden="true" size={15} />,
        onSelect: () => void change(state),
      });

  // An item the assistant handles offers only where it was found.
  if (resolved && !readOnly)
    menu.push({
      key: "reopen",
      label: t("item.reopen"),
      icon: <RotateCcw aria-hidden="true" size={15} />,
      onSelect: () => void change("open"),
    });

  const choices = question
    ? pendingQuestionChoices(item, (option) =>
        option === "Approve"
          ? chat("question.approve")
          : option === "Deny"
            ? chat("question.deny")
            : option,
      )
    : [];
  const structured = Boolean(item.waitQuestion);
  const customOpen = choices.length ? response.custom : replying;
  const answer = questionAnswer(choices, response);
  const submitQuestion = (custom?: string, attachments?: ChatAttachment[]) => {
    const answer = questionAnswer(choices, { ...response, text: custom ?? "" });
    return send(
      answer.text,
      "",
      attachments,
      structured
        ? { indexes: answer.indexes, custom: answer.custom || undefined }
        : undefined,
      ...nativeQuestionAnswer(Boolean(questions?.length), answer),
    );
  };
  const changeResponse = (next: typeof response) => {
    setResponse(next);
    if (next.custom && !response.custom) openReply();
  };
  let action: ReactNode = null;
  if (readOnly || questionForm || (question && choices.length)) action = null;
  else if (primary === "options")
    action = (
      <div
        aria-label={t("item.options")}
        className="flex min-w-0 flex-wrap items-center gap-1.5"
        role="group"
      >
        {item.options!.map((option) => {
          const label = pendingOptionLabel(option);
          const recommended = option === item.recommendation;
          // The option's name is its label; the recommended mark is only
          // described, so the name stays exactly the option (DEV-296).
          return (
            <Fragment key={option}>
              <Button
                aria-describedby={recommended ? recommendedId : undefined}
                className="h-auto min-h-[27px] py-1 text-left whitespace-normal"
                data-busy={sendingOption === option ? "true" : undefined}
                disabled={Boolean(busy)}
                onClick={() => void send(label, option)}
                size="sm"
                variant={recommended ? "primary" : "secondary"}
              >
                <span>{label}</span>
                {recommended ? (
                  <span
                    aria-hidden="true"
                    className="fdy-pending-item-recommended flex-none font-normal whitespace-nowrap opacity-80"
                  >
                    · {t("item.recommended")}
                  </span>
                ) : null}
              </Button>
              {recommended ? (
                <span className="sr-only" id={recommendedId}>
                  {t("item.recommended")}
                </span>
              ) : null}
            </Fragment>
          );
        })}
      </div>
    );
  else if (primary === "reply" && !replying)
    action = (
      <Button
        className={question ? "justify-self-start" : undefined}
        disabled={Boolean(busy)}
        onClick={openReply}
        size="sm"
      >
        <CornerDownLeft aria-hidden="true" size={14} />
        {t(decision || onItsItem ? "item.questionReply" : "item.reply")}
      </Button>
    );
  else if (primary === "open")
    action = (
      <Button onClick={() => onOpenMessage(item)} size="sm">
        {primaryOpenLabel}
        <ArrowRight aria-hidden="true" size={14} />
      </Button>
    );
  // A decision the assistant made is undone in its conversation: the person
  // reads what it said there and replies, if they disagree.
  else if (assistantDecided && item.sessionId)
    action = (
      <Button onClick={() => onOpenMessage(item)} size="sm" variant="secondary">
        {t("item.openAssistantAnswer")}
        <ArrowRight aria-hidden="true" size={14} />
      </Button>
    );

  const secondaryReply =
    canReply && !question && primary !== "reply" && !replying ? (
      <Button
        className={question ? "justify-self-start" : undefined}
        disabled={Boolean(busy)}
        onClick={openReply}
        size="sm"
        variant="ghost"
      >
        <CornerDownLeft aria-hidden="true" size={14} />
        {t(question ? "item.questionReply" : "item.reply")}
      </Button>
    ) : null;
  const closers =
    !decision && canClose && where !== "item" && !item.approval
      ? closeActions.map(({ state, Icon, label }) => (
          <Button
            disabled={Boolean(busy)}
            key={state}
            onClick={() => void change(state)}
            size="sm"
            variant="ghost"
          >
            <Icon aria-hidden="true" size={14} />
            {label}
          </Button>
        ))
      : null;

  const replyArea =
    canReply && (question ? customOpen : replying) ? (
      <PendingReply
        compact={compact}
        draft={draft}
        drafts={drafts}
        inputRef={replyRef}
        item={item}
        onCancel={() => {
          setReplying(false);
          if (question && response.custom)
            setResponse({ ...response, custom: false });
        }}
        onDraftChange={setDraft}
        onSend={(text, attachments) =>
          question
            ? submitQuestion(text, attachments)
            : send(text, "", attachments)
        }
        sending={busy === "send"}
        title={question ? topic : title}
      />
    ) : null;
  const approvalButtons =
    approvalCard && choices.length && canReply ? (
      <PendingItemApprovalActions
        busy={Boolean(busy)}
        choices={choices}
        hasQuestions={Boolean(questions?.length)}
        item={item}
        onAnswer={(value, ...structured) =>
          void send(value, value, [], undefined, ...structured)
        }
        onDenyWithReason={() =>
          changeResponse({ ...response, indexes: [], custom: true })
        }
        reasonOpen={response.custom}
        sendingKey={sendingOption}
      />
    ) : null;
  const sentFact = noticeText ? (
    <span className="fdy-pending-item-card-sent">{noticeText}</span>
  ) : null;
  const meta =
    (!rowHeader && (resolved || !grouped)) ||
    sentFact ||
    handedReasonText ||
    item.occurrences > 1 ? (
      <MetaLine className="text-2xs leading-[1.4] text-ink-faint">
        {!question &&
        showOrigin &&
        (origin.kind !== "chat" || !item.sessionId) ? (
          <span className="text-ink">
            {t(`item.origin.${origin.kind}`, { name: origin.name })}
          </span>
        ) : null}
        {rowHeader ? null : resolved ? (
          <time
            className="tabular-nums"
            dateTime={resolvedAt}
            title={fullWhen(resolvedAt)}
          >
            {t("item.resolved", {
              state: t(pendingStatusKey(item)),
              when: compactWhen(resolvedAt),
            })}
          </time>
        ) : grouped ? null : (
          <CompactTime at={item.createdAt} />
        )}
        {question && sentFact}
        {question && handedReasonText ? (
          <span className="fdy-pending-item-reason">{handedReasonText}</span>
        ) : null}
        {item.occurrences > 1 ? (
          <span>{t("item.occurrences", { count: item.occurrences })}</span>
        ) : null}
        {!question && sentFact}
      </MetaLine>
    ) : null;
  const resolution = (
    <>
      {assistantDecided ? (
        <p className="fdy-pending-item-decided min-w-0">
          <Badge dot={false} size="xs" tone="brass">
            {t("item.assistantDecided")}
          </Badge>
        </p>
      ) : null}
      {assistantDecided && item.answer?.trim() ? (
        <ClampedText clamp={2} className="fdy-pending-item-answer" tone="ink">
          {item.answer.trim()}
          {item.answerReason ? `\n${item.answerReason}` : ""}
        </ClampedText>
      ) : null}
      {assistantClosed && !closeReason ? (
        <p className="fdy-pending-item-closed min-w-0">
          <Badge dot={false} size="xs">
            {t("item.assistantClosed")}
          </Badge>
        </p>
      ) : null}
      {assistantClosed && closeReason ? (
        <ClampedText clamp={2} className="fdy-pending-item-closed" tone="ink">
          {t("item.assistantClosedReason", { reason: closeReason })}
        </ClampedText>
      ) : null}
    </>
  );

  const statusLabel = resolved
    ? t(pendingStatusKey(item))
    : item.source === "helper_stuck"
      ? t("item.stuckStatus")
      : handedByAssistant
        ? t("item.handedStatus")
        : item.source === "turn_failed"
          ? t("item.failedStatus")
          : item.source === "needs_hands" && item.rule === "permission"
            ? t("item.approvalStatus")
            : undefined;
  const cardStatus = statusLabel ? (
    <Badge
      dot={false}
      size="xs"
      tone={
        resolved ? "neutral" : item.source === "turn_failed" ? "error" : "warn"
      }
    >
      {statusLabel}
    </Badge>
  ) : null;

  return (
    <PendingCardFrame
      titleId={titleId}
      rowHeader={rowHeader}
      data-state={item.state}
      data-source={item.source}
      data-question={question || undefined}
      heading={
        question ? (
          <div className="grid min-w-0 gap-0.5">
            {rowHeader ? null : (
              <PendingQuestionHeader
                item={item}
                title={
                  questionForm
                    ? questions!.length > 1
                      ? chat("question.titleMany", { count: questions!.length })
                      : questions![0]?.header?.trim() || chat("question.title")
                    : item.approval
                      ? t("item.permissionTitle")
                      : topic
                }
                titleId={titleId}
              />
            )}
            {sourceLine}
          </div>
        ) : (
          <PendingCardHeader
            title={
              lead
                ? t(`source.${item.source}`)
                : leadSpeaker
                  ? leadSpeaker + " " + title
                  : title
            }
            titleId={titleId}
            rowHeader={rowHeader}
            sourceLine={sourceLine}
            status={cardStatus}
          />
        )
      }
      icon={
        <IconBox
          aria-hidden="true"
          className={resolved ? "opacity-60" : undefined}
          size={compact ? "composer" : "chat"}
          tone={resolved ? "muted" : tone}
        >
          <KindIcon size={compact ? 13 : 15} />
        </IconBox>
      }
      menu={
        <RowMenu
          disabled={Boolean(busy)}
          items={menu}
          label={t("item.more", { title: decision ? topic : title })}
        />
      }
    >
      {question ? (
        <PendingQuestionContent
          compact={compact}
          item={item}
          meta={meta}
          structured={questionForm}
        >
          {item.assumed ? (
            <Badge tone="warn">{chat("question.state.assumed")}</Badge>
          ) : null}
          {resolution}
          {action}
          {questionForm && questions ? (
            <QuestionForm
              busy={Boolean(busy)}
              multiline
              questions={questions}
              responses={questions.map(
                (q, i) => responses[i] ?? initialQuestionResponse(q),
              )}
              onChange={(i, response) =>
                setResponses({ ...responses, [i]: response })
              }
              onSubmit={async (answers, questionSelections) => {
                if (
                  await send(
                    answers.join("\n"),
                    "",
                    [],
                    undefined,
                    answers,
                    questionSelections,
                  )
                )
                  setResponses({});
              }}
              readOnly={!canReply}
              sendLabel={t("item.send")}
            />
          ) : approvalButtons ? (
            <>
              {resolved ? null : approvalButtons}
              {replyArea}
            </>
          ) : choices.length ? (
            <QuestionFields
              allowOther={item.waitQuestion?.allowOther}
              approval={item.approval}
              choices={choices}
              customControl={replyArea}
              disabled={Boolean(busy)}
              labelledBy={rowHeader ? undefined : titleId}
              multiSelect={
                item.waitQuestion?.multiSelect ??
                item.questionDetails?.multiSelect
              }
              onChange={changeResponse}
              readOnly={!canReply}
              response={response}
            />
          ) : (
            replyArea
          )}
          {canReply &&
          !questionForm &&
          choices.length &&
          !customOpen &&
          !approvalButtons ? (
            <Button
              busy={busy === "send"}
              className="justify-self-start"
              disabled={Boolean(busy) || !answer.text}
              onClick={() => void submitQuestion()}
              size="sm"
              variant="primary"
            >
              {t("item.send")}
            </Button>
          ) : null}
          {closers ? (
            <div className="flex flex-wrap gap-1.5">{closers}</div>
          ) : null}
          {error ? <Alert size="compact" title={error} tone="error" /> : null}
        </PendingQuestionContent>
      ) : (
        <PendingCardBody
          rowHeader={rowHeader}
          meta={meta}
          actions={
            action || secondaryReply || closers ? (
              <>
                {action}
                {secondaryReply}
                {closers}
              </>
            ) : null
          }
        >
          {lead ? (
            <div className="fdy-pending-item-lead min-w-0">
              <ClampedText
                clamp={4}
                lessLabel={t("item.showLess")}
                moreLabel={t("item.showMore")}
                tone="ink"
              >
                {leadSpeaker ? (
                  <strong className="fdy-pending-item-speaker">
                    {leadSpeaker}{" "}
                  </strong>
                ) : null}
                {lead}
              </ClampedText>
            </div>
          ) : null}
          {item.origin && !resolved && where !== "item" ? (
            <PendingOriginLine origin={item.origin} />
          ) : null}
          {hint ? (
            <p className="fdy-pending-item-fix text-xs leading-[1.5] text-ink-muted">
              {hint}
            </p>
          ) : null}
          {resolution}
          {handedNote ||
          (handedReasonText && item.handedReason !== "assistant_timeout") ? (
            <div className="fdy-pending-item-handed min-w-0 rounded-lg bg-panel-soft px-2.5 py-2">
              <ClampedText
                clamp={3}
                lessLabel={t("item.showLess")}
                moreLabel={t("item.showMore")}
                size="sm"
                tone="ink"
              >
                <strong className="font-semibold">
                  {t("item.fromAssistant")}
                </strong>{" "}
                {handedNote || handedReasonText}
              </ClampedText>
            </div>
          ) : handedReasonText ? (
            <p className="fdy-pending-item-reason min-w-0 text-xs leading-[1.5] text-ink-muted wrap-anywhere">
              {handedReasonText}
            </p>
          ) : null}
          {detail ? (
            <ClampedText
              clamp={3}
              className="fdy-pending-item-excerpt"
              lessLabel={t("item.showLess")}
              moreLabel={t("item.showMore")}
              size="xs"
            >
              {detail}
            </ClampedText>
          ) : null}
          {approvalDetail ? (
            <div className="fdy-pending-item-approval min-w-0 rounded-lg bg-panel-soft px-2.5 py-2">
              <ClampedText
                clamp={3}
                className="font-mono break-all"
                lessLabel={t("item.showLess")}
                moreLabel={t("item.showMore")}
                size="xs"
                tone="ink"
              >
                {approvalDetail}
              </ClampedText>
            </div>
          ) : null}
          {shown ? (
            <blockquote
              aria-label={
                shown === "context" ? t("item.context") : t("item.error")
              }
              className="fdy-pending-item-shown max-h-60 overflow-y-auto rounded-r-sm border-l-2 border-line-strong py-0.5 pl-2.5 text-xs leading-[1.55] whitespace-pre-wrap text-ink-muted wrap-anywhere"
            >
              {shown === "context" ? item.context : item.excerpt}
            </blockquote>
          ) : null}
          {replyArea}
          {error ? <Alert size="compact" title={error} tone="error" /> : null}
        </PendingCardBody>
      )}
    </PendingCardFrame>
  );
}
