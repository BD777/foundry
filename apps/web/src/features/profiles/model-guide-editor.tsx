import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModelGuide, ModelGuideSections } from "@bd777/foundry-protocol";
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

function savedNotes(guide: ModelGuide, label: string): string[] {
  const notes = guide.taskNotes;
  return notes && Object.hasOwn(notes, label) ? (notes[label] ?? []) : [];
}

function normalizeTaskLabel(input: string): string {
  const label = input.replace(/\p{White_Space}+/gu, " ").replace(/^ | $/g, "");
  // Match the server's per-character lowercase mapping.
  return Array.from(label, (character) =>
    character === "İ" ? "i" : character.toLowerCase(),
  )
    .join("")
    .replaceAll(" ", "-");
}

export function ModelGuideEditor({
  guide,
  taskTypes,
  initialTaskType,
  onCancel,
  onSaved,
}: {
  guide: ModelGuide;
  taskTypes: string[];
  initialTaskType: string;
  onCancel: () => void;
  onSaved: (guide: ModelGuide) => void;
}) {
  const { t } = useTranslation("profiles");
  const [base, setBase] = useState(guide);
  const [conflict, setConflict] = useState<ModelGuide>();
  const [sections, setSections] = useState<ModelGuideSections>({});
  const [notes, setNotes] = useState(new Map<string, string[]>());
  const [taskType, setTaskType] = useState(
    initialTaskType ||
      Object.keys(guide.taskNotes ?? {})[0] ||
      taskTypes[0] ||
      "",
  );
  const [labelInput, setLabelInput] = useState("");
  const [changeSummary, setChangeSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const notify = useToast();
  const currentNotes = notes.get(taskType) ?? savedNotes(base, taskType);
  const labels = [
    ...new Set([
      ...taskTypes,
      ...Object.keys(base.taskNotes ?? {}),
      ...notes.keys(),
      taskType,
    ]),
  ]
    .filter(Boolean)
    .sort();
  const nextLabel = normalizeTaskLabel(labelInput);

  async function save() {
    if (conflict || busy) return;
    const taskNotes = Object.fromEntries(
      [...notes].map(([id, raw]) => {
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
            {[...notes.keys()].map((id) => (
              <ClampedText key={id} clamp={2} size="xs" previewLabel={id}>
                {savedNotes(conflict, id).join("\n") ||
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
        <div className="grid min-w-0 gap-2">
          {taskType ? (
            <SelectMenu
              ariaLabel={t("modelGuides.taskType")}
              insideDialog
              options={labels.map((label) => ({ value: label, label }))}
              value={taskType}
              onChange={setTaskType}
              disabled={busy}
            />
          ) : null}
          <div className="flex flex-wrap items-end gap-2">
            <FormField className="min-w-0 flex-1">
              <span>{t("modelGuides.newTaskLabel")}</span>
              <TextInput
                value={labelInput}
                onChange={(event) => setLabelInput(event.target.value)}
              />
            </FormField>
            <Button
              type="button"
              disabled={!nextLabel || Array.from(nextLabel).length > 40}
              onClick={() => {
                setTaskType(nextLabel);
                setLabelInput("");
              }}
            >
              {t("modelGuides.useTaskLabel")}
            </Button>
          </div>
          {taskType
            ? taskNoteRows.map((index) => (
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
                      setNotes(new Map(notes).set(taskType, next));
                    }}
                  />
                </FormField>
              ))
            : null}
        </div>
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
            !(Object.keys(sections).length || notes.size)
          }
          busy={busy}
        >
          {t("providerLimits.save")}
        </Button>
      </div>
    </form>
  );
}
