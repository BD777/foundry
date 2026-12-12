import type { ToastTone } from "../../components/ui/toast";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ExternalAccessLevel,
  ExternalAccount,
  ExternalAccountLogin,
  ExternalAccountsView,
  ExternalScopeCatalog,
  WorkspaceExternalAccounts,
} from "@bd777/foundry-protocol";
import {
  isNotFoundForCaller,
  beginCloudflareSignIn,
  getCloudflareScopes,
  cancelCloudflareSignIn,
  getExternalAccounts,
  getCloudflareZones,
  getCloudflareBindingWorkspaces,
  getWorkspaceExternalAccounts,
  setWorkspaceExternalAccounts,
  revokeExternalAccount,
  type CloudflareZone,
} from "../../api";
import {
  cloudflareSignInLogin,
  useLive,
  useLiveMutation,
  useLiveRefresh,
} from "../../live";
import { Alert } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/field";
import { Dialog } from "../../components/ui/dialog";
import { SelectMenu } from "../../components/ui/select-menu";
import { ChevronRight } from "lucide-react";
import { navigateToConnectors } from "../../lib/in-app-navigation";
import { errorText } from "./account-format";
import { ConnectorSection } from "./connector-section";
import { CredentialHolding } from "./credential-holding";
import { CloudflareAccountCard } from "./cloudflare-account-card";
import { PermissionPicker } from "./authorization-scope-picker";
import { catalogScopes } from "./permission-selection";
import { cloudflareScopeArea } from "./cloudflare-scopes";
import { CloudflareAccessLevels } from "./cloudflare-access";
import { Skeleton } from "../../components/ui/loading";
import { ButtonRow } from "../../components/ui/button-row";
import { CheckLabel } from "../../components/ui/check-label";
import { DividedList } from "../../components/ui/divided-list";
import { FormLayout } from "../../components/ui/form-field";
import { MutedText } from "../../components/ui/text";

interface Props {
  currentUserId: string;
  onNotice: (message: string, tone?: ToastTone) => void;
  workspaceId?: string;
  workspaceView?: WorkspaceExternalAccounts;
  onWorkspaceChanged?: (view: WorkspaceExternalAccounts) => void;
  readOnlyReason?: string;
}
function cloudflareAccessLevels(
  providers: ExternalAccountsView["providers"] | undefined,
): ExternalAccessLevel[] | undefined {
  return providers?.find((p) => p.kind === "cloudflare")?.accessLevels;
}

