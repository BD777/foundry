import { antigravityBoundProfile } from "../native/antigravity.js";
import {
  antigravityHealth,
  inspectAntigravity,
  inspectSelectedAntigravityAccount,
  readAntigravityCatalog,
  readAntigravityOfficialSkills,
} from "../native/antigravity-inspection.js";
import { nativeCli } from "../native/native-cli.js";
import { profileID } from "../profiles.js";
import type { HarnessRuntimeAdapter } from "./types.js";

export const antigravityHarnessRuntime: HarnessRuntimeAdapter = {
  id: "antigravity",
  displayName: "Antigravity",
  cli: () => nativeCli("antigravity"),
  health: () => ({
    ...antigravityHealth(antigravityBoundProfile()),
    cli: nativeCli("antigravity"),
  }),
  inspectAccount: (options) =>
    options?.runtimeGeneration
      ? inspectSelectedAntigravityAccount(
          "antigravity",
          options.runtimeGeneration,
          options.refresh,
          options.profileId,
        )
      : inspectAntigravity(options?.profileId),
  readOfficialSkills: () => readAntigravityOfficialSkills(),
  listNativeModels: (profile) => readAntigravityCatalog(profileID(profile)),
};
