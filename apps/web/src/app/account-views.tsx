import type { ToastTone } from "../components/ui/toast";
import type { ReactNode } from "react";
import {
  AccountFeature,
  MembersFeature,
  type AccountFeatureEvent,
} from "../features/accounts";
import { useAccountSession } from "./accounts-gate";
import { i18n } from "../i18n";

export interface AccountViewProps {
  view: "account" | "members";
  /** Rendered when the route is not available to this session. */
  fallback: ReactNode;
  onNotice: (message: string, tone?: ToastTone) => void;
}

export function AccountView({ view, fallback, onNotice }: AccountViewProps) {
  const session = useAccountSession();
  const user = session.user;
  if (!user || (view === "members" && user.role !== "admin")) {
    return <>{fallback}</>;
  }
  if (view === "members") {
    return <MembersFeature currentUserId={user.id} />;
  }

  async function handleEvent(event: AccountFeatureEvent): Promise<void> {
    if (event.type === "account.updated") {
      session.replaceUser(event.user);
      return;
    }
    try {
      await session.signOut();
    } catch (error) {
      onNotice(
        error instanceof Error
          ? error.message
          : i18n.t("account:page.signOutFailed"),
        "error",
      );
    }
  }

  return (
    <AccountFeature onEvent={(event) => void handleEvent(event)} user={user} />
  );
}
