import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ModelProviderFacts,
  ModelProviderSettings,
} from "@bd777/foundry-protocol";
import {
  getModelProviderFacts,
  saveModelProviderFacts,
} from "../../api/model-provider-facts";
import { AccountUsageWindows } from "../../components/account-usage-windows";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { TextInput, FieldHint } from "../../components/ui/field";
import { FormField, FormFieldGroup } from "../../components/ui/form-field";
import { LoadingState } from "../../components/ui/loading";
import { SelectMenu } from "../../components/ui/select-menu";
import { Subheading } from "../../components/ui/subheading";
import { useToast } from "../../components/ui/toast";
import { MutedText } from "../../components/ui/text";
import { dateTime } from "../../lib/time-format";
import {
  limitFields,
  limitKeys,
  parseProviderScope,
  priceKeys,
  providerScopeDraft,
  type ScopeDraft,
} from "./provider-limit-fields";

interface ProviderTarget {
  profileId: string;
  deviceId?: string;
}

function useProviderFacts({ profileId, deviceId }: ProviderTarget) {
  const [facts, setFacts] = useState<ModelProviderFacts>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    getModelProviderFacts(profileId, deviceId).then(
      (value) => {
        if (active) setFacts(value);
      },
      () => {
        if (active) setLoadFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [profileId, deviceId, reload]);
  return {
    facts,
    loadFailed,
    setFacts,
    refresh: () => setReload((value) => value + 1),
  };
}

export function SubscriptionProviderSettings(
  target: ProviderTarget & { runtime: string },
) {
  const { t } = useTranslation("profiles");
  const { facts, loadFailed, setFacts, refresh } = useProviderFacts(target);
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const notify = useToast();
  const threshold = facts?.settings.subscriptionThresholdPercent ?? 95;
  const windows = facts?.windows ?? [];
  const usage = windows.map((window) => ({
    id: window.limitId,
    label:
      window.model ??
      t(
        window.scope === "account"
          ? "quota.accountScope"
          : "providerLimits.scopeUnknown",
      ),
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    windowMinutes: window.windowMinutes,
  }));
  async function save(value: string) {
    setBusy(true);
    try {
      setFacts(
        await saveModelProviderFacts(target.profileId, target.deviceId, {
          subscriptionThresholdPercent: Number(value),
        }),
      );
      setDraft(undefined);
    } catch {
      notify({ tone: "error", title: t("providerLimits.saveFailed") });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="grid min-w-0 gap-3 border-t border-line-soft pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Subheading as="h4" size="group">
          {t("quota.accountScope")}
        </Subheading>
        <Button size="sm" variant="secondary" disabled={busy} onClick={refresh}>
          {t("quota.refresh")}
        </Button>
      </div>
      {loadFailed ? (
        <Alert
          size="compact"
          tone="warning"
          title={t("providerLimits.readFailed")}
        />
      ) : null}
      {!facts && !loadFailed ? (
        <LoadingState label={t("providerLimits.loading")} />
      ) : null}
      {facts ? (
        <>
          {usage.length ? (
            <AccountUsageWindows
              windows={usage}
              resetAsOf={Date.now()}
              windowFooter={(window, index) => {
                const source = windows[index];
                return source ? (
                  <small>
                    {!window.resetsAt
                      ? `${t("providerLimits.resetUnknown")} · `
                      : ""}
                    {t(`providerLimits.sources.${source.source}`)}
                    {" · "}
                    {source.observedAt
                      ? t("quota.observed", {
                          time: dateTime(source.observedAt),
                        })
                      : t("providerLimits.noObservedTime")}
                  </small>
                ) : null;
              }}
            />
          ) : (
            <MutedText>
              {t(
                facts.quotaStatus === "unsupported" ||
                  target.runtime === "antigravity"
                  ? "quota.unsupported"
                  : "providerLimits.usageUnknown",
              )}
            </MutedText>
          )}
          <form
            className="grid min-w-0 gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft !== undefined && draft !== "") void save(draft);
            }}
          >
            <FormField>
              <span>{t("providerLimits.threshold")}</span>
              <FieldHint>{t("providerLimits.thresholdHint")}</FieldHint>
              <TextInput
                type="number"
                min={0}
                max={100}
                step="any"
                required
                value={draft ?? String(threshold)}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
              />
            </FormField>
            <div>
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={
                  draft === undefined || Number(draft) === threshold || busy
                }
                busy={busy}
              >
                {t("providerLimits.save")}
              </Button>
            </div>
          </form>
        </>
      ) : null}
    </section>
  );
}

