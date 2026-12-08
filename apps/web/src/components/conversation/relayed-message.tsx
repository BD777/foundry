import { Link2, MessageCircle } from "lucide-react";
import { Fragment } from "react";
import { Trans, useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { pendingHref } from "../../lib/in-app-navigation";
import { clockTime, fullWhen } from "../../lib/time-format";
import { AppLink } from "../ui/app-link";
import { Badge } from "../ui/badge";
import { Button, buttonVariants } from "../ui/button";
import { ClampedText } from "../ui/clamped-text";
import type { PersonWordsNotice } from "./turn-source";
import { userMessageBubble } from "./user-message-bubble";

const linkPattern = /(https?:\/\/[^\s<>"`，。；！？、：“”‘’《》【】（）]+)/gi;

function AnswerLinks({ text }: { text: string }) {
  return text.split(linkPattern).map((part, index) => {
    if (index % 2 === 0) return part;
    let href = part.replace(/[.,;:!?]+$/, "");
    // A closing parenthesis around a link belongs to the surrounding prose.
    while (
      href.endsWith(")") &&
      href.split(")").length > href.split("(").length
    )
      href = href.slice(0, -1);
    const url = URL.parse(href);
    if (!url) return part;
    const path = url.pathname === "/" ? "" : url.pathname;
    const label =
      url.host + (path.length > 13 ? path.slice(0, 12) + "…" : path);
    return (
      <Fragment key={index}>
        <Button
          asChild
          className="inline-flex max-w-full gap-1 rounded-md bg-surface px-1.5 text-xs leading-5 align-baseline [&>svg]:me-0"
          size="inline"
          variant="link"
        >
          <a href={href} rel="noopener noreferrer" target="_blank" title={href}>
            <Link2 aria-hidden="true" size={13} />
            <span className="truncate">{label}</span>
          </a>
        </Button>
        {part.slice(href.length)}
      </Fragment>
    );
  });
}

function AnswerText({ text, options }: { text?: string; options?: string[] }) {
  return (
    <ClampedText
      as="div"
      className="text-md leading-[1.65]"
      expandOnFocus
      toggleClassName="text-(--fdy-info-text) hover:text-(--fdy-info-text)"
      tone="ink"
    >
      {options?.map((option, index) => (
        <Fragment key={index}>
          <Badge
            className="h-auto min-h-[22px] max-w-full rounded-full bg-surface py-0.5 align-baseline text-xs leading-tight whitespace-normal wrap-anywhere text-ink"
            dot={false}
          >
            {option}
          </Badge>{" "}
        </Fragment>
      ))}
      {text ? <AnswerLinks text={text} /> : null}
    </ClampedText>
  );
}

export function RelayedMessage({
  at,
  relay,
}: {
  at?: string;
  relay: PersonWordsNotice;
}) {
  const { t } = useTranslation("conversation");
  const { answers, kind, pendingItemId, subject, words } = relay;
  const when = at ? new Date(at) : undefined;
  return (
    <article
      className={cn(
        userMessageBubble,
        "max-w-[min(100%,620px)] bg-accent-tint px-4 py-3",
      )}
      data-relay={kind}
    >
      <header className="mb-2.5 flex min-w-0 items-start gap-2 text-xs leading-normal font-medium text-ink-muted">
        <MessageCircle
          aria-hidden="true"
          className="mt-px flex-none"
          size={14}
        />
        <span className="min-w-0 flex-1 wrap-anywhere">
          {subject ? (
            <Trans
              ns="conversation"
              i18nKey={`turnSource.relay.${kind}With`}
              values={{ title: subject }}
              components={{
                subject: pendingItemId ? (
                  <AppLink
                    className={cn(
                      buttonVariants({ size: "inline", variant: "link" }),
                      "text-inherit underline decoration-line underline-offset-3",
                    )}
                    href={pendingHref(pendingItemId)}
                  />
                ) : (
                  <span />
                ),
              }}
            />
          ) : (
            t(`turnSource.relay.${kind}`)
          )}
        </span>
        {when && !Number.isNaN(when.getTime()) ? (
          <time
            className="flex-none text-ink-faint tabular-nums"
            dateTime={at}
            title={fullWhen(at)}
          >
            {clockTime(when, { hour12: false })}
          </time>
        ) : null}
      </header>
      {answers?.length ? (
        <ol className="divide-y divide-line">
          {answers.map(({ question, answer, options }, index) => (
            <li
              className="grid min-w-0 grid-cols-[minmax(12px,auto)_minmax(0,1fr)] gap-x-1.5 gap-y-0.5 py-3 first:pt-0 last:pb-0"
              key={index}
            >
              <span
                aria-hidden="true"
                className="text-sm text-ink-faint tabular-nums"
              >
                {index + 1}
              </span>
              <p className="text-sm leading-normal whitespace-pre-wrap wrap-anywhere text-ink-muted">
                {question}
              </p>
              <div className="col-start-2 min-w-0">
                <AnswerText options={options} text={answer} />
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <AnswerText text={words} />
      )}
    </article>
  );
}
