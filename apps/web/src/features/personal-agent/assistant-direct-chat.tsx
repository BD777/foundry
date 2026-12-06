import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatAttachment } from "@bd777/foundry-protocol";
import {
  startTrackedChat,
  type TrackedChatStart,
} from "../../api/personal-agent";
import {
  annotatedPromptText,
  sentAnnotation,
  type ConversationAnnotation,
} from "../../components/conversation/annotations";
import {
  composerWorkspaceOffset,
  type ComposerWorkspaceReference,
} from "../../components/conversation/conversation-types";
import { Alert } from "../../components/ui/alert";
import { AppLink } from "../../components/ui/app-link";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { TextInput } from "../../components/ui/field";
import { FieldLabel, FormFieldGroup } from "../../components/ui/form-field";
import { serverErrorText } from "../../lib/errors";
import { chatHref, itemHref } from "../../lib/in-app-navigation";

export type PickedWorkspace = ComposerWorkspaceReference & { label: string };
export type OpenStartedChat = (
  receipt: TrackedChatStart,
  trigger: HTMLElement,
) => void;
interface DirectChatIntent {
  workspace: PickedWorkspace;
  text: string;
  annotations: ConversationAnnotation[];
  attachments: ChatAttachment[];
}

export function AssistantDirectChat({
  assistantId,
  workspace,
  text,
  annotations,
  busy,
  attachments,
  removeSentFiles,
  clear,
  onOpenChat,
}: {
  assistantId: string;
  workspace?: PickedWorkspace;
  text: string;
  annotations: ConversationAnnotation[];
  busy: boolean;
  attachments: ChatAttachment[];
  removeSentFiles: (files: readonly ChatAttachment[]) => void;
  clear: () => void;
  onOpenChat?: OpenStartedChat;
}) {
  const { t } = useTranslation("personalAgent");
  const [intent, setIntent] = useState<DirectChatIntent>();
  const [receipt, setReceipt] = useState<TrackedChatStart>();
  const trigger = useRef<HTMLButtonElement>(null);
  const receiptLinks = useRef<HTMLDivElement>(null);
  const offset = workspace
    ? composerWorkspaceOffset(text, workspace.token)
    : -1;
  const draft =
    workspace && offset >= 0
      ? (
          text.slice(0, offset) + text.slice(offset + workspace.token.length)
        ).trim()
      : "";
  return (
    <>
      {workspace && draft ? (
        <div className="grid justify-items-end gap-1">
          <Button
            size="sm"
            variant="ghost"
            ref={trigger}
            disabled={busy}
            onClick={() =>
              setIntent({ workspace, text: draft, annotations, attachments })
            }
          >
            {t("conversation.directChat.action", {
              workspace: workspace.label,
            })}
          </Button>
        </div>
      ) : null}
      {receipt ? (
        <div
          ref={receiptLinks}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
        >
          <span className="text-ink-muted">
            {t(
              receipt.status === "queued"
                ? "conversation.directChat.queued"
                : receipt.status === "failed"
                  ? "conversation.directChat.failed"
                  : "conversation.directChat.created",
            )}
          </span>
          <Button asChild size="inline" variant="link">
            <AppLink href={itemHref(receipt.itemId)}>
              {t("conversation.directChat.openItem")}
            </AppLink>
          </Button>
          <Button asChild size="inline" variant="link">
            <AppLink
              href={chatHref(receipt.sessionId, receipt.workspaceId)}
              onClick={(event) => {
                if (
                  !onOpenChat ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                onOpenChat(receipt, event.currentTarget);
              }}
            >
              {t("conversation.directChat.openChat")}
            </AppLink>
          </Button>
        </div>
      ) : null}
      {intent ? (
        <ConfirmTrackedChat
          assistantId={assistantId}
          intent={intent}
          returnFocusTo={trigger.current}
          onClose={() => setIntent(undefined)}
          onStarted={(result) => {
            setReceipt(result);
            setIntent(undefined);
            removeSentFiles(intent.attachments);
            clear();
            requestAnimationFrame(() =>
              receiptLinks.current?.querySelector("a")?.focus(),
            );
          }}
        />
      ) : null}
    </>
  );
}

function ConfirmTrackedChat({
  assistantId,
  intent,
  returnFocusTo,
  onClose,
  onStarted,
}: {
  assistantId: string;
  intent: DirectChatIntent;
  returnFocusTo: HTMLButtonElement | null;
  onClose: () => void;
  onStarted: (result: TrackedChatStart) => void;
}) {
  const { t } = useTranslation("personalAgent");
  const formId = useId();
  const titleId = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(
    intent.text.split(/\r?\n/, 1)[0]?.slice(0, 100) ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ title: string; id: string } | undefined>(undefined);
  return (
    <Dialog
      title={t("conversation.directChat.action", {
        workspace: intent.workspace.label,
      })}
      busy={busy}
      initialFocus={titleRef}
      returnFocusTo={returnFocusTo}
      onClose={onClose}
      footer={
        <Button
          form={formId}
          variant="primary"
          type="submit"
          disabled={!title.trim()}
          busy={busy}
        >
          {t("conversation.directChat.confirm")}
        </Button>
      }
    >
      <form
        id={formId}
        className="grid gap-3"
        onSubmit={async (event) => {
          event.preventDefault();
          const text = title.trim();
          if (!text || busy) return;
          if (attempt.current?.title !== text)
            attempt.current = { title: text, id: crypto.randomUUID() };
          setBusy(true);
          setError("");
          try {
            onStarted(
              await startTrackedChat(assistantId, {
                workspaceId: intent.workspace.id,
                title: text,
                inputId: attempt.current.id,
                prompt: intent.annotations.length
                  ? annotatedPromptText(intent.text, intent.annotations)
                  : intent.text,
                annotations: intent.annotations.map(sentAnnotation),
                attachments: intent.attachments,
              }),
            );
          } catch (reason) {
            setError(serverErrorText(reason));
          } finally {
            setBusy(false);
          }
        }}
      >
        <FormFieldGroup>
          <FieldLabel htmlFor={titleId}>
            {t("conversation.directChat.title")}
          </FieldLabel>
          <TextInput
            id={titleId}
            ref={titleRef}
            tone="boxed"
            value={title}
            disabled={busy}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </FormFieldGroup>
        {error ? <Alert title={error} tone="error" /> : null}
      </form>
    </Dialog>
  );
}