export function CloudflareConnector(props: Props) {
  const { t } = useTranslation("externalAccounts");
  const [accounts, setAccounts] = useState<ExternalAccount[]>([]);
  const [configured, setConfigured] = useState(true);
  const [accessLevels, setAccessLevels] = useState<ExternalAccessLevel[]>();
  const [error, setError] = useState("");
  const [auth, setAuth] = useState<{ accountId?: string }>();
  const [revoking, setRevoking] = useState<ExternalAccount>();
  const [busy, setBusy] = useState(false);
  const [workspaces, setWorkspaces] = useState<
    Array<{ id: string; name: string; detail?: string }>
  >([]);
  const [selectedWorkspace, setSelectedWorkspace] = useState("");
  const [selectedView, setSelectedView] = useState<WorkspaceExternalAccounts>();
  const ws = props.workspaceId ?? selectedWorkspace;
  const view =
    props.workspaceView ??
    (selectedView?.workspaceId === ws ? selectedView : undefined);
  const currentWorkspace = useRef(ws);
  currentWorkspace.current = ws;
  const apply = (v: WorkspaceExternalAccounts) => {
    if (v.workspaceId !== currentWorkspace.current) return;
    if (props.onWorkspaceChanged) props.onWorkspaceChanged(v);
    else setSelectedView(v);
  };
  async function load() {
    try {
      if (props.workspaceId) {
        apply(await getWorkspaceExternalAccounts(props.workspaceId));
        setError("");
        return;
      }
      const next = await getExternalAccounts();
      setAccessLevels(cloudflareAccessLevels(next.providers));
      setAccounts(
        next.accounts.filter(
          (a) =>
            a.provider === "cloudflare" &&
            a.ownerUserId === props.currentUserId,
        ),
      );
      setConfigured(next.secretsConfigured);
      setError("");
      if (ws) apply(await getWorkspaceExternalAccounts(ws));
    } catch (e) {
      setError(errorText(e));
    }
  }
  useEffect(() => {
    // A workspace's view carries no provider list; read what Foundry asks for.
    if (props.workspaceId)
      void getExternalAccounts()
        .then((next) => {
          setAccessLevels(cloudflareAccessLevels(next.providers));
        })
        .catch(() => {});
  }, [props.workspaceId]);
  useEffect(() => {
    if (!props.workspaceId) void load();
    if (!props.workspaceId)
      void getCloudflareBindingWorkspaces()
        .then(setWorkspaces)
        .catch((e) => setError(errorText(e)));
  }, [props.currentUserId]);
  useEffect(() => {
    if (!selectedWorkspace) return;
    setSelectedView(undefined);
    void getWorkspaceExternalAccounts(selectedWorkspace)
      .then(setSelectedView)
      .catch((e) => setError(errorText(e)));
  }, [selectedWorkspace]);
  const mine = props.workspaceView
    ? props.workspaceView.accounts.filter(
        (a) =>
          a.provider === "cloudflare" && a.ownerUserId === props.currentUserId,
      )
    : accounts;
  return (
    <ConnectorSection
      actions={
        <>
          <Button
            variant={mine.length ? "secondary" : "primary"}
            size="sm"
            disabled={!configured || Boolean(props.readOnlyReason)}
            onClick={() => setAuth({})}
          >
            {t("cloudflare.connect")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            {t("cloudflare.refresh")}
          </Button>
          {props.workspaceId ? (
            <Button
              onClick={() => navigateToConnectors("cloudflare")}
              size="sm"
              variant="ghost"
            >
              {t("workspace.manage")}
              <ChevronRight size={14} />
            </Button>
          ) : null}
        </>
      }
      description={t("cloudflare.intro")}
      holding={
        props.workspaceId ? (
          <CredentialHolding
            holding="server_held"
            name={t("providers.cloudflare")}
          />
        ) : undefined
      }
      name={t("providers.cloudflare")}
    >
      {error ? (
        <Alert tone="error" title={error}>
          <Button size="sm" onClick={() => void load()}>
            {t("connect.tryAgain")}
          </Button>
        </Alert>
      ) : null}
      {!configured ? (
        <Alert tone="info" title={t("cloudflare.noSecretStore")} />
      ) : null}
      {!mine.length ? (
        <MutedText>{t("cloudflare.empty")}</MutedText>
      ) : (
        <DividedList>
          {mine.map((a) => (
            <CloudflareAccountCard
              key={a.id}
              account={a}
              accessLevels={accessLevels}
              onReauthorize={() => setAuth({ accountId: a.id })}
              onRevoke={() => setRevoking(a)}
            />
          ))}
        </DividedList>
      )}
      {mine.length ? (
        <section
          aria-labelledby="fdy-cf-workspace-access"
          className="grid min-w-0 gap-2 border-t border-line pt-3.5"
        >
          <h3
            className="text-md font-semibold text-ink"
            id="fdy-cf-workspace-access"
          >
            {t("cloudflare.workspaceAccess")}
          </h3>
          <MutedText>{t("cloudflare.bindingDetail")}</MutedText>
          {!props.workspaceId ? (
            <SelectMenu
              ariaLabel={t("cloudflare.workspace")}
              value={selectedWorkspace}
              placeholder={t("cloudflare.chooseWorkspace")}
              options={workspaces.map((w) => ({
                value: w.id,
                label: w.name,
                detail: w.detail ?? w.id,
              }))}
              onChange={setSelectedWorkspace}
            />
          ) : null}
          {ws && view ? (
            <CloudflareBinding
              key={`${ws}:${props.currentUserId}`}
              workspaceId={ws}
              view={view}
              accounts={mine}
              accessLevels={accessLevels}
              onChanged={apply}
              disabled={Boolean(props.readOnlyReason)}
              onNotice={props.onNotice}
            />
          ) : null}
        </section>
      ) : null}
      {auth ? (
        <CloudflareAuthorization
          key={auth.accountId ?? "new"}
          accountId={auth.accountId}
          granted={
            accounts.find((account) => account.id === auth.accountId)
              ?.grantedScopes
          }
          onClose={() => {
            setAuth(undefined);
            void load();
          }}
          onConnected={() => {
            setAuth(undefined);
            void load();
            props.onNotice(t("cloudflare.connected"));
          }}
        />
      ) : null}
      {revoking ? (
        <Dialog
          title={t("cloudflare.revoke")}
          description={t("cloudflare.revokeDetail")}
          onClose={() => setRevoking(undefined)}
          busy={busy}
          footer={
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void revokeExternalAccount(revoking.id)
                  .then(() => {
                    setRevoking(undefined);
                    void load();
                  })
                  .catch(async (e) => {
                    await load();
                    setError(errorText(e));
                  })
                  .finally(() => setBusy(false));
              }}
            >
              {t("cloudflare.revoke")}
            </Button>
          }
        >
          <p>{revoking.displayName || revoking.label}</p>
        </Dialog>
      ) : null}
    </ConnectorSection>
  );
}

