import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionLink, WorkspaceProjection } from "@bd777/foundry-protocol";
import { getSessionLink, isNotFoundForCaller } from "../../api";
import { AppLink } from "../../components/ui/app-link";
import { Button } from "../../components/ui/button";
import {
  SelectMenu,
  type SelectMenuOption,
} from "../../components/ui/select-menu";
import { chatHref, workspaceHref } from "../../lib/in-app-navigation";
import { workspaceLabel } from "./items-marks";

export const linkClass =
  "text-ink underline decoration-line underline-offset-2 hover:text-brand";

/** The workspaces an item may live in: the person's own, never an assistant's home. */
export function homeChoices(workspaces: WorkspaceProjection[]) {
  return workspaces.filter(
    (workspace) => !workspace.archivedAt && workspace.kind !== "personal_agent",
  );
}

/** `homeChoices` as menu options; the folder tells same-named workspaces apart. */
export function homeOptions(
  workspaces: WorkspaceProjection[],
): SelectMenuOption[] {
  return homeChoices(workspaces).map((workspace) => ({
    value: workspace.id,
    label: workspace.name,
    meta: workspace.localPath,
  }));
}

/**
 * The workspace choice that moves an item's home, opened from the item's
 * menu. "" is the assistant's inbox.
 */
export function HomeChooser({
  home,
  onCancel,
  onChoose,
  pending,
  workspaces,
}: {
  home: string;
  onCancel: () => void;
  onChoose: (workspaceId: string) => void;
  pending: boolean;
  workspaces: WorkspaceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <SelectMenu
        ariaLabel={t("items.home.choose")}
        busy={pending}
        className="w-64 max-w-full"
        disabled={pending}
        onChange={onChoose}
        options={[
          { value: "", label: t("items.home.inbox") },
          ...homeOptions(workspaces),
        ]}
        value={home}
      />
      <Button disabled={pending} onClick={onCancel} size="sm" variant="ghost">
        {t("items.home.cancel")}
      </Button>
    </div>
  );
}

/** A workspace by name, linked to its page while the person can see it. */
export function WorkspaceName({
  loaded = true,
  workspaceId,
  workspaces,
}: {
  loaded?: boolean;
  workspaceId: string;
  workspaces: WorkspaceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  const label = workspaceLabel(workspaceId, workspaces, t, loaded);
  if (!label) return null;
  const known = workspaces.some((workspace) => workspace.id === workspaceId);
  if (!workspaceId || !known)
    return <span className="text-ink-muted">{label}</span>;
  return (
    <AppLink className={linkClass} href={workspaceHref(workspaceId)}>
      {label}
    </AppLink>
  );
}

/**
 * The chat that follows an item, named 「跟进中」: a link to the chat while the
 * person may view it; plain text while it is read or when it is hidden.
 */
export function FollowingLink({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation("personalAgent");
  const link = useSessionLink(sessionId);
  const label = t("items.detail.following");
  if (!link) return <span className="text-ink-muted">{label}</span>;
  return (
    <AppLink className={linkClass} href={chatHref(link.id, link.workspaceId)}>
      {label}
    </AppLink>
  );
}

/**
 * The server's name for one session: undefined while it is read, null when
 * the person may not view it (or it is gone). Another failure leaves a link
 * without a title, so the chat stays reachable.
 */
function useSessionLink(sessionId: string): SessionLink | null | undefined {
  const [state, setState] = useState<{
    id: string;
    link: SessionLink | null;
  }>();
  useEffect(() => {
    let cancelled = false;
    getSessionLink(sessionId).then(
      (link) => {
        if (!cancelled) setState({ id: sessionId, link });
      },
      (error: unknown) => {
        if (cancelled) return;
        setState({
          id: sessionId,
          link: isNotFoundForCaller(error)
            ? null
            : { id: sessionId, workspaceId: "", title: "" },
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  return state?.id === sessionId ? state.link : undefined;
}
