import { ToastFeedback } from "../ui/toast";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  SessionWork,
  WorkAction,
  WorkControlInput,
} from "@bd777/foundry-protocol";
import { controlWorkspaceService } from "../../api";
import { useLive, useLiveRefresh, workspaceServices } from "../../live";
import { workActions, needsConfirmation } from "../../lib/session-work-state";
import { navigateToChat } from "../../lib/in-app-navigation";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { RowMenu } from "../ui/row-menu";
import { WorkStatusIcon } from "../work/work-status-icon";
import { Alert } from "../ui/alert";
import { EmptyState } from "../ui/empty-state";
import { Panel, PanelHeader } from "../ui/panel";
import { WorkspaceServiceTunnels } from "./workspace-service-tunnels";
import { Skeleton } from "../ui/loading";
import { cn } from "../../lib/cn";
import { ServiceNote } from "./service-note";

/** Workspace inventory remains reachable after creator/consumer sessions end. */
export function WorkspaceServices({
  workspaceId,
  canControl = true,
  embedded = false,
}: {
  workspaceId: string;
  canControl?: boolean;
  embedded?: boolean;
}) {
  const { t } = useTranslation(["chat", "workspaces"]);
  const [webServiceCount, setWebServiceCount] = useState(0);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState("");
  const epoch = useRef(0);
  const retry = useRef<
    { item: SessionWork; input: WorkControlInput } | undefined
  >(undefined);
  const inventory = useLive(workspaceServices, { workspaceId });
  const items = inventory.data;
  const loadError = inventory.error ? String(inventory.error) : "";
  const readAgain = useLiveRefresh(workspaceServices, { workspaceId });
  async function refresh(foreground = false) {
    const current = epoch.current;
    if (foreground) setRefreshing(true);
    try {
      // A failed read shows as the entry's error.
      await readAgain().catch(() => undefined);
    } finally {
      if (foreground && current === epoch.current) setRefreshing(false);
    }
  }
  useEffect(() => {
    epoch.current++;
    setWebServiceCount(0);
    setError("");
    setRefreshing(false);
    setBusy("");
    retry.current = undefined;
    return () => {
      epoch.current++;
    };
  }, [workspaceId]);
  async function control(item: SessionWork, action: WorkAction) {
    const current = epoch.current;
    const input =
      retry.current?.item.id === item.id &&
      retry.current.input.action === action &&
      retry.current.input.expectedRevision === item.revision &&
      retry.current.input.expectedReferenceRevision === item.referenceRevision
        ? retry.current.input
        : {
            id: item.id,
            action,
            expectedRevision: item.revision,
            expectedReferenceRevision: item.referenceRevision,
            idempotencyKey: crypto.randomUUID(),
          };
    retry.current = { item, input };
    setBusy(item.id);
    setError("");
    try {
      await controlWorkspaceService(workspaceId, item.id, input);
      if (current !== epoch.current) return;
      retry.current = undefined;
      await refresh();
    } catch (e) {
      if (current === epoch.current) setError(String(e));
    } finally {
      if (current === epoch.current) setBusy("");
    }
  }
  // A removal the device has confirmed is finished: the inventory keeps the
  // record, the person's list does not.
  const visible = items?.filter(
    (item) =>
      item.desiredState !== "removed" ||
      item.observation.confirmedRevision < item.revision,
  );
  const Container = embedded ? "section" : Panel;
  return (
    <Container
      className={cn(
        "grid min-w-0 gap-4.5",
        !embedded && "p-5.5 max-[680px]:p-4",
      )}
      role="region"
      aria-label={t("work.workspaceServices")}
    >
      <PanelHeader>
        <div>
          {!embedded ? <h2>{t("workspaces:services")}</h2> : null}
          <p>{t("work.workspaceServicesNote")}</p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          disabled={refreshing || inventory.loading}
          aria-busy={refreshing || inventory.loading}
          onClick={() => void refresh(true)}
        >
          {refreshing || inventory.loading
            ? t("work.refreshingServices")
            : t("work.refresh")}
        </Button>
      </PanelHeader>
      <WorkspaceServiceTunnels
        key={workspaceId}
        workspaceId={workspaceId}
        services={visible || []}
        onCount={setWebServiceCount}
      />
      {!canControl ? (
        <ServiceNote>{t("work.servicesReadOnly")}</ServiceNote>
      ) : null}
      {loadError ? (
        <Alert tone="error" title={t("work.loadFailed")}>
          {loadError}
        </Alert>
      ) : null}
      {error ? (
        <ToastFeedback tone="error" title={t("work.controlFailed")}>
          {error}
          {retry.current ? (
            <>
              {" "}
              <Button
                size="inline"
                variant="link"
                disabled={Boolean(busy)}
                onClick={() =>
                  void control(
                    retry.current!.item,
                    retry.current!.input.action as WorkAction,
                  )
                }
              >
                {t("work.retryControl")}
              </Button>
            </>
          ) : null}
        </ToastFeedback>
      ) : null}
      {!items && !loadError ? (
        <Skeleton label={t("work.loadingServices")} rows={2} variant="rows" />
      ) : null}
      {visible?.length ? (
        <h3 className="m-0 text-md">{t("workspaces:processes.title")}</h3>
      ) : null}
      {visible?.map((item) => {
        const pending = needsConfirmation(item);
        const statusLabel = pending
          ? t("work.pending")
          : t(`work.status.${item.observation.status}`);
        const count =
          (item.sharedSessionCount ?? item.relatedSessionIds?.length ?? 0) + 1;
        return (
          <article
            key={item.id}
            className="grid min-w-0 gap-2 border-y border-line py-3"
            data-service-id={item.id}
          >
            <div className="flex min-w-0 items-center gap-2">
              <WorkStatusIcon
                kind="process"
                status={pending ? "pending" : item.observation.status}
                label={`${t("work.service")} · ${statusLabel}`}
              />
              <div className="grid min-w-0 flex-1 gap-1 wrap-anywhere">
                <strong className="min-w-0 text-md text-ink">
                  {item.title}
                </strong>
                <span className="text-xs text-ink-muted" role="status">
                  {busy === item.id ? t("work.applying") : statusLabel}
                </span>
              </div>
              <RowMenu
                label={t("work.actionsFor", { title: item.title })}
                disabled={Boolean(busy)}
                items={[
                  ...(canControl
                    ? workActions(item).map((action) => ({
                        key: action,
                        label: t(`work.action.${action}`),
                        onSelect: () => void control(item, action),
                        ...(count > 1 &&
                        ["stop", "pause", "resume"].includes(action)
                          ? {
                              confirm: {
                                title: t("work.sharedActionTitle", {
                                  action: t(`work.action.${action}`),
                                }),
                                body: t("work.sharedActionBody", { count }),
                                action: t(`work.action.${action}`),
                              },
                            }
                          : {}),
                      }))
                    : []),
                  {
                    key: "session",
                    label: t("workspaces:processes.startedBy"),
                    onSelect: () =>
                      navigateToChat(item.sessionId, item.workspaceId),
                  },
                ]}
              />
            </div>
            {count > 1 ? (
              <ServiceNote>{t("work.sharedService", { count })}</ServiceNote>
            ) : null}
            {item.observation.error ? (
              <Alert tone="error" title={t("work.serviceStatusUnconfirmed")}>
                {item.observation.error}
              </Alert>
            ) : null}
          </article>
        );
      })}
      {visible?.length === 0 && webServiceCount === 0 ? (
        <EmptyState
          title={t("work.noWorkspaceServices")}
          body={t("work.emptyServicesBody")}
        />
      ) : null}
    </Container>
  );
}
export function WorkspaceServicesDialog({
  workspaceId,
  onClose,
  canControl = true,
}: {
  workspaceId: string;
  onClose: () => void;
  canControl?: boolean;
}) {
  const { t } = useTranslation("chat");
  return (
    <Dialog
      title={t("work.workspaceServices")}
      description=""
      onClose={onClose}
    >
      <WorkspaceServices
        workspaceId={workspaceId}
        canControl={canControl}
        embedded
      />
    </Dialog>
  );
}
