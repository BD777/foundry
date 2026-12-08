import { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ModelGuide,
  ModelGuideSections,
  ModelTaskType,
} from "@bd777/foundry-protocol";
import { saveModelGuide } from "../../api";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { ClampedText } from "../../components/ui/clamped-text";
import { FieldHint, TextInput, Textarea } from "../../components/ui/field";
import { FormField } from "../../components/ui/form-field";
import { useToast } from "../../components/ui/toast";
import { SelectMenu } from "../../components/ui/select-menu";
import { modelGuideSectionKeys } from "./model-guide-sections";

const taskNoteRows = [0, 1] as const;

export function ModelGuideEditor({
  guide,
  taskTypes,
  initialTaskType,
  onCancel,
  onSaved,
}: {
  guide: ModelGuide;
  taskTypes: ModelTaskType[];
  initialTaskType: string;
  onCancel: () => void;
  onSaved: (guide: ModelGuide) => void;
}) {
  const { t } = useTranslation("profiles");
  const activeTasks = taskTypes.filter((task) => !task.archived);
  const [base, setBase] = useState(guide);
  const [conflict, setConflict] = useState<ModelGuide>();
  const [sections, setSections] = useState<ModelGuideSections>({});
  const [notes, setNotes] = useState<Record<string, string[]>>({});
  const [taskId, setTaskId] = useState(
    activeTasks.some((task) => task.id === initialTaskType)
      ? initialTaskType
      : (activeTasks[0]?.id ?? ""),
  );
  const [changeSummary, setChangeSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const notify = useToast();
  const currentNotes = notes[taskId] ?? base.taskNotes?.[taskId] ?? [];

  async function save() {
    if (conflict || busy) return;
    const taskNotes = Object.fromEntries(
      Object.entries(notes).map(([id, raw]) => {
        const bullets = raw.map((line) => line.trim()).filter(Boolean);
        return [id, bullets.length ? bullets : null];
      }),
    );
    setBusy(true);
    try {
      const result = await saveModelGuide({
        id: base.id,
        expectedRevision: base.revision,
        changeSummary: changeSummary.trim(),
        sections,
        taskNotes,
      });
      if (result.conflict) setConflict(result.guide);
      else onSaved(result.guide);
    } catch (cause) {
      notify({
        tone: "error",
        title: t("modelGuides.saveFailed"),
        description: cause instanceof Error ? cause.message : undefined,
      });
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
      {conflict ? (
        <Alert
          tone="warning"
          title={t("modelGuides.editConflict", { revision: conflict.revision })}
        >
          <div className="grid min-w-0 gap-2">
            <FieldHint>{t("modelGuides.conflictHint")}</FieldHint>
            {modelGuideSectionKeys
              .filter((key) => key in sections)
              .map((key) => (
                <ClampedText
                  key={key}
                  clamp={2}
                  size="xs"
                  previewLabel={t(`modelGuides.sections.${key}`)}
                >
                  {conflict.sections[key] || t("modelGuides.sectionEmpty")}
                </ClampedText>
              ))}
            {Object.keys(notes).map((id) => (
              <ClampedText
                key={id}
                clamp={2}
                size="xs"
                previewLabel={
                  taskTypes.find((task) => task.id === id)?.label ?? id
                }
              >
                {conflict.taskNotes?.[id]?.join("\n") ||
                  t("modelGuides.sectionEmpty")}
              </ClampedText>
            ))}
            <div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setBase(conflict);
                  setConflict(undefined);
                }}
              >
                {t("modelGuides.reapply")}
              </Button>
            </div>
          </div>
        </Alert>
      ) : null}
      <fieldset className="grid min-w-0 gap-3" disabled={busy}>
        {modelGuideSectionKeys.map((key) => (
          <FormField key={key}>
            <span>{t(`modelGuides.sections.${key}`)}</span>
            <Textarea
              rows={key === "summary" ? 2 : 3}
              maxLength={key === "summary" ? 160 : 4000}
              value={sections[key] ?? base.sections[key] ?? ""}
              onChange={(event) =>
                setSections({ ...sections, [key]: event.target.value })
              }
            />
          </FormField>
        ))}
        {activeTasks.length && taskId ? (
          <div className="grid min-w-0 gap-2">
            <SelectMenu
              ariaLabel={t("modelGuides.taskType")}
              insideDialog
              options={activeTasks.map((task) => ({
                value: task.id,
                label: task.label,
              }))}
              value={taskId}
              onChange={setTaskId}
              disabled={busy}
            />
            {taskNoteRows.map((index) => (
              <FormField key={index}>
                <span>
                  {t("modelGuides.bulletLabel", { index: index + 1 })}
                </span>
                <TextInput
                  maxLength={200}
                  value={currentNotes[index] ?? ""}
                  onChange={(event) => {
                    const next = [...currentNotes];
                    next[index] = event.target.value;
                    setNotes({ ...notes, [taskId]: next });
                  }}
                />
              </FormField>
            ))}
          </div>
        ) : null}
        <FormField>
          <span>{t("modelGuides.changeSummary")}</span>
          <TextInput
            value={changeSummary}
            required
            onChange={(event) => setChangeSummary(event.target.value)}
          />
        </FormField>
      </fieldset>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" disabled={busy} onClick={onCancel}>
          {t("providerLimits.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={
            busy ||
            Boolean(conflict) ||
            !changeSummary.trim() ||
            !(Object.keys(sections).length || Object.keys(notes).length)
          }
          busy={busy}
        >
          {t("providerLimits.save")}
        </Button>
      </div>
    </form>
  );
}
