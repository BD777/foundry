import { useTranslation } from "react-i18next";
import type { PendingItem } from "../api";
import type { FoundryData } from "../api-types";
import { Dialog } from "../components/ui/dialog";
import type { ToastTone } from "../components/ui/toast";
import { EmbeddedChat } from "./embedded-chat";

export interface ItemSource {
  itemId: string;
  entry?: PendingItem;
  sessionId: string;
  trigger: HTMLElement | null;
}

export function ItemSourceDialog({
  data,
  notify,
  onClose,
  source,
  viewerId,
}: {
  data: FoundryData;
  notify: (message: string, tone?: ToastTone) => void;
  onClose: () => void;
  source: ItemSource;
  viewerId?: string;
}) {
  const { t } = useTranslation("personalAgent");

  return (
    <Dialog
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0 max-[700px]:p-0"
      description={
        source.entry ? t("items.needsYou.sourceDescription") : undefined
      }
      onClose={onClose}
      returnFocusTo={source.trigger}
      size="preview"
      title={t("items.needsYou.sourceTitle")}
    >
      <EmbeddedChat
        data={data}
        loadFailedTitle={t("conversation.loadFailed")}
        messageId={source.entry?.messageId}
        notify={notify}
        sessionId={source.sessionId}
        viewerId={viewerId}
      />
    </Dialog>
  );
}