export function ProviderLimitsButton(
  target: ProviderTarget & { name: string; models: string[] },
) {
  const { t } = useTranslation("profiles");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        aria-label={t("providerLimits.forProvider", { name: target.name })}
        onClick={() => setOpen(true)}
      >
        {t("providerLimits.title")}
      </Button>
      {open ? (
        <ProviderLimitsDialog {...target} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function ProviderLimitsDialog(
  target: ProviderTarget & {
    name: string;
    models: string[];
    onClose: () => void;
  },
) {
  const { t } = useTranslation("profiles");
  const { facts, loadFailed, refresh } = useProviderFacts(target);
  return (
    <Dialog
      open
      size="editor"
      layout="sectioned"
      title={t("providerLimits.forProvider", { name: target.name })}
      onClose={target.onClose}
    >
      <div className="grid min-w-0 gap-4 p-5">
        {facts ? (
          <ProviderLimitsForm {...target} settings={facts.settings} />
        ) : loadFailed ? (
          <Alert
            size="compact"
            tone="error"
            title={t("providerLimits.readFailed")}
            actions={
              <Button size="sm" onClick={refresh}>
                {t("inspection.retry")}
              </Button>
            }
          />
        ) : (
          <LoadingState label={t("providerLimits.loading")} />
        )}
      </div>
    </Dialog>
  );
}

function ProviderLimitsForm({
  profileId,
  deviceId,
  models,
  settings,
  onClose,
}: ProviderTarget & {
  models: string[];
  settings: ModelProviderSettings;
  onClose: () => void;
}) {
  const { t } = useTranslation("profiles");
  const [drafts, setDrafts] = useState<Map<string, ScopeDraft>>(
    () => new Map(),
  );
  const [model, setModel] = useState("");
  const [newModel, setNewModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const notify = useToast();
  const choices = [
    ...new Set([
      ...models,
      ...Object.keys(settings.models ?? {}),
      ...drafts.keys(),
    ]),
  ].filter(Boolean);
  const draft =
    drafts.get(model) ??
    providerScopeDraft(model ? settings.models?.[model] : settings);
  function change(key: keyof ScopeDraft, value: string) {
    setDrafts(new Map(drafts).set(model, { ...draft, [key]: value }));
  }
  function addModel() {
    const value = newModel.trim();
    if (!value || value.length > 200) return;
    if (!choices.includes(value))
      setDrafts(new Map(drafts).set(value, providerScopeDraft()));
    setModel(value);
    setNewModel("");
  }
  async function save() {
    setInvalid(false);
    let next: ModelProviderSettings;
    try {
      const provider = drafts.has("")
        ? parseProviderScope(drafts.get("")!)
        : { limits: settings.limits, price: settings.price };
      const overrides = new Map(Object.entries(settings.models ?? {}));
      for (const [id, fields] of drafts) {
        if (!id) continue;
        const parsed = parseProviderScope(fields);
        if (parsed.price || parsed.limits) overrides.set(id, parsed);
        else overrides.delete(id);
      }
      next = { ...provider, models: Object.fromEntries(overrides) };
    } catch {
      setInvalid(true);
      return;
    }
    setBusy(true);
    try {
      await saveModelProviderFacts(profileId, deviceId, next);
      onClose();
    } catch {
      notify({ tone: "error", title: t("providerLimits.saveFailed") });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="grid min-w-0 gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="grid min-w-0 gap-2">
        <FormFieldGroup>
          <SelectMenu
            ariaLabel={t("providerLimits.scope")}
            insideDialog
            value={model ? `model:${model}` : "provider"}
            options={[
              { value: "provider", label: t("providerLimits.allModels") },
              ...choices.map((id) => ({ value: `model:${id}`, label: id })),
            ]}
            onChange={(value) =>
              setModel(value === "provider" ? "" : value.slice(6))
            }
            disabled={busy}
          />
        </FormFieldGroup>
        <div className="flex min-w-0 items-end gap-2">
          <FormField className="min-w-0 flex-1">
            <span>{t("providerLimits.modelId")}</span>
            <TextInput
              value={newModel}
              tone="boxed"
              placeholder={t("providerLimits.modelPlaceholder")}
              maxLength={200}
              disabled={busy}
              onChange={(event) => setNewModel(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addModel();
                }
              }}
            />
          </FormField>
          <Button
            type="button"
            size="sm"
            disabled={busy || !newModel.trim()}
            onClick={addModel}
          >
            {t("providerLimits.addModel")}
          </Button>
        </div>
      </div>
      <FieldHint>{t("providerLimits.admissionHint")}</FieldHint>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {limitKeys.map((key) => (
          <FormField key={key}>
            <span>{t(`providerLimits.fields.${key}`)}</span>
            <TextInput
              type="number"
              {...limitFields[key]}
              value={draft[key]}
              disabled={busy}
              onChange={(event) => change(key, event.target.value)}
            />
          </FormField>
        ))}
      </div>
      <Subheading as="h3" size="group">
        {t("providerLimits.price")}
      </Subheading>
      <FieldHint>{t("providerLimits.priceHint")}</FieldHint>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {priceKeys.map((key) => (
          <FormField key={key}>
            <span>{t(`providerLimits.fields.${key}`)}</span>
            <TextInput
              type="number"
              min={0}
              step="any"
              value={draft[key]}
              disabled={busy}
              onChange={(event) => change(key, event.target.value)}
            />
          </FormField>
        ))}
      </div>
      {invalid ? (
        <Alert
          size="compact"
          tone="error"
          title={t("providerLimits.invalid")}
        />
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" disabled={busy} onClick={onClose}>
          {t("providerLimits.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          busy={busy}
          disabled={busy || !drafts.size}
        >
          {t("providerLimits.save")}
        </Button>
      </div>
    </form>
  );
}