function CloudflareAuthorization({
  accountId,
  granted,
  onClose,
  onConnected,
}: {
  accountId?: string;
  /** The account's grant when re-authorizing: the picker starts from it. */
  granted?: string[];
  onClose: () => void;
  onConnected: () => void;
}) {
  const { t } = useTranslation("externalAccounts");
  // The person chooses first (DEV-136); the authorization starts after.
  const [scopes, setScopes] = useState<string[]>();
  const [catalog, setCatalog] = useState<ExternalScopeCatalog>();
  const [catalogError, setCatalogError] = useState("");
  useEffect(() => {
    let cancelled = false;
    getCloudflareScopes().then(
      (next) => {
        if (!cancelled) setCatalog(next);
      },
      (cause) => {
        if (!cancelled) setCatalogError(errorText(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);
  const request = useRef(crypto.randomUUID());
  const operation = useRef("");
  const mounted = useRef(false);
  const finished = useRef(false);
  const [attempt, setAttempt] = useState(0);
  // What the sign-in's start answered; the poll that follows is live.
  const [started, setStarted] = useState<ExternalAccountLogin>();
  // Why the sign-in could not start.
  const [startError, setStartError] = useState<unknown>();
  const completed = useRef(onConnected);
  completed.current = onConnected;
  const poll = useLive(
    cloudflareSignInLogin,
    { id: started?.id ?? "", seed: started! },
    { enabled: Boolean(started) },
  );
  const setPolled = useLiveMutation(cloudflareSignInLogin, {
    id: started?.id ?? "",
    seed: started!,
  });
  const refreshPoll = useLiveRefresh(cloudflareSignInLogin, {
    id: started?.id ?? "",
    seed: started!,
  });
  const login = poll.data?.login ?? started;
  const failure = startError ?? poll.data?.error;
  const unknown = failure !== undefined && isNotFoundForCaller(failure);
  const error =
    failure === undefined
      ? ""
      : unknown
        ? t("cloudflare.unknownOperation")
        : errorText(failure);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current && !finished.current && operation.current)
          void cancelCloudflareSignIn(operation.current, request.current).catch(
            () => {},
          );
      });
    };
  }, []);
  useEffect(() => {
    if (login?.status === "complete" && login.account && !finished.current) {
      finished.current = true;
      completed.current();
    }
  }, [login]);
  useEffect(() => {
    if (!scopes) return;
    let cancelled = false;
    const startedRequestId = request.current;
    setStartError(undefined);
    if (operation.current) {
      // A failed read of the poll: read again now.
      if (poll.data) setPolled(() => ({ login: poll.data!.login }));
      void refreshPoll().catch(() => undefined);
      return;
    }
    beginCloudflareSignIn(request.current, accountId, scopes).then(
      (next) => {
        if (cancelled) {
          if (!mounted.current)
            void cancelCloudflareSignIn(next.id, startedRequestId).catch(
              () => {},
            );
          return;
        }
        operation.current = next.id;
        setStarted(next);
      },
      (cause: unknown) => {
        if (!cancelled) setStartError(cause);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt, scopes]);
  const failed = login?.status === "failed";
  let link = login?.verificationUriComplete ?? login?.verificationUri ?? "";
  try {
    const u = new URL(link);
    if (u.protocol !== "https:" || u.username || u.password) link = "";
  } catch {
    link = "";
  }
  return (
    <Dialog
      title={t("cloudflare.connect")}
      description={t("cloudflare.authorizeDetail")}
      onClose={onClose}
      layout="compact"
    >
      {!scopes ? (
        catalog ? (
          <PermissionPicker
            always={catalog.always}
            granted={granted}
            onSubmit={(_request, selected) => setScopes(selected)}
            removal="replaces"
            removes={catalog.replaces}
            scopes={catalogScopes(catalog, cloudflareScopeArea)}
            source={catalog.source}
            submitLabel={t("cloudflare.authorizeSelected")}
          />
        ) : catalogError ? (
          <Alert tone="error" title={catalogError}>
            <Button size="sm" onClick={() => setScopes([])}>
              {t("cloudflare.usePreset")}
            </Button>
          </Alert>
        ) : (
          <Skeleton
            label={t("cloudflare.loadingScopes")}
            rows={4}
            variant="rows"
          />
        )
      ) : (
        <FormLayout>
          {error || failed ? (
            <Alert
              tone={error ? "info" : "error"}
              title={error || login?.error || t("cloudflare.needsAuth")}
            >
              <Button
                size="sm"
                onClick={() => {
                  if (unknown) {
                    onClose();
                    return;
                  }
                  if (failed) {
                    operation.current = "";
                    request.current = crypto.randomUUID();
                    setStarted(undefined);
                  }
                  setAttempt((v) => v + 1);
                }}
              >
                {t(unknown ? "cloudflare.refresh" : "connect.tryAgain")}
              </Button>
            </Alert>
          ) : (
            <>
              <p role="status">
                {t(
                  login?.phase === "verifying"
                    ? "cloudflare.verifying"
                    : link
                      ? "cloudflare.waiting"
                      : "cloudflare.preparing",
                )}
              </p>
              {link ? (
                <Button asChild variant="primary">
                  <a href={link} target="_blank" rel="noopener noreferrer">
                    {t("cloudflare.openAuthorization")}
                  </a>
                </Button>
              ) : null}
              {login?.error ? (
                <Alert
                  tone="info"
                  title={t("cloudflare.verificationPending")}
                />
              ) : null}
              {login?.requestedScopes?.length ? (
                <small>
                  {t("cloudflare.requestedPermissions")}:{" "}
                  {login.requestedScopes.join(", ")}
                </small>
              ) : null}
            </>
          )}
        </FormLayout>
      )}
    </Dialog>
  );
}

function CloudflareBinding({
  workspaceId,
  view,
  accounts,
  accessLevels,
  onChanged,
  disabled,
  onNotice,
}: {
  workspaceId: string;
  view: WorkspaceExternalAccounts;
  accounts: ExternalAccount[];
  accessLevels?: ExternalAccessLevel[];
  onChanged: (v: WorkspaceExternalAccounts) => void;
  disabled: boolean;
  onNotice: (s: string, tone?: ToastTone) => void;
}) {
  const { t } = useTranslation("externalAccounts");
  const current = view.bindings.find((b) =>
    accounts.some((a) => a.id === b.accountId),
  );
  const [accountId, setAccountId] = useState(
    current?.accountId ?? accounts[0]?.id ?? "",
  );
  const [selected, setSelected] = useState<string[]>(
    current?.resourceIds ?? [],
  );
  const [zones, setZones] = useState<CloudflareZone[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // The page being read: 1 refreshes the list, a later one adds to it.
  const [loadingPage, setLoadingPage] = useState(0);
  const [saving, setSaving] = useState(false);
  const account = accounts.find((a) => a.id === accountId);
  const unverified = selected.filter((id) => !zones.some((z) => z.id === id));
  const discovery = useRef(0);
  const activeAccount = useRef(accountId);
  activeAccount.current = accountId;
  async function discover(pageNumber = 1) {
    if (!accountId) return;
    const requestVersion = ++discovery.current;
    const requestedAccount = accountId;
    setLoading(true);
    setLoadingPage(pageNumber);
    setError("");
    try {
      const result = await getCloudflareZones(accountId, pageNumber);
      if (
        requestVersion !== discovery.current ||
        requestedAccount !== activeAccount.current
      )
        return;
      if (!result.success) throw new Error(t("cloudflare.discoveryFailed"));
      setZones((old) =>
        pageNumber === 1
          ? result.result
          : [
              ...old,
              ...result.result.filter((z) => !old.some((x) => x.id === z.id)),
            ],
      );
      setPage(pageNumber);
      setMore(pageNumber < (result.result_info?.total_pages ?? 1));
    } catch (e) {
      if (
        requestVersion === discovery.current &&
        requestedAccount === activeAccount.current
      )
        setError(errorText(e));
    } finally {
      if (
        requestVersion === discovery.current &&
        requestedAccount === activeAccount.current
      )
        setLoading(false);
    }
  }
  useEffect(() => {
    const binding = view.bindings.find((b) => b.accountId === accountId);
    setSelected(binding?.resourceIds ?? []);
    setZones([]);
    setMore(false);
    void discover();
  }, [accountId]);
  useEffect(() => {
    if (!accountId && accounts[0]) setAccountId(accounts[0].id);
  }, [accounts, accountId]);
  async function save(remove = false) {
    if (!accountId) return;
    setSaving(true);
    setError("");
    try {
      const cfIDs = new Set(accounts.map((a) => a.id));
      const ids = view.bindings
        .filter(
          (b) =>
            !cfIDs.has(b.accountId) &&
            view.accounts.some(
              (a) =>
                a.id === b.accountId && a.ownerUserId === account?.ownerUserId,
            ),
        )
        .map((b) => b.accountId);
      if (!remove) ids.push(accountId);
      const next = await setWorkspaceExternalAccounts(
        workspaceId,
        ids,
        remove ? {} : { [accountId]: selected },
      );
      onChanged(next);
      onNotice(t(remove ? "cloudflare.unbound" : "cloudflare.bound"));
      if (remove) setSelected([]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <FormLayout>
      <SelectMenu
        ariaLabel={t("cloudflare.identity")}
        value={accountId}
        disabled={disabled || saving}
        options={accounts.map((a) => ({
          value: a.id,
          label: a.displayName || a.label,
          detail: a.subject,
          disabled: a.status !== "ready" && a.status !== "expiring",
        }))}
        onChange={setAccountId}
        placeholder={t("cloudflare.chooseIdentity")}
      />
      {error ? <Alert tone="error" title={error} /> : null}
      {loading && !zones.length ? (
        <Skeleton label={t("cloudflare.discovering")} rows={3} variant="rows" />
      ) : null}
      <ul aria-busy={loading || undefined} className="grid min-w-0">
        {zones.map((z) => (
          <li key={z.id}>
            <CheckLabel>
              <Checkbox
                checked={selected.includes(z.id)}
                disabled={disabled || saving}
                onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  setSelected((old) =>
                    checked
                      ? Array.from(new Set([...old, z.id]))
                      : old.filter((id) => id !== z.id),
                  );
                }}
              />
              <span className="wrap-anywhere">
                <strong>{z.name}</strong>
                <small>
                  {z.account?.name} · {z.account?.id} · {z.type} · {z.status}
                </small>
              </span>
            </CheckLabel>
          </li>
        ))}
      </ul>
      {!loading && unverified.length ? (
        <ul className="grid min-w-0">
          {unverified.map((id) => (
            <li key={id}>
              <CheckLabel>
                <Checkbox
                  checked
                  disabled={disabled || saving}
                  onChange={() =>
                    setSelected((old) => old.filter((x) => x !== id))
                  }
                />
                <span className="wrap-anywhere">
                  <strong>{id}</strong>
                  <small>{t("cloudflare.unverifiedZone")}</small>
                </span>
              </CheckLabel>
            </li>
          ))}
        </ul>
      ) : null}
      {more ? (
        <Button
          size="sm"
          busy={loading && loadingPage > 1}
          disabled={loading}
          onClick={() => void discover(page + 1)}
        >
          {t("cloudflare.more")}
        </Button>
      ) : null}
      <ButtonRow align="end">
        <Button
          size="sm"
          variant="primary"
          disabled={
            disabled ||
            saving ||
            loading ||
            !accountId ||
            !selected.length ||
            unverified.length > 0 ||
            (account?.status !== "ready" && account?.status !== "expiring")
          }
          onClick={() => void save()}
        >
          {t("cloudflare.save")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          busy={loading && loadingPage === 1 && zones.length > 0}
          disabled={loading || !accountId}
          onClick={() => void discover()}
        >
          {t("cloudflare.refreshZones")}
        </Button>
        {current ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || saving}
            onClick={() => void save(true)}
          >
            {t("cloudflare.removeBinding")}
          </Button>
        ) : null}
      </ButtonRow>
      {current && account && current.accountId === accountId ? (
        <CloudflareAccessLevels
          workspaceId={workspaceId}
          binding={current}
          account={account}
          levels={accessLevels}
          disabled={disabled || saving}
          onChanged={onChanged}
          onNotice={onNotice}
        />
      ) : (
        <MutedText>{t("cloudflare.accessAfterSave")}</MutedText>
      )}
      <MutedText>{t("cloudflare.consumption")}</MutedText>
    </FormLayout>
  );
}
