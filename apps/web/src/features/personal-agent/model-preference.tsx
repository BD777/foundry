import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { request } from "../../api/http";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/field";
import { serverErrorText } from "../../lib/errors";
import { SettingsField, SettingsGroup } from "./settings-field";

const path = "/api/model-preference";
const limit = 500;

export function ModelPreference() {
  const { t } = useTranslation("personalAgent");
  const field = useId();
  const [saved, setSaved] = useState<string>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [load, setLoad] = useState(0);
  const length = [...draft.trim()].length;

  useEffect(() => {
    let alive = true;
    request<{ preference: string }>("GET", path).then(
      ({ preference }) => {
        if (!alive) return;
        setSaved(preference);
        setDraft(preference);
      },
      (reason) => {
        if (alive) setError(serverErrorText(reason));
      },
    );
    return () => {
      alive = false;
    };
  }, [load]);

  async function save() {
    setBusy(true);
    setError("");
    try {
      const { preference } = await request<{ preference: string }>(
        "PUT",
        path,
        {
          body: { preference: draft.trim() },
        },
      );
      setSaved(preference);
      setDraft(preference);
    } catch (reason) {
      setError(serverErrorText(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsGroup title={t("modelPreference.title")}>
      <SettingsField
        label={t("modelPreference.label")}
        hint={t("modelPreference.hint")}
      >
        <Textarea
          aria-label={t("modelPreference.label")}
          aria-describedby={field}
          aria-invalid={length > limit}
          disabled={saved === undefined || busy}
          onChange={(event) => setDraft(event.currentTarget.value)}
          tone="boxed"
          autoGrow
          value={draft}
        />
      </SettingsField>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span id={field} className="text-xs text-ink-muted">
          {length} / {limit}
        </span>
        {saved === undefined && error ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setError("");
              setLoad(load + 1);
            }}
          >
            {t("modelPreference.retry")}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={
              saved === undefined ||
              busy ||
              draft.trim() === saved ||
              length > limit
            }
            onClick={() => void save()}
          >
            {t(busy ? "modelPreference.saving" : "modelPreference.save")}
          </Button>
        )}
      </div>
      {error ? <Alert tone="error" title={error} /> : null}
    </SettingsGroup>
  );
}
