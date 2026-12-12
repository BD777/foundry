import { accountErrorMessage } from "./account-error-message";
import { ToastFeedback } from "../../components/ui/toast";
import {
  officialContextWindow,
  parseContextWindow,
} from "@bd777/foundry-protocol";
import { FieldHint, TextInput } from "../../components/ui/field";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentModelOption,
  AgentProfileProjection,
  DeviceProjection,
} from "@bd777/foundry-protocol";
import type { CreateAgentProfileInput } from "../../api-types";
import { createAgentProfile, listAgentModels } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { FormFieldGroup } from "../../components/ui/form-field";
import { Subheading } from "../../components/ui/subheading";
import { MutedText } from "../../components/ui/text";
import { ModelCombobox } from "../../components/agent-runtime/model-combobox";
import { RuntimeDefaultFields } from "../../components/agent-runtime/runtime-default-fields";
import { LoadingState } from "../../components/ui/loading";
import {
  catalogModel,
  supportedAntigravityEffort,
} from "../../lib/agent-effort";

/**
 * Device-only defaults of a login or a connector's launch environment; the
 * catalog and controls are shared with connections. `below` sets it under
 * its row instead of beside the account's details.
 */
export function DeviceAccountDefaults({
  device,
  profile,
  onRefresh,
  placement = "beside",
}: {
  device: DeviceProjection;
  profile: AgentProfileProjection;
  onRefresh: () => Promise<void>;
  placement?: "beside" | "below";
}) {
  const { t } = useTranslation(["profiles", "common"]);
  const [draft, setDraft] = useState<CreateAgentProfileInput>({
    id: profile.id,
    deviceId: device.id,
    configScope: "device",
    connectionType:
      profile.connectionType === "external" ? "external" : "local_login",
    runtime: profile.runtime,
    label: profile.label,
    model: profile.model ?? "",
    antigravityEffort: profile.antigravityEffort,
    antigravityPermissionMode: profile.antigravityPermissionMode,
    claudeEffort: profile.claudeEffort,
    claudePermissionMode: profile.claudePermissionMode,
    codexReasoningEffort: profile.codexReasoningEffort,
    codexSandboxMode: profile.codexSandboxMode,
    codexApprovalPolicy: profile.codexApprovalPolicy,
    codexSpeed: profile.codexSpeed,
    contextWindows: profile.contextWindows,
    promptPrefix: profile.promptPrefix,
  });
  const [windows, setWindows] = useState<Record<string, string>>(
    Object.fromEntries(
      Object.entries(profile.contextWindows ?? {}).map(([model, tokens]) => [
        model,
        String(tokens),
      ]),
    ),
  );
  // A connector's launch environment offers its own models, not an
  // official catalog, and its own default.
  const external = profile.connectionType === "external";
  const provider = { provider: profile.label };
  const invalidWindow = Object.values(windows).some(
    (value) => value.trim() && parseContextWindow(value) === undefined,
  );
  const [catalog, setCatalog] = useState<AgentModelOption[]>([]);
  const models = catalog.map((row) => row.id);
  const [loading, setLoading] = useState(false);
  const [catalogHint, setCatalogHint] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<"success" | "error">(
    "success",
  );
  /** `refresh` asks the device again rather than reuse this page's read. */
  async function load(refresh = false) {
    if (loading || device.status !== "connected") return;
    setLoading(true);
    setCatalogHint("");
    setLoadError("");
    try {
      const result = await listAgentModels(draft, { reuse: !refresh });
      setCatalog(result);
      setCatalogHint(
        external
          ? t("accountDefaults.external.catalog", provider)
          : t(`accountDefaults.${profile.runtime}Catalog`),
      );
    } catch (cause) {
      setLoadError(
        cause instanceof Error
          ? cause.message
          : external
            ? t("accountDefaults.external.loadFailed", provider)
            : t("accountDefaults.loadFailed"),
      );
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  const invalidModel =
    !!draft.model && models.length > 0 && !models.includes(draft.model);
  return (
    <section
      className={
        placement === "below"
          ? "grid min-w-0 content-start gap-4 border-t border-line-soft pt-4"
          : "grid min-w-0 content-start gap-4 border-l border-line-soft pl-6 max-[960px]:border-t max-[960px]:border-l-0 max-[960px]:pt-5 max-[960px]:pl-0"
      }
      aria-label={t("accountDefaults.sectionLabel", {
        runtime: profile.runtime,
      })}
    >
      <header className="grid gap-1">
        <Subheading as="h4" size="group">
          {t("accountDefaults.title", { device: device.label })}
        </Subheading>
        <MutedText>{t("accountDefaults.hint")}</MutedText>
      </header>
      <FormFieldGroup>
        <span>{t("accountDefaults.defaultModel")}</span>
        <ModelCombobox
          ariaLabel={
            external
              ? t("accountDefaults.external.modelLabel", provider)
              : t("accountDefaults.modelLabel", { runtime: profile.runtime })
          }
          allowCustom={false}
          disabled={device.status !== "connected"}
          value={draft.model ?? ""}
          options={models}
          busy={loading}
          placeholder={
            external
              ? t("accountDefaults.external.providerDefault", provider)
              : t("accountDefaults.nativeDefault")
          }
          onRefresh={() => void load(true)}
          hint={catalogHint}
          onChange={({ value }) =>
            setDraft({
              ...draft,
              model: value,
              ...(profile.runtime === "antigravity" && catalog.length > 0
                ? {
                    antigravityEffort: supportedAntigravityEffort(
                      catalogModel(catalog, value),
                      draft.antigravityEffort,
                    ),
                  }
                : {}),
            })
          }
        />
        {loading ? (
          <LoadingState
            label={
              external
                ? t("accountDefaults.external.loading", provider)
                : t("accountDefaults.loading")
            }
          />
        ) : loadError ? (
          <Alert
            tone="error"
            size="compact"
            title={accountErrorMessage(loadError)}
            actions={
              <Button
                size="sm"
                variant="secondary"
                disabled={device.status !== "connected"}
                onClick={() => void load(true)}
              >
                {t("inspection.retry")}
              </Button>
            }
          />
        ) : catalogHint ? (
          <FieldHint as="small" className="mt-0">
            {catalogHint}
          </FieldHint>
        ) : null}
        {invalidModel ? (
          <Alert
            role="status"
            tone="warning"
            size="compact"
            title={
              external
                ? t("accountDefaults.external.invalidModel", provider)
                : t("accountDefaults.invalidModel")
            }
          />
        ) : null}
        {draft.model ? (
          <Button
            size="sm"
            variant="ghost"
            className="justify-self-start"
            onClick={() =>
              setDraft({
                ...draft,
                model: "",
                ...(profile.runtime === "antigravity" && catalog.length > 0
                  ? {
                      antigravityEffort: supportedAntigravityEffort(
                        catalogModel(catalog, ""),
                        draft.antigravityEffort,
                      ),
                    }
                  : {}),
              })
            }
          >
            {external
              ? t("accountDefaults.external.useProviderDefault", provider)
              : t("accountDefaults.useNativeDefault")}
          </Button>
        ) : null}
      </FormFieldGroup>
      {profile.runtime === "codex" ? (
        <FormFieldGroup>
          <label htmlFor={`context-window-${profile.id}`}>
            {t("accountDefaults.contextWindow")}
          </label>
          <TextInput
            id={`context-window-${profile.id}`}
            tone="boxed"
            value={windows[draft.model ?? ""] ?? ""}
            disabled={!draft.model || busy || device.status !== "connected"}
            aria-invalid={invalidWindow || undefined}
            placeholder={t("accountDefaults.contextAutomatic")}
            onChange={(event) =>
              setWindows({
                ...windows,
                [draft.model!]: event.currentTarget.value,
              })
            }
          />
          <FieldHint as="small" className="mt-0">
            {!draft.model
              ? t("accountDefaults.contextChooseModel")
              : t("accountDefaults.contextHint", {
                  limit:
                    officialContextWindow(draft.model)?.toLocaleString() ??
                    t("accountDefaults.contextNativeLimit"),
                })}
          </FieldHint>
          {invalidWindow ? (
            <FieldHint as="small" className="mt-0" tone="error" role="alert">
              {t("contextWindows.invalid")}
            </FieldHint>
          ) : null}
        </FormFieldGroup>
      ) : null}
      <RuntimeDefaultFields
        catalog={catalog}
        model={draft.model}
        runtime={profile.runtime}
        value={draft}
        inherit
        onChange={(patch) => setDraft({ ...draft, ...patch })}
      />
      <div className="flex flex-wrap items-center gap-2.5 text-xs">
        <Button
          size="sm"
          variant="secondary"
          disabled={
            busy ||
            invalidModel ||
            invalidWindow ||
            loading ||
            (!!draft.model && !models.includes(draft.model)) ||
            device.status !== "connected"
          }
          onClick={async () => {
            setBusy(true);
            setMessage("");
            setMessageTone("success");
            try {
              await createAgentProfile({
                ...draft,
                contextWindows: Object.fromEntries(
                  Object.entries(windows).flatMap(([model, value]) => {
                    const tokens = parseContextWindow(value);
                    return tokens === undefined ? [] : [[model, tokens]];
                  }),
                ),
              });
              await onRefresh();
              setMessage(t("accountDefaults.saved"));
            } catch (cause) {
              setMessageTone("error");
              setMessage(
                cause instanceof Error
                  ? cause.message
                  : t("accountDefaults.saveFailed"),
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? t("common:actions.saving") : t("accountDefaults.save")}
        </Button>
        {message ? (
          <ToastFeedback
            tone={messageTone}
            title={accountErrorMessage(message)}
          />
        ) : null}
      </div>
    </section>
  );
}
