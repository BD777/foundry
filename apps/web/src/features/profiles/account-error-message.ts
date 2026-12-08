import { i18n } from "../../i18n";

export function accountErrorMessage(message: string): string {
  switch (message.trim().toLowerCase()) {
    case "device not found":
      return i18n.t("profiles:accounts.deviceMissing");
    case "profile not found":
      return i18n.t("profiles:accounts.profileMissing");
    default:
      return message;
  }
}
