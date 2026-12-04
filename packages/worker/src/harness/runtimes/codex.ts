import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderHealth } from "@bd777/foundry-protocol";
import { codexAccount } from "../native/native-account.js";
import { nativeCliWithUpdate, outdatedNote } from "../native/native-cli.js";
import {
  inspectNativeAccount,
  readOfficialCodexCatalog,
  withCodexControl,
} from "../native/native-inspection.js";
import { clearNativeLoginHealth } from "../native/native-login.js";
import { inspectSelectedAccount } from "../native/native-quota-cache.js";
import type { HarnessRuntimeAdapter, InstalledOfficialSkill } from "./types.js";

function codexHealth(): ProviderHealth {
  const cli = nativeCliWithUpdate("codex");
  const apiKey = process.env.OPENAI_API_KEY;
  let health: ProviderHealth;
  if (!cli.installed) {
    health = {
      provider: "codex",
      status: "unavailable",
      authMode: apiKey ? "env" : "missing",
      secretStored: "local",
      statusDetail: "Codex is not installed on this device.",
    };
  } else {
    const codexLogin = codexAccount();
    if (apiKey || codexLogin) {
      health = {
        provider: "codex",
        status: "healthy",
        accountLabel: apiKey ? undefined : codexLogin?.label,
        authMode: apiKey ? "env" : "local_config",
        secretStored: "local",
        statusDetail: apiKey ? "Environment key is configured." : undefined,
      };
    } else {
      health = {
        provider: "codex",
        status: "missing_auth",
        authMode: "missing",
        secretStored: "local",
        statusDetail:
          "Codex is not signed in on this device. Run the official login here.",
      };
    }
  }
  const outdated = outdatedNote("codex", cli);
  const note =
    outdated && !health.statusDetail?.includes(outdated) ? outdated : undefined;
  return {
    ...health,
    cli,
    ...(note
      ? {
          statusDetail: health.statusDetail
            ? `${health.statusDetail} ${note}`
            : note,
        }
      : {}),
  };
}

async function readCodexOfficialSkills(): Promise<InstalledOfficialSkill[]> {
  const cwd = mkdtempSync(join(tmpdir(), "foundry-official-skills-"));
  try {
    return await withCodexControl(
      "",
      async (call) => {
        const result = await call("skills/list", {
          cwds: [cwd],
          forceReload: true,
        });
        const skills: Array<{
          name?: string;
          description?: string;
          path?: string;
          scope?: string;
        }> = result?.data?.[0]?.skills ?? [];
        return skills
          .filter((skill) => skill.scope === "system" && skill.name)
          .map((skill) => ({
            name: skill.name!,
            description: skill.description,
            path: skill.path,
          }));
      },
      { cwd, env: process.env, args: [] },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export const codexHarnessRuntime: HarnessRuntimeAdapter = {
  id: "codex",
  displayName: "Codex",
  cli: () => nativeCliWithUpdate("codex"),
  health: codexHealth,
  clearCachedHealth: clearNativeLoginHealth,
  inspectAccount: (options) =>
    options?.runtimeGeneration
      ? inspectSelectedAccount(
          "codex",
          options.runtimeGeneration,
          options.refresh,
        )
      : inspectNativeAccount("codex", options?.source),
  readOfficialSkills: readCodexOfficialSkills,
  listNativeModels: () => readOfficialCodexCatalog(),
};
