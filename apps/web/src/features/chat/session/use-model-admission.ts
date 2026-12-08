import { useEffect, useState } from "react";
import type { ModelOption } from "@bd777/foundry-protocol";
import { getWorkspaceModelOptions } from "../../../api/model-options";

export function useModelAdmission(
  active: boolean,
  workspaceId: string,
  profileId: string | undefined,
  model: string,
) {
  const key = JSON.stringify([workspaceId, profileId]);
  const [catalog, setCatalog] = useState<{
    key: string;
    options: ModelOption[];
  }>();
  const [exact, setExact] = useState<{
    key: string;
    model: string;
    option?: ModelOption;
  }>();
  useEffect(() => {
    if (!active || !workspaceId || !profileId) return;
    const controller = new AbortController();
    const load = async () => {
      let cursor: string | undefined;
      const options: ModelOption[] = [];
      do {
        const page = await getWorkspaceModelOptions(
          workspaceId,
          profileId,
          { cursor },
          controller.signal,
        );
        options.push(...page.options);
        if (page.nextCursor === cursor) break;
        cursor = page.nextCursor;
      } while (cursor && !controller.signal.aborted);
      if (!controller.signal.aborted) setCatalog({ key, options });
    };
    void load().catch(() => {});
    return () => controller.abort();
  }, [active, key, profileId, workspaceId]);
  const matched = catalog?.key === key ? catalog.options : [];
  const selectedKnown = matched.some(
    (option) => (option.model ?? "") === model,
  );
  useEffect(() => {
    if (
      !active ||
      !workspaceId ||
      !profileId ||
      !model ||
      selectedKnown ||
      catalog?.key !== key
    )
      return;
    const controller = new AbortController();
    void getWorkspaceModelOptions(
      workspaceId,
      profileId,
      { model },
      controller.signal,
    ).then(
      ({ options }) => {
        if (!controller.signal.aborted)
          setExact({
            key,
            model,
            option: options.find((option) => option.model === model),
          });
      },
      () => {},
    );
    return () => controller.abort();
  }, [active, catalog?.key, key, model, profileId, selectedKnown, workspaceId]);
  const selected =
    matched.find((option) => (option.model ?? "") === model) ??
    (exact?.key === key && exact.model === model ? exact.option : undefined);
  return { options: matched, selected };
}
