import { ToastFeedback } from "../ui/toast";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  platformForDeviceSystem,
  type DeviceProjection,
  type WorkspaceProjection,
} from "@bd777/foundry-protocol";
import { createWorkspace, deleteWorkspace, renameWorkspace } from "../../api";
import { Button } from "../ui/button";
import { TextInput } from "../ui/field";
import { WorkspaceDialog } from "./workspace-dialog";
import {
  LocationDescription,
  WorkspaceField,
  WorkspaceForm,
  WorkspaceFormActions,
} from "./workspace-form";
import { folderPathForSubmit } from "./workspace-path-lookup";
import { WorkspacePathPicker } from "./workspace-path-picker";
import { deviceConnection } from "../../lib/device-connection";

export type WorkspaceEdit =
  | { kind: "add" }
  | { kind: "rename" | "remove"; workspace: WorkspaceProjection };

export function WorkspaceEditor({
  edit,
  device,
  activeWorkspaceId,
  onClose,
  onSaved,
  returnFocusTo,
}: {
  edit: WorkspaceEdit;
  device: DeviceProjection;
  activeWorkspaceId: string;
  onClose: () => void;
  onSaved: (
    kind: WorkspaceEdit["kind"],
    workspace: WorkspaceProjection,
  ) => Promise<void>;
  returnFocusTo?: HTMLElement | null;
}) {
  const { t } = useTranslation(["workspaces", "common"]);
  const [value, setValue] = useState(
    edit.kind === "rename" ? edit.workspace.name : "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const removing = edit.kind === "remove";
  const current = removing && edit.workspace.id === activeWorkspaceId;
  // A workspace whose folder is gone can go though it is the current one:
  // nothing can run there. Removing it leaves no workspace selected.
  const folderMissing =
    edit.kind !== "add" &&
    edit.workspace.unavailableOnDevice?.reason === "folder_missing";
  const blocked = current && !folderMissing;
  // Its device is connected (it reported the folder missing); removing
  // never touches the folder.
  const offline = deviceConnection(device) !== "online" && !folderMissing;
  const { pathSyntax } = platformForDeviceSystem(device.system);
  const title = t(`editor.titles.${edit.kind}`);
  const path = folderPathForSubmit(value, pathSyntax, {
    preservePosixTrailingSlash: true,
  });
  async function submit() {
    if (pending.current || blocked || (edit.kind !== "rename" && offline))
      return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      let saved: WorkspaceProjection;
      if (edit.kind === "add") {
        if (!path) return;
        saved = await createWorkspace({ deviceId: device.id, path });
      } else {
        saved =
          edit.kind === "rename"
            ? await renameWorkspace(edit.workspace.id, value.trim())
            : await deleteWorkspace(edit.workspace.id);
      }
      // The mutation has succeeded. Refresh errors must not invite resubmission.
      await onSaved(edit.kind, saved);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("editor.saveFailed"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <WorkspaceDialog
      initialFocus={field}
      returnFocusTo={returnFocusTo}
      title={title}
      description={t(`editor.descriptions.${edit.kind}`, {
        device: device.label,
      })}
      busy={busy}
      onClose={onClose}
    >
      <WorkspaceForm
        aria-busy={busy}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {edit.kind === "add" ? (
          <LocationDescription>{t("editor.addNote")}</LocationDescription>
        ) : null}
        {removing ? (
          <>
            <strong>{edit.workspace.name}</strong>
            <code className="wrap-anywhere">{edit.workspace.localPath}</code>
            <LocationDescription>
              {t("editor.removeNote", { device: device.label })}
            </LocationDescription>
            {blocked ? <p role="status">{t("editor.blocked")}</p> : null}
            {current && !blocked ? (
              <p role="status">{t("editor.removeCurrent")}</p>
            ) : null}
          </>
        ) : (
          <WorkspaceField>
            {edit.kind === "add"
              ? t("editor.folderOn", { device: device.label })
              : t("editor.displayName")}
            {edit.kind === "add" ? (
              <WorkspacePathPicker
                deviceId={device.id}
                syntax={pathSyntax}
                disabled={busy}
                inputRef={field}
                offline={offline}
                onChange={setValue}
                value={value}
              />
            ) : (
              <TextInput
                ref={field}
                aria-label={t("editor.displayNameLabel")}
                tone="boxed"
                value={value}
                required
                maxLength={120}
                placeholder={t("editor.namePlaceholder")}
                disabled={busy}
                onChange={(event) => setValue(event.currentTarget.value)}
              />
            )}
          </WorkspaceField>
        )}
        {offline && edit.kind !== "rename" ? (
          <p role="status">
            {removing ? t("editor.reconnectRemove") : t("editor.reconnectAdd")}
          </p>
        ) : null}
        {error ? <ToastFeedback tone="error" title={error} /> : null}
        <WorkspaceFormActions>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            variant={removing ? "danger" : "primary"}
            type="submit"
            disabled={
              busy ||
              blocked ||
              (offline && edit.kind !== "rename") ||
              (edit.kind === "add" &&
                !folderPathForSubmit(value, pathSyntax)) ||
              (edit.kind === "rename" && !value.trim())
            }
          >
            {busy
              ? t("common:actions.saving")
              : t(`editor.submit.${edit.kind}`)}
          </Button>
        </WorkspaceFormActions>
      </WorkspaceForm>
    </WorkspaceDialog>
  );
}
