import type { ProviderHealth } from "@bd777/foundry-protocol";
import { officialSkills } from "./official-skills.js";
import { allHarnessRuntimes } from "./runtimes/index.js";

/** Local readiness of each native runtime: can it run, and is it signed in. */
export function providerHealthData(): ProviderHealth[] {
  return allHarnessRuntimes().map((adapter) => {
    const health = adapter.health();
    const official = officialSkills(adapter.id);
    return {
      ...health,
      ...(official
        ? {
            officialSkills: official.map(({ name, description }) => ({
              name,
              description,
            })),
          }
        : {}),
    };
  });
}
