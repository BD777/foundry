import { useTranslation } from "react-i18next";
import type { WorkspaceProjection } from "@bd777/foundry-protocol";
import { AppLink } from "../../components/ui/app-link";
import { Button } from "../../components/ui/button";
import {
  SelectMenu,
  type SelectMenuOption,
} from "../../components/ui/select-menu";
import { cn } from "../../lib/cn";
import { workspaceHref } from "../../lib/in-app-navigation";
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
  className,
  loaded = true,
  workspaceId,
  workspaces,
}: {
  className?: string;
  loaded?: boolean;
  workspaceId: string;
  workspaces: WorkspaceProjection[];
}) {
  const { t } = useTranslation("personalAgent");
  const label = workspaceLabel(workspaceId, workspaces, t, loaded);
  if (!label) return null;
  const known = workspaces.some((workspace) => workspace.id === workspaceId);
  if (!workspaceId || !known)
    return (
      <span
        className={cn("text-ink-muted", className)}
        title={className ? label : undefined}
      >
        {label}
      </span>
    );
  return (
    <AppLink
      className={cn(linkClass, className)}
      href={workspaceHref(workspaceId)}
      title={className ? label : undefined}
    >
      {label}
    </AppLink>
  );
}
