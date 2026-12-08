import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ExternalAccount } from "@bd777/foundry-protocol";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ButtonRow } from "../../components/ui/button-row";
import { CheckLabel } from "../../components/ui/check-label";
import { Checkbox } from "../../components/ui/field";
import { Identity } from "../../components/ui/identity";
import { compactCountdown } from "../../lib/time-format";
import { RowMain } from "../../components/ui/row-main";
import { MutedText } from "../../components/ui/text";
import {
  accountUsable,
  customLabel,
  compactWhen,
  personName,
  statusDetailText,
  statusLabel,
  statusTone,
} from "./account-format";
import { RowMenu, type RowMenuItem } from "../../components/ui/row-menu";

export type AccountAction =
  | "refresh"
  | "revoke"
  | "remove"
  | "reconnect"
  | "reauthorize"
  | "keep-alive-on"
  | "keep-alive-off";

/**
 * One connected account: who it is, where (organisation and app, unless the
 * group it sits in already says), its state, the workspaces bound to it and
 * whether Foundry keeps it alive. The frequent action is a button; the rest
 * sit in the row's menu, after app-level items the caller adds.
 */
export function AccountRow({
  account,
  place,
  canReauthorize,
  busy,
  onAction,
  appItems = [],
  children,
}: {
  account: ExternalAccount;
  /** Organisation and app, or "" when the surrounding group names them. */
  place: string;
  /** The account's app is on the page, so it can sign in again through it. */
  canReauthorize: boolean;
  busy: boolean;
  onAction: (action: AccountAction) => void;
  /** Items about the account's app, listed in the row's menu. */
  appItems?: RowMenuItem[];
  /** App-level notes and forms shown under the row. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("externalAccounts");
  const usable = accountUsable(account);
  const name = personName(account);
  const label = customLabel(account);
  const bound = account.workspaceIds?.length ?? 0;
  const lapsesIn = account.refreshExpiresAt
    ? compactCountdown(Date.parse(account.refreshExpiresAt) - Date.now())
    : undefined;
  const lifetime = !usable
    ? account.lastRefreshedAt
      ? t("keepAlive.lastRefreshed", {
          when: compactWhen(account.lastRefreshedAt),
        })
      : ""
    : account.keepAlive
      ? account.lastRefreshedAt
        ? t("keepAlive.on", { when: compactWhen(account.lastRefreshedAt) })
        : t("keepAlive.onNever")
      : account.refreshExpiresAt
        ? lapsesIn
          ? t("keepAlive.off", { when: lapsesIn })
          : t("keepAlive.offLapsed", {
              when: compactWhen(account.refreshExpiresAt),
            })
        : t("keepAlive.offUnknown");
  const detail = statusDetailText(account);
  const items: RowMenuItem[] = [
    ...(usable && canReauthorize
      ? [
          {
            key: "reauthorize",
            label: t("actions.reauthorize"),
            onSelect: () => onAction("reauthorize"),
          },
        ]
      : []),
    ...appItems,
    ...(account.status !== "revoked"
      ? [
          {
            key: "revoke",
            tone: "danger" as const,
            label: t("actions.revoke"),
            onSelect: () => onAction("revoke"),
            confirm: {
              title: t("actions.revokeTitle", { name }),
              body: t("actions.revokeBody"),
              action: t("actions.revoke"),
            },
          },
        ]
      : []),
    {
      key: "remove",
      tone: "danger" as const,
      label: t("actions.remove"),
      onSelect: () => onAction("remove"),
      confirm: {
        title: t("actions.removeTitle", { name }),
        body: t("actions.removeBody"),
        action: t("actions.remove"),
      },
    },
  ];
  return (
    <li className="fdy-xacc-row grid gap-2.5" data-status={account.status}>
      <RowMain>
        <Identity>
          <strong>{name}</strong>
          {label || place ? (
            <span>{[label, place].filter(Boolean).join(" · ")}</span>
          ) : null}
          <small>
            {[
              bound
                ? t("list.workspaces", { count: bound })
                : t("list.notBound"),
              lifetime,
            ]
              .filter(Boolean)
              .join(" · ")}
          </small>
        </Identity>
        <Badge tone={statusTone(account.status)}>
          {statusLabel(account.status)}
        </Badge>
      </RowMain>
      {detail ? (
        <MutedText className="leading-normal" role="status" tone="warning">
          {detail}
        </MutedText>
      ) : null}
      {children}
      <ButtonRow align="between" className="gap-x-3">
        {usable ? (
          <CheckLabel>
            <Checkbox
              checked={account.keepAlive}
              disabled={busy}
              onChange={(event) =>
                onAction(
                  event.currentTarget.checked
                    ? "keep-alive-on"
                    : "keep-alive-off",
                )
              }
            />
            <span>{t("keepAlive.label")}</span>
          </CheckLabel>
        ) : null}
        <ButtonRow as="span" className="ml-auto">
          {usable ? (
            <Button
              disabled={busy}
              onClick={() => onAction("refresh")}
              size="sm"
            >
              {t("actions.refresh")}
            </Button>
          ) : canReauthorize ? (
            <Button
              disabled={busy}
              onClick={() => onAction("reconnect")}
              size="sm"
              variant="primary"
            >
              {t("actions.reconnect")}
            </Button>
          ) : null}
          <RowMenu
            disabled={busy}
            items={items}
            label={t("actions.more", { name })}
          />
        </ButtonRow>
      </ButtonRow>
    </li>
  );
}
