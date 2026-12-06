import type { AssistantComposerSkills } from "@bd777/foundry-protocol";
import type {
  SlashMatches,
  SlashSuggestion,
} from "../../components/ui/slash-menu";

type Project = AssistantComposerSkills["projects"][number];

const fold = (text: string) => text.normalize("NFKC").toLowerCase();
const searchable = (text: string) => fold(text).replace(/[\s_.-]+/g, "");

function quotePart(value: string): string {
  return /^[\p{L}\p{N}_-]+$/u.test(value) ? value : JSON.stringify(value);
}

export function projectSkillScopes(
  projects: Project[],
): Map<string, { label: string; reference: string }> {
  const names = new Map<string, number>();
  const pairs = new Map<string, number>();
  const pair = (project: Project) =>
    JSON.stringify([fold(project.name), fold(project.deviceLabel ?? "")]);
  for (const project of projects) {
    const key = fold(project.name);
    names.set(key, (names.get(key) ?? 0) + 1);
    const deviceKey = pair(project);
    pairs.set(deviceKey, (pairs.get(deviceKey) ?? 0) + 1);
  }
  return new Map(
    projects.map((project) => {
      const duplicate = (names.get(fold(project.name)) ?? 0) > 1;
      const qualifier = duplicate
        ? (pairs.get(pair(project)) === 1 && project.deviceLabel) || project.id
        : undefined;
      return [
        project.id,
        {
          label: qualifier ? `${project.name} (${qualifier})` : project.name,
          reference:
            quotePart(project.name) +
            (qualifier ? `(${quotePart(qualifier)})` : ""),
        },
      ];
    }),
  );
}

export function assistantSkillRows(
  catalog: AssistantComposerSkills,
  assistantLabel: string,
  offlineLabel: string,
): SlashSuggestion[] {
  const scopes = projectSkillScopes(catalog.projects);
  return [
    ...catalog.native.map((skill) => ({
      value: skill.name,
      id: `native:${skill.id}`,
      description: skill.description,
      group: assistantLabel,
      tag: assistantLabel,
    })),
    ...catalog.projects.flatMap((project) => {
      const scope = scopes.get(project.id)!;
      return (project.skills ?? []).map((skill) => ({
        value: skill.name,
        id: `${project.id}:${skill.id}`,
        description: skill.description,
        group: scope.label,
        tag: scope.label,
        insertion: `@${scope.reference}/${quotePart(skill.name)}`,
        availability: project.offline ? offlineLabel : undefined,
      }));
    }),
  ];
}

export function assistantWorkspaceRows(
  catalog: AssistantComposerSkills,
  offlineLabel: string,
): SlashSuggestion[] {
  const scopes = projectSkillScopes(catalog.projects);
  return catalog.projects.map((project) => {
    const scope = scopes.get(project.id)!;
    return {
      id: project.id,
      value: project.name,
      tag: project.deviceLabel,
      insertion: `@${scope.reference}`,
      availability: project.offline ? offlineLabel : undefined,
      workspace: { id: project.id, label: scope.label },
    };
  });
}

function fuzzySequence(text: string, query: string): boolean {
  if (query.length < 3) return false;
  let next = 0;
  for (const char of text) {
    if (char === query[next]) next++;
    if (next === query.length) return true;
  }
  return false;
}

function matchRank(
  item: SlashSuggestion,
  query: string,
  exact: string,
): number {
  const name = searchable(item.value);
  if (fold(item.value) === exact) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (fuzzySequence(name, query)) return 3;
  if (searchable(`${item.description ?? ""} ${item.tag ?? ""}`).includes(query))
    return 4;
  return Infinity;
}

function byGroup(items: SlashSuggestion[]): SlashSuggestion[] {
  const groups = new Map<string | undefined, SlashSuggestion[]>();
  for (const item of items) {
    const group = groups.get(item.group);
    if (group) group.push(item);
    else groups.set(item.group, [item]);
  }
  return [...groups.values()].flat();
}

export function findAssistantSkills(
  items: SlashSuggestion[],
  query: string,
  recent: readonly string[],
  browseLimit?: number,
): SlashMatches {
  const exact = fold(query.trim());
  const term = searchable(exact);
  const recency = new Map(recent.map((id, index) => [id, index]));
  const rankRecent = (item: SlashSuggestion) =>
    recency.get(item.id ?? item.value) ?? recent.length;
  const ranked = items
    .map((item) => ({ item, match: term ? matchRank(item, term, exact) : 0 }))
    .filter(({ match }) => Number.isFinite(match))
    .sort(
      (a, b) =>
        a.match - b.match ||
        rankRecent(a.item) - rankRecent(b.item) ||
        a.item.value.localeCompare(b.item.value) ||
        (a.item.tag ?? "").localeCompare(b.item.tag ?? "") ||
        (a.item.id ?? "").localeCompare(b.item.id ?? ""),
    )
    .map(({ item }) => item);
  if (term) {
    const limit = browseLimit ?? 12;
    return {
      items: ranked
        .slice(0, limit)
        .map((item) => ({ ...item, group: undefined })),
      more: ranked.length > limit,
    };
  }
  const native = ranked.filter((item) => !item.insertion);
  const projects = ranked.filter((item) => item.insertion);
  if (browseLimit)
    return {
      items: byGroup([...native, ...projects].slice(0, browseLimit)),
      more: items.length > browseLimit,
    };
  const nativeCount = Math.max(3, 6 - projects.length);
  const projectCount = Math.max(3, 6 - native.length);
  return {
    items: byGroup([
      ...native.slice(0, nativeCount),
      ...projects.slice(0, projectCount),
    ]),
    more: items.length > 6,
  };
}
