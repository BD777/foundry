import type {
  ConnectorPackageDevice,
  ConnectorPackageView,
  SkillRepository,
} from "@bd777/foundry-protocol";
import {
  getConnectorPackages,
  listMyDefaultSkills,
  listSkillRepositories,
  type MyDefaultSkills,
} from "../../api";
import { rolloutMoving } from "../../lib/bundle-versions";
import { defineLiveResource } from "../define";

/** How often a page with a running rollout reads its progress. */
export const rolloutPollMs = 3_000;
/** How often a package panel with a device applying reads its progress. */
export const packageProgressPollMs = 3_000;

/**
 * The server's skill repositories. The server publishes no event for a
 * rollout's progress: while one is at work they are read again (one that
 * only waits for offline devices needs no polling).
 */
export const skillRepositories = defineLiveResource<SkillRepository[]>({
  name: "skillRepositories",
  scope: "account",
  read: () => listSkillRepositories(),
  fallback: {
    whileStreamDown: false,
    pollMs: (repositories) =>
      repositories?.some((repo) => rolloutMoving(repo.rollout))
        ? rolloutPollMs
        : undefined,
  },
});

/**
 * Which connector packages relate to a repository. Optional: the repository
 * rows work without it, so a failed read is an empty list.
 */
export const connectorPackages = defineLiveResource<ConnectorPackageView[]>({
  name: "connectorPackages",
  scope: "account",
  read: async () => {
    try {
      const packages = await getConnectorPackages();
      return Array.isArray(packages) ? packages : [];
    } catch {
      return [];
    }
  },
  fallback: { whileStreamDown: false },
});

/** The person's default skills and bundles; edited drafts live in the page. */
export const myDefaultSkills = defineLiveResource<MyDefaultSkills>({
  name: "myDefaultSkills",
  scope: "account",
  read: () => listMyDefaultSkills(),
  fallback: { whileStreamDown: false },
});

/** What the package panel of one connector shows. */
export interface ConnectorPackagePanelRead {
  /** Undefined when the server lists no package for the connector. */
  view?: ConnectorPackageView;
  repository?: SkillRepository;
}

const isApplying = (device: ConnectorPackageDevice): boolean =>
  device.state === "pending" || device.state === "installing";

/**
 * The package of one connector and its repository. While the server applies
 * the selection, each device's progress is followed.
 */
export const connectorPackagePanel = defineLiveResource<
  ConnectorPackagePanelRead,
  { kind: string }
>({
  name: "connectorPackagePanel",
  scope: "account",
  key: ({ kind }) => kind,
  read: async ({ kind }, _signal, current) => {
    const [packages, repositories] = await Promise.all([
      getConnectorPackages(),
      listSkillRepositories(),
    ]);
    const view = packages.find((entry) => entry.connector.kind === kind);
    // Listed before, unlisted now: a later read does not drop what is shown.
    if (!view) return current?.view ? current : {};
    return {
      view,
      repository: repositories.find((item) => item.id === view.repositoryId),
    };
  },
  fallback: {
    whileStreamDown: false,
    pollMs: (panel) =>
      panel?.view?.devices.some(isApplying) ? packageProgressPollMs : undefined,
  },
});
