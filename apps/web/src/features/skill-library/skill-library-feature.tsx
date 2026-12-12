import { ToastFeedback } from "../../components/ui/toast";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  DeviceProjection,
  DeviceTool,
  PromotedSkill,
  SkillRepository,
} from "@bd777/foundry-protocol";
import { setMyDefaultSkills } from "../../api";
import {
  connectorPackages,
  myDefaultSkills,
  skillRepositories,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { PageSurface } from "../../components/ui/page-surface";
import { SkillCatalogList } from "../../components/skills/skill-catalog-list";
import {
  toNormalizedPromotedSkill,
  type NormalizedSkill,
} from "../../components/skills/skill-models";
import { AddRepositoryDialog } from "./add-repository-dialog";
import { SkillRepositoriesSection } from "./skill-repositories-section";
import { PageHeader } from "../../components/ui/page-header";
import { readPageQuery } from "../../lib/page-query";

export interface SkillLibraryFeatureProps {
  catalog: PromotedSkill[];
  /** The catalog has not been read yet: it shows as loading, not empty. */
  catalogLoading?: boolean;
  devices: DeviceProjection[];
  /** What the devices reported about programs skills and bundles need. */
  deviceTools?: DeviceTool[];
  /** Admins follow repositories, roll them back and resume them. */
  canManage: boolean;
  /** Reloads the catalog after the library changed. */
  onChanged: () => Promise<void>;
}

const sameSet = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * The server's skill library: every published skill, where it came from and
 * which of your workspaces use it. Checked skills are your defaults; every
 * workspace on your devices gets them unless it selected a same-named skill.
 */
export function SkillLibraryFeature({
  catalog,
  catalogLoading,
  devices,
  deviceTools,
  canManage,
  onChanged,
}: SkillLibraryFeatureProps) {
  const { t } = useTranslation(["skills", "common"]);
  const defaults = useLive(myDefaultSkills, undefined);
  const setDefaults = useLiveMutation(myDefaultSkills, undefined);
  const saved = useMemo(
    () => (defaults.data ? new Set(defaults.data.skillIds) : undefined),
    [defaults.data],
  );
  const defaultBundles = useMemo(
    () => new Set(defaults.data?.bundleIds ?? []),
    [defaults.data],
  );
  const [draft, setDraft] = useState<Set<string>>(new Set());
  const [statusFilter, setStatusFilter] = useState("all");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const repositoryList = useLive(skillRepositories, undefined);
  const packageList = useLive(connectorPackages, undefined);
  // Undefined until the first answer, so the page never claims "none" early.
  const repositories = repositoryList.data;
  /** Why the repositories could not be listed: shown in their section. */
  const repositoriesError = repositoryList.error
    ? repositoryList.error instanceof Error
      ? repositoryList.error.message
      : String(repositoryList.error)
    : "";
  const connectorPackageList = packageList.data ?? [];
  const [adding, setAdding] = useState<{ repository?: SkillRepository }>();
  const requestedRepositoryId = readPageQuery("repository");
  const requestedSkillId = readPageQuery("skill");

  const readRepositories = useLiveRefresh(skillRepositories, undefined);
  const readPackages = useLiveRefresh(connectorPackages, undefined);
  const refresh = async () => {
    await Promise.all([
      readRepositories().catch(() => undefined),
      readPackages().catch(() => undefined),
      onChanged(),
    ]);
  };
  // Picked skills whose folder left their repository, by skill id.
  const missing = useMemo(
    () =>
      new Map(
        (repositories ?? []).flatMap((repo) =>
          repo.skills.flatMap((skill) =>
            skill.missing ? [[skill.skillId, repo.label] as const] : [],
          ),
        ),
      ),
    [repositories],
  );

  // The drafts start from the defaults the first answer holds.
  const seeded = useRef(false);
  useEffect(() => {
    if (!defaults.data || seeded.current) return;
    seeded.current = true;
    setDraft(new Set(defaults.data.skillIds));
  }, [defaults.data]);
  useEffect(() => {
    if (defaults.error)
      setError(
        defaults.error instanceof Error
          ? defaults.error.message
          : String(defaults.error),
      );
  }, [defaults.error]);

  const skills = useMemo(() => {
    const labels = new Map(devices.map((device) => [device.id, device.label]));
    return catalog.map((skill) => toNormalizedPromotedSkill(skill, labels));
  }, [catalog, devices]);
  const packagesByRepository = useMemo(
    () =>
      new Map(
        connectorPackageList.flatMap((entry) =>
          entry.repositoryId ? [[entry.repositoryId, entry] as const] : [],
        ),
      ),
    [connectorPackageList],
  );

  const toggle = (skill: NormalizedSkill) =>
    setDraft((current) => {
      const next = new Set(current);
      if (next.has(skill.id)) next.delete(skill.id);
      else next.add(skill.id);
      return next;
    });

  // A bundle default applies at once; skill defaults wait for Save.
  const toggleDefaultBundle = async (id: string) => {
    const next = new Set(defaultBundles);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setError("");
    try {
      const result = await setMyDefaultSkills([...(saved ?? [])], [...next]);
      setDefaults((current) => ({
        skillIds: current?.skillIds ?? [],
        bundleIds: result.bundleIds ?? [],
      }));
      await onChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const { skillIds } = await setMyDefaultSkills([...draft]);
      setDefaults((current) => ({ ...current, skillIds }));
      setDraft(new Set(skillIds));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PageSurface variant="library">
      <PageHeader
        title={t("library.title")}
        description={t("library.description")}
      />
      {error ? <ToastFeedback tone="error" title={error} /> : null}
      <SkillRepositoriesSection
        canManage={canManage}
        defaultBundleIds={defaultBundles}
        deviceTools={deviceTools ?? []}
        devices={devices}
        packagesByRepository={packagesByRepository}
        requestedRepositoryId={requestedRepositoryId}
        requestedSkillId={requestedSkillId}
        onToggleDefaultBundle={(id) => void toggleDefaultBundle(id)}
        onAdd={(repository) => setAdding({ repository })}
        onChanged={refresh}
        loadError={repositoriesError}
        repositories={repositories}
      />
      <SkillCatalogList
        loading={catalogLoading}
        emptyState={{
          title: t("library.emptyTitle"),
          body: t("library.emptyBody"),
        }}
        headerActions={
          catalog.length ? (
            <>
              <span className="text-xs text-ink-faint">
                {t("library.defaultCount", { count: draft.size })}
              </span>
              <Button
                disabled={!saved || saving || sameSet(saved, draft)}
                onClick={() => void save()}
              >
                {saving
                  ? t("common:actions.saving")
                  : t("library.saveDefaults")}
              </Button>
            </>
          ) : null
        }
        mode="workspace"
        onStatusFilterChange={setStatusFilter}
        onToggleSelect={toggle}
        renderBadges={(skill) => {
          const used = skill.promotedSkill?.usedByWorkspaces ?? [];
          return (
            <>
              {missing.has(skill.id) ? (
                <Badge
                  title={t("library.missingTitle", {
                    label: missing.get(skill.id),
                  })}
                  tone="warn"
                >
                  {t("library.missing")}
                </Badge>
              ) : null}
              {used.length ? (
                <Badge dot={false} title={used.join(", ")} tone="neutral">
                  {t("library.usedBy", { count: used.length })}
                </Badge>
              ) : null}
            </>
          );
        }}
        searchPlaceholder={t("workspace.searchPlaceholder")}
        selectedIds={draft}
        selectionDisabled={!saved || saving}
        skills={skills}
        statusFilterOptions={[
          { value: "all", label: t("workspace.filterAll") },
          { value: "default", label: t("library.filterDefault") },
          { value: "other", label: t("library.filterOther") },
        ]}
        statusFilterPredicate={(skill, value) =>
          value === "all" || (value === "default") === draft.has(skill.id)
        }
        statusFilterValue={statusFilter}
        title={t("library.title")}
      />
      {adding ? (
        <AddRepositoryDialog
          devices={devices}
          onChanged={refresh}
          onClose={() => setAdding(undefined)}
          repository={adding.repository}
        />
      ) : null}
    </PageSurface>
  );
}
