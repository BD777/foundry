import { ClipboardList } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getSessionItemTracking,
  listPersonalAgentItems,
  trackSessionItem,
  untrackSessionItem,
  type SessionItemTracking,
} from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { TextInput } from "../../components/ui/field";
import { SelectMenu } from "../../components/ui/select-menu";
import { itemHref } from "../../lib/in-app-navigation";
import { serverErrorText } from "../../lib/errors";

export function ChatItemTracking({
  sessionId,
  title,
}: {
  sessionId: string;
  title: string;
}) {
  const { t } = useTranslation("chat");
  const [tracking, setTracking] = useState<SessionItemTracking>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const request = new AbortController();
    void getSessionItemTracking(sessionId, request.signal).then(
      (result) => {
        if (!request.signal.aborted) setTracking(result);
      },
      () => undefined,
    );
    return () => request.abort();
  }, [sessionId]);

  if (!tracking) return null;
  const linked = tracking.itemId;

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
        <span className="max-[600px]:sr-only">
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
              <Button asChild>
                <a href={itemHref(linked)}>{t("tracking.openItem")}</a>
              </Button>
            </>
          }
        >
          <p className="break-words">{tracking.text}</p>
          {error ? <Alert tone="error" title={error} /> : null}
        </Dialog>
      ) : open ? (
        <TrackChatDialog
          onClose={() => setOpen(false)}
          onLinked={setTracking}
          sessionId={sessionId}
          title={title}
        />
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
      void listPersonalAgentItems(undefined, {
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

  const ready = existing ? Boolean(itemId) : Boolean(text.trim());

  return (
    <Dialog
      title={t("tracking.action")}
      onClose={onClose}
      busy={busy}
      initialFocus={titleRef}
      footer={
        <Button form={formId} type="submit" disabled={!ready || busy}>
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
        {existing ? (
          <>
            <TextInput
              aria-label={t("tracking.search")}
              onChange={(event) => {
                setQuery(event.target.value);
                setItemId("");
                setOptions([]);
                setSearchError("");
                setSearching(true);
              }}
              placeholder={t("tracking.search")}
              value={query}
              disabled={busy}
            />
            <SelectMenu
              insideDialog
              ariaLabel={t("tracking.existingItem")}
              placeholder={t("tracking.selectItem")}
              busy={searching}
              disabled={busy || !options.length}
              options={options}
              onChange={setItemId}
              value={itemId}
            />
            {!searching && !options.length && !searchError ? (
              <p className="text-sm text-ink-muted">{t("tracking.noItems")}</p>
            ) : null}
            {searchError ? <Alert tone="error" title={searchError} /> : null}
          </>
        ) : (
          <TextInput
            aria-label={t("tracking.title")}
            onChange={(event) => setText(event.target.value)}
            placeholder={t("tracking.title")}
            ref={titleRef}
            value={text}
            disabled={busy}
          />
        )}
        {error ? <Alert tone="error" title={error} /> : null}
      </form>
    </Dialog>
  );
}
