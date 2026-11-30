import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ResourceInstance,
  WindowsWindowAccessResult,
  WindowsWindowChoice,
} from "@bd777/foundry-protocol";
import { windowsWindowAccess } from "../../api";
import { Button } from "../../components/ui/button";
import { ButtonRow } from "../../components/ui/button-row";
import { Dialog } from "../../components/ui/dialog";
import { FieldHint } from "../../components/ui/field";
import { LoadingState } from "../../components/ui/loading";
import { useResourceAction } from "./resource-action";

function useAccessResult() {
  const { t } = useTranslation("resources");
  return (result: WindowsWindowAccessResult) => {
    if (result.ok) return;
    const code = result.errorCode ?? "target_unavailable";
    throw new Error(
      t(`windows.errors.${code}`, {
        defaultValue: t(`missing.cua_driver_windows_${code}`, {
          defaultValue: result.error || t("windows.failed"),
        }),
      }),
    );
  };
}

export function WindowsWindowActions({
  device,
  canChoose,
  disabled,
  onChanged,
}: {
  device: ResourceInstance["source"];
  canChoose: boolean;
  disabled: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation("resources");
  const checkResult = useAccessResult();
  const action = useResourceAction<"list" | "request" | "revoke">(false);
  const [windows, setWindows] = useState<WindowsWindowChoice[]>();
  const [open, setOpen] = useState(false);

  const list = () =>
    void action.run("list", async () => {
      setOpen(true);
      setWindows(undefined);
      const result = await windowsWindowAccess(device.id, { action: "list" });
      checkResult(result);
      setWindows(result.windows ?? []);
      return "";
    });
  const request = (choice: string) =>
    void action.run("request", async () => {
      const result = await windowsWindowAccess(device.id, {
        action: "request",
        choice,
      });
      checkResult(result);
      onChanged();
      setOpen(false);
      return t("windows.approved");
    });
  const revoke = () =>
    void action.run("revoke", async () => {
      checkResult(await windowsWindowAccess(device.id, { action: "revoke" }));
      onChanged();
      return t("windows.revoked");
    });

  return (
    <>
      <ButtonRow>
        {canChoose ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={list}
            disabled={disabled || Boolean(action.running)}
          >
            {t("windows.choose")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={revoke}
          disabled={disabled || Boolean(action.running)}
        >
          {action.running === "revoke"
            ? t("windows.revoking")
            : t("windows.revoke")}
        </Button>
      </ButtonRow>
      {!open && (action.notice || action.error) ? (
        <FieldHint role={action.error ? "alert" : "status"}>
          {action.error || action.notice}
        </FieldHint>
      ) : null}
      {open ? (
        <Dialog
          title={t("windows.choose")}
          description={t("windows.chooseDescription", { device: device.label })}
          onClose={() => setOpen(false)}
          busy={Boolean(action.running)}
          footer={
            <Button
              size="sm"
              variant="secondary"
              onClick={list}
              disabled={disabled || Boolean(action.running)}
            >
              {t("windows.reload")}
            </Button>
          }
        >
          {action.running ? (
            <LoadingState
              label={t(
                action.running === "request"
                  ? "windows.waiting"
                  : "windows.loading",
                { device: device.label },
              )}
            />
          ) : null}
          {action.error ? (
            <FieldHint role="alert">{action.error}</FieldHint>
          ) : null}
          {!action.running && windows?.length === 0 ? (
            <FieldHint>{t("windows.empty")}</FieldHint>
          ) : null}
          {!action.running && windows?.length ? (
            <ul className="grid min-w-0 gap-1">
              {windows.map((window) => (
                <li className="min-w-0" key={window.id}>
                  <Button
                    variant="ghost"
                    className="h-auto w-full min-w-0 flex-col items-start justify-start gap-0.5 py-2 text-left whitespace-normal"
                    disabled={disabled}
                    onClick={() => request(window.id)}
                  >
                    <span dir="auto" className="max-w-full wrap-anywhere">
                      {window.title}
                    </span>
                    <span
                      dir="auto"
                      className="max-w-full text-xs text-ink-muted wrap-anywhere"
                    >
                      {window.app}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </Dialog>
      ) : null}
    </>
  );
}
