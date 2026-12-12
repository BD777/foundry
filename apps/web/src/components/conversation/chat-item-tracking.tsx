import { Check, ClipboardList } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getSessionItemTracking,
  trackSessionItem,
  untrackSessionItem,
  type SessionItemTracking,
} from "../../api";
import { readAssistantItems } from "../../live";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  CommandLoading,
} from "../ui/command";
import { Dialog } from "../ui/dialog";
import { FieldHint, fieldVariants, TextInput } from "../ui/field";
import { FieldLabel, FormFieldGroup } from "../ui/form-field";
import { SelectMenu } from "../ui/select-menu";
import { itemHref } from "../../lib/in-app-navigation";
import { serverErrorText } from "../../lib/errors";

export function ChatItemTracking({
  sessionId,
  title,
  showLabel = false,
}: {
  sessionId: string;
  title: string;
  showLabel?: boolean;
}) {
  const { t } = useTranslation("chat");
  const [tracking, setTracking] = useState<SessionItemTracking>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const shouldRead = !showLabel || (open && !tracking);
  useEffect(() => {
    if (!shouldRead) return;
    const request = new AbortController();
    void getSessionItemTracking(sessionId, request.signal).then(
      (result) => {
        if (!request.signal.aborted) setTracking(result);
      },
      (reason) => {
        if (!request.signal.aborted && showLabel)
          setError(serverErrorText(reason));
      },
    );
    return () => request.abort();
  }, [sessionId, shouldRead, showLabel]);

  if (!tracking && !showLabel) return null;
  const linked = tracking?.itemId;

  return (
    <>
      <Button
        onClick={() => {
          setError("");
          setOpen(true);
        }}
        size="sm"
        title={t(linked ? "tracking.tracked" : "tracking.action")}
        variant="ghost"
      >
        <ClipboardList aria-hidden="true" size={14} />
        <span className={showLabel ? undefined : "max-[600px]:sr-only"}>
          {t(linked ? "tracking.tracked" : "tracking.action")}
        </span>
      </Button>
      {open && linked ? (
        <Dialog
          title={t("tracking.tracked")}
          onClose={() => setOpen(false)}
          busy={busy}
          footer={
            <>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError("");
                  try {
                    setTracking(await untrackSessionItem(sessionId, linked));
                    setOpen(false);
                  } catch (reason) {
                    setError(serverErrorText(reason));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t("tracking.unlink")}
              </Button>
              <Button asChild variant="primary">
                <a href={itemHref(linked)}>{t("tracking.openItem")}</a>
              </Button>
            </>
          }
        >
          <p className="break-words">{tracking?.text}</p>
          {error ? <Alert tone="error" title={error} /> : null}
        </Dialog>
      ) : open && tracking ? (
        <TrackChatDialog
          onClose={() => setOpen(false)}
          onLinked={setTracking}
          sessionId={sessionId}
          title={title}
        />
      ) : open ? (
        <Dialog title={t("tracking.action")} onClose={() => setOpen(false)}>
          {error ? (
            <Alert tone="error" title={error} />
          ) : (
            <p>{t("tracking.loading")}</p>
          )}
        </Dialog>
      ) : null}
    </>
  );
}

