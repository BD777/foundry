import { antigravityBoundProfile } from "../native/antigravity.js";
import {
  antigravityHealth,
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
  readOfficialSkills: () => readAntigravityOfficialSkills(),
  listNativeModels: (profile) => readAntigravityCatalog(profileID(profile)),
};
