import { useTranslation } from "react-i18next";
import type {
  AgentProfileProjection,
  ProfileDefinition,
} from "@bd777/foundry-protocol";
import type { ModelGuideTarget } from "../../api";
import { Alert } from "../../components/ui/alert";
import { CopyButton } from "../../components/ui/copy-button";
import { FieldHint } from "../../components/ui/field";
import { MutedText } from "../../components/ui/text";
import { guideTargetKey, useModelGuideLookup } from "./use-model-guide-lookup";

interface UsedModel {
  target: ModelGuideTarget;
  usedBy: string[];
}

export function UnlinkedModels({
  catalog,
}: {
  catalog: { servers: ProfileDefinition[]; agents: AgentProfileProjection[] };
}) {
  const { t } = useTranslation("profiles");
  const entries = new Map<string, UsedModel>();
  for (const row of [...catalog.servers, ...catalog.agents]) {
    const kind =
      "origin" in row && row.origin !== "server"
        ? row.connectionType === "local_login"
          ? "subscription"
          : row.connectionType === "external"
            ? "environment"
            : "discovered"
        : "api";
    for (const model of [row.model, ...(row.models ?? [])]) {
      if (!model) continue;
      const target = {
        providerKind: kind,
        providerId: row.id,
        runtime: row.runtime,
        model,
      };
      const key = guideTargetKey(target);
      if (!entries.has(key)) entries.set(key, { target, usedBy: [row.label] });
    }
  }
  const candidates = [...entries.values()];
  const { resolutionOf } = useModelGuideLookup(
    candidates.map((row) => row.target),
  );
  const unlinked = candidates.flatMap((row) => {
    const resolution = resolutionOf(row.target);
    return resolution && !resolution.guide ? [{ ...row, resolution }] : [];
  });
  if (!unlinked.length) return null;
  return (
    <Alert
      data-unlinked-models
      size="compact"
      tone="warning"
      title={t("modelGuides.unlinkedTitle")}
    >
      <div className="grid min-w-0 gap-2">
        <FieldHint className="mt-0">{t("modelGuides.unlinkedIntro")}</FieldHint>
        <ul className="m-0 grid min-w-0 list-none gap-2 p-0">
          {unlinked.map(({ target, usedBy, resolution }) => {
            const example = t(
              resolution.suggestedIdTaken
                ? "modelGuides.unlinkedAliasExample"
                : "modelGuides.unlinkedCreateExample",
              { id: resolution.suggestedId, model: target.model },
            );
            return (
              <li
                className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
                key={guideTargetKey(target)}
              >
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <code className="min-w-0 truncate font-mono text-sm">
                      {target.model}
                    </code>
                    <MutedText as="small" tone="faint">
                      {t("modelGuides.unlinkedSuggested", {
                        id: resolution.suggestedId,
                      })}
                    </MutedText>
                  </span>
                  <MutedText as="small" tone="faint">
                    {t("modelGuides.unlinkedUsedBy", {
                      places: usedBy.join(", "),
                    })}
                  </MutedText>
                </span>
                <CopyButton
                  copiedLabel={t("modelGuides.copiedExample")}
                  label={t("modelGuides.copyExample")}
                  text={example}
                />
              </li>
            );
          })}
        </ul>
      </div>
    </Alert>
  );
}
