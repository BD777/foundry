import { ChevronRight } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ModelGuideSummary, ModelTaskType } from "@bd777/foundry-protocol";
import { getModelTaskVocabulary, listModelGuides } from "../../api";
import { ClampedText } from "../../components/ui/clamped-text";
import { SelectMenu } from "../../components/ui/select-menu";
import { ActionRow } from "../../components/ui/action-row";
import { Alert } from "../../components/ui/alert";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadingState } from "../../components/ui/loading";
import { SectionHeader } from "../../components/ui/page-header";
import { SectionPanel } from "../../components/ui/section-panel";
import { MutedText } from "../../components/ui/text";
import { readPageQuery, replacePageQuery } from "../../lib/page-query";
import { relativeWhen } from "../../lib/time-format";
import { UnlinkedModels } from "./unlinked-models";
import { ModelGuideDialog } from "./model-guide-dialog";

/** The orchestrator's guides to each model, with a task-specific preview and details on demand. */
export function ModelGuidesSection({
  servers,
  agents,
}: ComponentProps<typeof UnlinkedModels>["catalog"]) {
  const { t } = useTranslation("profiles");
  const [guides, setGuides] = useState<ModelGuideSummary[]>();
  const [error, setError] = useState(false);
  const [vocabularyFailed, setVocabularyFailed] = useState(false);
  const [taskTypes, setTaskTypes] = useState<ModelTaskType[]>([]);
  const [taskType, setTaskType] = useState("");
  const [revision, setRevision] = useState(0);
  const requested = useRef(readPageQuery("guide"));
  const [openId, setOpenId] = useState(requested.current);

  useEffect(() => {
    let active = true;
    getModelTaskVocabulary().then(
      (vocabulary) => {
        if (active) setTaskTypes(vocabulary.taskTypes);
      },
      () => {
        if (active) setVocabularyFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setGuides(undefined);
    setError(false);
    listModelGuides(taskType).then(
      (list) => {
        if (active)
          setGuides(
            taskType
              ? list.guides.filter((guide) => guide.taskBullets?.length)
              : list.guides,
          );
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [taskType, revision]);

  function show(id: string) {
    setOpenId(id);
    replacePageQuery({ guide: id });
  }

  return (
    <SectionPanel className="grid min-w-0 gap-3">
      <SectionHeader
        level={3}
        title={t("modelGuides.title")}
        description={t("modelGuides.intro")}
      />
      <div className="flex flex-wrap items-center gap-2">
        <SelectMenu
          ariaLabel={t("modelGuides.taskType")}
          value={taskType ? `task:${taskType}` : "all"}
          options={[
            { value: "all", label: t("modelGuides.allTasks") },
            ...taskTypes.map((task) => ({
              value: `task:${task.id}`,
              label: task.archived
                ? t("modelGuides.archivedTask", { label: task.label })
                : task.label,
            })),
          ]}
          onChange={(value) =>
            setTaskType(value === "all" ? "" : value.slice(5))
          }
        />
      </div>
      {vocabularyFailed ? (
        <MutedText>{t("modelGuides.vocabularyFailed")}</MutedText>
      ) : null}
      <UnlinkedModels catalog={{ servers, agents }} />
      {error ? (
        <Alert
          size="compact"
          tone="error"
          title={t("modelGuides.loadFailed")}
        />
      ) : !guides ? (
        <LoadingState label={t("modelGuides.loading")} />
      ) : guides.length === 0 ? (
        <EmptyState
          title={t("modelGuides.title")}
          body={t(taskType ? "modelGuides.emptyTask" : "modelGuides.empty")}
        />
      ) : (
        <ul className="m-0 grid min-w-0 list-none p-0">
          {guides.map((guide) => (
            <li className="min-w-0" key={guide.id}>
              <ActionRow
                aria-label={t("modelGuides.open", { name: guide.displayName })}
                className="flex items-center gap-3"
                density="compact"
                variant="table"
                onClick={() => show(guide.id)}
              >
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <strong className="min-w-0 truncate text-sm">
                      {guide.displayName}
                    </strong>
                    <code className="min-w-0 truncate font-mono text-2xs text-ink-faint">
                      {guide.id}
                    </code>
                    <MutedText as="small" tone="faint">
                      {t("modelGuides.aliasCount", { count: guide.aliasCount })}
                    </MutedText>
                  </span>
                  <MutedText as="small" tone="faint">
                    {t("modelGuides.updated", {
                      name: guide.updatedBy.name,
                      time: relativeWhen(guide.updatedAt),
                    })}
                  </MutedText>
                </span>
                <ChevronRight
                  aria-hidden
                  className="flex-none text-ink-faint"
                  size={16}
                />
              </ActionRow>
              <div className="grid min-w-0 gap-1 px-2.5 pb-3">
                <ClampedText clamp={2} size="xs">
                  {guide.summary || t("modelGuides.noSummary")}
                </ClampedText>
                {guide.taskBullets?.length ? (
                  <ul className="m-0 grid min-w-0 list-outside list-disc gap-1 p-0 marker:text-ink-faint">
                    {guide.taskBullets.map((bullet, index) => (
                      <li className="min-w-0" key={index}>
                        <ClampedText clamp={2} size="xs">
                          {bullet}
                        </ClampedText>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {openId ? (
        <ModelGuideDialog
          guideId={openId}
          taskTypes={taskTypes}
          taskType={taskType}
          onSaved={() => setRevision((value) => value + 1)}
          onClose={() => {
            setOpenId("");
            replacePageQuery({ guide: "" });
          }}
        />
      ) : null}
    </SectionPanel>
  );
}