function TrackChatDialog({
  onClose,
  onLinked,
  sessionId,
  title,
}: {
  onClose: () => void;
  onLinked: (result: SessionItemTracking) => void;
  sessionId: string;
  title: string;
}) {
  const { t } = useTranslation("chat");
  const formId = useId();
  const titleId = useId();
  const titleHintId = useId();
  const searchId = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(title);
  const [existing, setExisting] = useState(false);
  const [query, setQuery] = useState("");
  const [itemId, setItemId] = useState("");
  const [options, setOptions] = useState<{ label: string; value: string }[]>(
    [],
  );
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submission = useRef({ body: "", key: "" });

  useEffect(() => {
    if (!existing) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void readAssistantItems(undefined, {
        view: "open",
        q: query,
        limit: 25,
      }).then(
        ({ items }) => {
          if (!current) return;
          setOptions(
            items.map((item) => ({ label: item.text, value: item.id })),
          );
          setSearching(false);
        },
        (reason: unknown) => {
          if (!current) return;
          setSearchError(serverErrorText(reason));
          setSearching(false);
        },
      );
    }, 200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [existing, query]);

  const titleMissing = !existing && !text.trim();
  const ready = existing ? Boolean(itemId) : !titleMissing;

  return (
    <Dialog
      title={t("tracking.action")}
      onClose={onClose}
      busy={busy}
      initialFocus={titleRef}
      footer={
        <Button
          form={formId}
          type="submit"
          variant="primary"
          disabled={!ready}
          busy={busy}
          aria-describedby={titleMissing ? titleHintId : undefined}
        >
          {t("tracking.confirm")}
        </Button>
      }
    >
      <form
        className="grid gap-3"
        id={formId}
        onSubmit={async (event) => {
          event.preventDefault();
          if (!ready || busy) return;
          setBusy(true);
          setError("");
          const body = existing ? { itemId } : { text: text.trim() };
          const serialized = JSON.stringify(body);
          if (submission.current.body !== serialized) {
            submission.current = { body: serialized, key: crypto.randomUUID() };
          }
          try {
            onLinked(
              await trackSessionItem(sessionId, body, submission.current.key),
            );
          } catch (reason) {
            const current = await getSessionItemTracking(sessionId).catch(
              () => undefined,
            );
            if (current?.itemId) onLinked(current);
            else setError(serverErrorText(reason));
          } finally {
            setBusy(false);
          }
        }}
      >
        <FormFieldGroup>
          <FieldLabel as="span">{t("tracking.destination")}</FieldLabel>
          <SelectMenu
            insideDialog
            ariaLabel={t("tracking.destination")}
            value={existing ? "existing" : "new"}
            options={[
              { label: t("tracking.newItem"), value: "new" },
              { label: t("tracking.existingItem"), value: "existing" },
            ]}
            onChange={(value) => {
              setExisting(value === "existing");
              setSearching(value === "existing");
              setSearchError("");
            }}
            disabled={busy}
          />
        </FormFieldGroup>
        {existing ? (
          <FormFieldGroup>
            <FieldLabel htmlFor={searchId}>{t("tracking.search")}</FieldLabel>
            <Command label={t("tracking.search")} shouldFilter={false}>
              <CommandInput
                id={searchId}
                className={fieldVariants({ tone: "boxed" })}
                onValueChange={(value) => {
                  setQuery(value);
                  setItemId("");
                  setOptions([]);
                  setSearchError("");
                  setSearching(true);
                }}
                value={query}
                disabled={busy}
              />
              <CommandList className="max-h-44">
                {searching ? (
                  <CommandLoading className="px-2.5 py-2 text-xs text-ink-muted">
                    {t("tracking.searching")}
                  </CommandLoading>
                ) : searchError ? null : (
                  <>
                    <CommandEmpty>{t("tracking.noItems")}</CommandEmpty>
                    {options.map((option) => (
                      <CommandItem
                        key={option.value}
                        value={option.value}
                        onSelect={setItemId}
                        disabled={busy}
                        className="text-sm"
                      >
                        <span className="min-w-0 flex-1 whitespace-normal wrap-anywhere">
                          {option.label}
                        </span>
                        {itemId === option.value ? (
                          <Check
                            aria-label={t("tracking.selected")}
                            size={15}
                            className="flex-none text-brand"
                          />
                        ) : null}
                      </CommandItem>
                    ))}
                  </>
                )}
              </CommandList>
            </Command>
            {searchError ? <Alert tone="error" title={searchError} /> : null}
          </FormFieldGroup>
        ) : (
          <FormFieldGroup>
            <FieldLabel htmlFor={titleId}>{t("tracking.title")}</FieldLabel>
            <TextInput
              id={titleId}
              aria-describedby={titleMissing ? titleHintId : undefined}
              onChange={(event) => setText(event.target.value)}
              ref={titleRef}
              tone="boxed"
              type="text"
              value={text}
              disabled={busy}
            />
            {titleMissing ? (
              <FieldHint id={titleHintId}>
                {t("tracking.titleRequired")}
              </FieldHint>
            ) : null}
          </FormFieldGroup>
        )}
        {error ? <Alert tone="error" title={error} /> : null}
      </form>
    </Dialog>
  );
}
