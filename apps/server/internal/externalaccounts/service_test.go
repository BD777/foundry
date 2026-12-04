package externalaccounts_test

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts/externalaccountstest"
	"github.com/foundry-dev/foundry/apps/server/internal/integrations"
	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type harness struct {
	t       *testing.T
	ctx     context.Context
	store   *sqlitestore.Store
	fake    *externalaccountstest.FakeFeishu
	service *externalaccounts.Service
	app     store.ExternalProviderApp
	clock   time.Time
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	dir := t.TempDir()
	st, err := sqlitestore.OpenTestTemplate(filepath.Join(dir, "foundry.db"), sqlitestore.Options{SecretKeyPath: filepath.Join(dir, "secret.key")})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	fake := externalaccountstest.NewFakeFeishu("cli_fake", "secret_fake")
	t.Cleanup(fake.Close)
	h := &harness{t: t, ctx: context.Background(), store: st, fake: fake, clock: time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)}
	adapter := fake.Adapter()
	adapter.Now = func() time.Time { return h.clock }
	h.service = externalaccounts.NewService(st, st, externalaccounts.NewRegistry(adapter))
	h.service.MinPollInterval = 5 * time.Millisecond
	h.service.Now = func() time.Time { return h.clock }
	h.service.Logf = t.Logf
	h.app, err = h.service.CreateApp(h.ctx, "user_owner", store.SaveExternalProviderAppInput{
		Provider: "feishu", Label: "Org app", ClientID: "cli_fake", ClientSecret: "secret_fake", BaseURL: fake.BaseURL(),
	})
	if err != nil {
		t.Fatalf("create app: %v", err)
	}
	return h
}

func (h *harness) assistant(userID, workspaceID, deviceID string) store.PersonalAgent {
	h.t.Helper()
	if err := h.store.RegisterDaemon(h.ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: deviceID, Label: deviceID, Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: workspaceID, Name: workspaceID, LocalPath: "/tmp/" + workspaceID},
		Agents: []store.AgentProjection{{
			ID: "agent_" + workspaceID, WorkspaceID: workspaceID, DeviceID: deviceID, Provider: "claude", Status: "healthy",
			AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
		}},
	}); err != nil {
		h.t.Fatal(err)
	}
	if err := h.store.SetWorkspaceKind(h.ctx, workspaceID, store.WorkspaceKindPersonalAgent); err != nil {
		h.t.Fatal(err)
	}
	agent, err := h.store.CreatePersonalAgent(h.ctx, store.PersonalAgent{UserID: userID, WorkspaceID: workspaceID, HomeDeviceID: deviceID})
	if err != nil {
		h.t.Fatal(err)
	}
	return agent
}

func (h *harness) assistantSession(agent store.PersonalAgent, id string) store.AgentSession {
	h.t.Helper()
	session, err := h.store.CreateAgentSession(h.ctx, store.CreateAgentSessionInput{
		CreatedByUserID: agent.UserID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_" + agent.WorkspaceID, Provider: "claude",
		Prompt: "assistant conversation", Source: store.SessionSourceChat,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	return session
}

// connect runs a device login to completion for user_owner.
func (h *harness) connect(scopes ...string) store.ExternalAccount {
	h.t.Helper()
	login, err := h.service.BeginLogin(h.ctx, "user_owner", h.app, store.ConnectExternalAccountInput{AppID: h.app.ID, Scopes: scopes})
	if err != nil {
		h.t.Fatalf("begin login: %v", err)
	}
	if login.Status != "pending" || login.UserCode == "" || login.VerificationURIComplete == "" {
		h.t.Fatalf("login not pending with a code: %+v", login)
	}
	h.fake.Approve()
	return h.awaitLogin(login.ID).Account.deref(h.t)
}

type accountPtr struct{ *store.ExternalAccount }

func (p accountPtr) deref(t *testing.T) store.ExternalAccount {
	if p.ExternalAccount == nil {
		t.Fatal("login completed without an account")
	}
	return *p.ExternalAccount
}

type loginResult struct {
	store.ExternalAccountLogin
	Account accountPtr
}

func (h *harness) awaitLogin(id string) loginResult {
	h.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		view, ok := h.service.Login(id, "user_owner")
		if !ok {
			h.t.Fatal("login vanished")
		}
		if view.Status != "pending" {
			return loginResult{view, accountPtr{view.Account}}
		}
		time.Sleep(5 * time.Millisecond)
	}
	h.t.Fatal("login did not finish")
	return loginResult{}
}

func TestLoginConnectsAccountAndSealsGrantOnly(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect("docx:document:readonly", "search:docs:read")

	if account.Status != store.ExternalAccountReady || account.OwnerUserID != "user_owner" || account.AppID != h.app.ID {
		t.Fatalf("account not ready for its owner: %+v", account)
	}
	if account.Subject != "ou_fake" || account.DisplayName != "Fake Person" || account.Tenant != "tenant_fake" || account.Label != "Fake Person" {
		t.Fatalf("identity not read: %+v", account)
	}
	if !account.KeepAlive || account.LastRefreshBy != "login" || account.AccessExpiresAt == "" || account.RefreshExpiresAt == "" || account.AuthExpiresAt == "" {
		t.Fatalf("lifecycle fields missing: %+v", account)
	}
	scope := h.fake.RequestedScope()
	for _, want := range []string{"offline_access", "auth:user.id:read", "docx:document:readonly", "search:docs:read"} {
		if !strings.Contains(" "+scope+" ", " "+want+" ") {
			t.Fatalf("requested scope %q lacks %s", scope, want)
		}
	}
	if strings.Join(account.GrantedScopes, " ") != scope {
		t.Fatalf("granted scopes %v differ from requested %q", account.GrantedScopes, scope)
	}
	// The record holds no token; the sealed grant holds both tokens.
	record, _ := json.Marshal(account)
	if strings.Contains(string(record), h.fake.CurrentRefreshToken()) || strings.Contains(string(record), "fake-signature") {
		t.Fatal("account record carries a token")
	}
	grant, err := h.service.LoadGrant(h.ctx, account.ID)
	if err != nil {
		t.Fatalf("load grant: %v", err)
	}
	if grant.RefreshToken != h.fake.CurrentRefreshToken() || grant.AccessToken == "" || grant.Generation != 1 {
		t.Fatalf("grant not sealed as issued: %+v", grant)
	}
	events, err := h.store.ListExternalAccountEvents(h.ctx, account.ID, 10)
	if err != nil || len(events) != 1 || events[0].Kind != "connected" {
		t.Fatalf("connected event missing: %v %v", events, err)
	}
}

func TestLoginWithoutRefreshTokenIsRefused(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.fake.NoRefreshToken = true
	login, err := h.service.BeginLogin(h.ctx, "user_owner", h.app, store.ConnectExternalAccountInput{AppID: h.app.ID})
	if err != nil {
		t.Fatal(err)
	}
	h.fake.Approve()
	result := h.awaitLogin(login.ID)
	if result.Status != "failed" || !strings.Contains(result.Error, "offline_access") {
		t.Fatalf("login without refresh token not refused: %+v", result.ExternalAccountLogin)
	}
	accounts, _ := h.store.ListExternalAccounts(h.ctx, "")
	if len(accounts) != 0 {
		t.Fatalf("a 2-hour account was stored: %+v", accounts)
	}
}

func TestLoginDeniedAndUnknownOwner(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.fake.Denied = true
	login, err := h.service.BeginLogin(h.ctx, "user_owner", h.app, store.ConnectExternalAccountInput{AppID: h.app.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := h.service.Login(login.ID, "someone_else"); ok {
		t.Fatal("another person could read the login")
	}
	if result := h.awaitLogin(login.ID); result.Status != "failed" || !errors.Is(externalaccounts.ErrLoginDenied, externalaccounts.ErrLoginDenied) || !strings.Contains(result.Error, "denied") {
		t.Fatalf("denied login not reported: %+v", result.ExternalAccountLogin)
	}
}

func TestMintServesAccessTokenAndRefreshesOnceUnderContention(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect()
	token, err := h.service.Mint(h.ctx, account, externalaccounts.Use{SessionID: "sess_1", DeviceID: "dev_1", By: "session"})
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if token.AccessToken == "" || token.ExpiresAt == "" || !h.fake.AccessTokenValid(token.AccessToken) {
		t.Fatalf("mint did not return the live access token: %+v", token)
	}
	if h.fake.Refreshes() != 0 {
		t.Fatal("a fresh grant was refreshed needlessly")
	}
	if strings.Contains(token.AccessToken, h.fake.CurrentRefreshToken()) {
		t.Fatal("token response carries the refresh token")
	}

	// 1h50 later the access token has under 30 minutes left: one refresh
	// serves every concurrent mint.
	h.clock = h.clock.Add(110 * time.Minute)
	var wg sync.WaitGroup
	tokens := make([]string, 8)
	errs := make([]error, 8)
	for i := range tokens {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			minted, err := h.service.Mint(h.ctx, account, externalaccounts.Use{By: "session"})
			tokens[i], errs[i] = minted.AccessToken, err
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
		if tokens[i] != tokens[0] {
			t.Fatalf("mints disagree: %q vs %q", tokens[i], tokens[0])
		}
	}
	if h.fake.Refreshes() != 1 {
		t.Fatalf("refresh token spent %d times, want once", h.fake.Refreshes())
	}
	refreshed, _ := h.store.GetExternalAccount(h.ctx, account.ID)
	if refreshed.LastRefreshBy != "session" || refreshed.Status != store.ExternalAccountReady {
		t.Fatalf("account not updated by refresh: %+v", refreshed)
	}
	grant, _ := h.service.LoadGrant(h.ctx, account.ID)
	if grant.Generation != 2 || grant.RefreshToken != h.fake.CurrentRefreshToken() {
		t.Fatalf("rotated grant not sealed: %+v", grant)
	}
}

func TestTerminalRefreshFailureMarksNeedsReauth(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect()
	h.clock = h.clock.Add(2 * time.Hour)
	h.fake.RefreshFailCode = 20073
	_, err := h.service.Mint(h.ctx, account, externalaccounts.Use{By: "session"})
	var refreshErr *externalaccounts.RefreshError
	if !errors.As(err, &refreshErr) || !refreshErr.Terminal {
		t.Fatalf("want a terminal refresh error, got %v", err)
	}
	after, _ := h.store.GetExternalAccount(h.ctx, account.ID)
	if after.Status != store.ExternalAccountNeedsReauth || after.StatusDetail != "refresh_token_reused" {
		t.Fatalf("account not marked needs_reauth: %+v", after)
	}
	// Nothing retries a dead grant.
	h.fake.RefreshFailCode = 0
	if _, err := h.service.Mint(h.ctx, after, externalaccounts.Use{By: "session"}); !errors.Is(err, externalaccounts.ErrAccountUnusable) {
		t.Fatalf("mint on a needs_reauth account: %v", err)
	}
	if h.fake.Refreshes() != 0 {
		t.Fatal("the dead grant was refreshed again")
	}
}

func TestTransientRefreshFailureIsRetriedAndNotTerminal(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect()
	h.clock = h.clock.Add(2 * time.Hour)
	h.fake.RefreshFailCode = 20050
	_, err := h.service.Mint(h.ctx, account, externalaccounts.Use{By: "session"})
	var refreshErr *externalaccounts.RefreshError
	if !errors.As(err, &refreshErr) || refreshErr.Terminal || !refreshErr.Retryable {
		t.Fatalf("want a retryable error, got %v", err)
	}
	after, _ := h.store.GetExternalAccount(h.ctx, account.ID)
	if after.Status != store.ExternalAccountReady {
		t.Fatalf("transient failure changed status: %+v", after)
	}
}

func TestRevokeStopsUseAndDisconnectRemoves(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect()
	refreshToken := h.fake.CurrentRefreshToken()
	revoked, err := h.service.Revoke(h.ctx, account, "user_owner")
	if err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if revoked.Status != store.ExternalAccountRevoked {
		t.Fatalf("not marked revoked: %+v", revoked)
	}
	if list := h.fake.Revoked(); len(list) != 1 || list[0] != refreshToken {
		t.Fatalf("refresh token not revoked at the provider: %v", list)
	}
	if stored, _ := h.store.HasSecret(h.ctx, externalaccounts.GrantSecretID(account.ID)); stored {
		t.Fatal("grant still sealed after revoke")
	}
	if _, err := h.service.Mint(h.ctx, revoked, externalaccounts.Use{}); !errors.Is(err, externalaccounts.ErrAccountUnusable) {
		t.Fatalf("mint after revoke: %v", err)
	}
	if err := h.service.Disconnect(h.ctx, revoked, "user_owner"); err != nil {
		t.Fatalf("disconnect: %v", err)
	}
	if _, err := h.store.GetExternalAccount(h.ctx, account.ID); !errors.Is(err, store.ErrExternalAccountNotFound) {
		t.Fatalf("account still stored: %v", err)
	}
	if err := h.service.DeleteApp(h.ctx, h.app); err != nil {
		t.Fatalf("delete app once unused: %v", err)
	}
}

func TestDisconnectOfLiveAccountRevokesFirst(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect()
	if err := h.service.DeleteApp(h.ctx, h.app); !errors.Is(err, externalaccounts.ErrAppInUse) {
		t.Fatalf("app deleted while in use: %v", err)
	}
	if err := h.service.Disconnect(h.ctx, account, "user_owner"); err != nil {
		t.Fatal(err)
	}
	if len(h.fake.Revoked()) != 1 {
		t.Fatalf("disconnect did not revoke: %v", h.fake.Revoked())
	}
}

func TestKeepAliveRefreshesOnlyOptedInAccountsNearExpiry(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	kept := h.connect()
	h.fake.Approved = false
	loose := h.connect()
	loose, err := h.service.Update(h.ctx, loose, store.ExternalAccountUpdate{KeepAlive: boolPtr(false)}, "user_owner")
	if err != nil {
		t.Fatal(err)
	}
	if h.service.KeepAliveSweep(h.ctx) != 0 {
		t.Fatal("fresh grants were refreshed")
	}
	// Six and a half days on: both refresh tokens are within a day of dying.
	h.clock = h.clock.Add(6*24*time.Hour + 12*time.Hour)
	if refreshed := h.service.KeepAliveSweep(h.ctx); refreshed != 1 {
		t.Fatalf("keep-alive refreshed %d accounts, want 1", refreshed)
	}
	keptAfter, _ := h.store.GetExternalAccount(h.ctx, kept.ID)
	if keptAfter.LastRefreshBy != "keep_alive" || parseOrZero(keptAfter.RefreshExpiresAt).Sub(h.clock) < 6*24*time.Hour {
		t.Fatalf("kept account not refreshed: %+v", keptAfter)
	}
	looseAfter := h.service.WithComputedStatus(mustGet(t, h, loose.ID))
	if looseAfter.LastRefreshBy != "login" || looseAfter.Status != store.ExternalAccountExpiring {
		t.Fatalf("account without keep-alive should be left expiring: %+v", looseAfter)
	}
	// Once its refresh token is gone it needs re-authorization.
	h.clock = h.clock.Add(24 * time.Hour)
	if gone := h.service.WithComputedStatus(mustGet(t, h, loose.ID)); gone.Status != store.ExternalAccountNeedsReauth || gone.StatusDetail != "refresh_token_expired" {
		t.Fatalf("expired account not reported: %+v", gone)
	}
}

func TestRefreshExpiryFallsBackToTokenClaimNotAnOptimisticDefault(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.fake.RefreshTokenExpiresIn = 0
	account := h.connect()
	expiry := parseOrZero(account.RefreshExpiresAt)
	if expiry.IsZero() {
		t.Fatal("no refresh expiry recorded")
	}
	// The fake's refresh JWT says 7 days from issue (real clock); the
	// account must not say 30.
	if until := time.Until(expiry); until > 7*24*time.Hour+time.Minute || until < 6*24*time.Hour {
		t.Fatalf("refresh expiry %s is not the token's 7 days", expiry)
	}
	plain := externalaccounts.RefreshTokenExpiry(h.clock, 0, "not-a-jwt", externalaccounts.FeishuRefreshFallback)
	if plain.Sub(h.clock) != externalaccounts.FeishuRefreshFallback {
		t.Fatalf("opaque token fallback %s, want 7 days", plain.Sub(h.clock))
	}
}

func TestSessionMaterialsFollowOwnerOnlyRule(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	issuer := &recordingIssuer{}
	h.service.Handles = issuer
	account := h.connect()
	if err := h.store.SetWorkspaceExternalAccounts(h.ctx, "ws_1", "user_owner", []string{account.ID}); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name                       string
		workspace, session, device string
		want                       int
	}{
		{"owner on own device in bound workspace", "ws_1", "user_owner", "user_owner", 1},
		{"other person's session", "ws_1", "user_other", "user_owner", 0},
		{"owner's session on someone else's device", "ws_1", "user_owner", "user_other", 0},
		{"unbound workspace", "ws_2", "user_owner", "user_owner", 0},
	}
	for _, tc := range cases {
		materials, err := h.service.SessionMaterials(h.ctx, tc.workspace, "sess_1", "dev_1", tc.session, tc.device)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if len(materials) != tc.want {
			t.Fatalf("%s: %d materials, want %d", tc.name, len(materials), tc.want)
		}
	}
	materials, _ := h.service.SessionMaterials(h.ctx, "ws_1", "sess_1", "dev_1", "user_owner", "user_owner")
	material := materials[0]
	if material.Tool != "feishu-cli" || material.ProfileName != externalaccounts.ProfileName(account.ID, "sess_1") || !strings.HasPrefix(material.ProfileName, "foundry-") {
		t.Fatalf("material not for feishu-cli: %+v", material)
	}
	if material.ClientID != "cli_fake" || material.Gateway == nil || material.Gateway.AppHandle != "fsg_test" || material.Gateway.UserHandle != "fsu_test" || material.ExpiresAt == "" {
		t.Fatalf("material lacks the app id or the gateway handles: %+v", material)
	}
	if len(issuer.requests) != 2 || issuer.requests[1].SessionID != "sess_1" || issuer.requests[1].DeviceID != "dev_1" || issuer.requests[1].App.ID != h.app.ID {
		t.Fatalf("handles issued for: %+v", issuer.requests)
	}
	// Neither the app secret nor any token of the account reaches a device.
	grant, err := h.service.LoadGrant(h.ctx, account.ID)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(material)
	for _, secret := range []string{"secret_fake", grant.AccessToken, grant.RefreshToken} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("material carries a credential: %s", encoded)
		}
	}
}

func TestPersonalAgentSessionMaterialsUseOwnedAccountsWithoutABinding(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.service.Handles = &recordingIssuer{}
	account := h.connect()
	agent := h.assistant("user_owner", "ws_pa", "dev_1")
	session := h.assistantSession(agent, "sess_pa")

	materials, err := h.service.SessionMaterials(h.ctx, agent.WorkspaceID, session.ID, "dev_1", "user_owner", "user_owner")
	if err != nil || len(materials) != 1 || materials[0].AccountID != account.ID {
		t.Fatalf("assistant without a binding: %+v (%v)", materials, err)
	}
	// Before any session (the Skills page, the composer): the home's next
	// conversation reaches the same accounts; a project only its bindings.
	accounts, err := h.service.SessionAccounts(h.ctx, agent.WorkspaceID, "", "user_owner", "dev_1", "user_owner")
	if err != nil || len(accounts) != 1 || accounts[0].ID != account.ID {
		t.Fatalf("assistant home before a session: %+v (%v)", accounts, err)
	}
	if accounts, err := h.service.SessionAccounts(h.ctx, "ws_project", "", "user_owner", "dev_1", "user_owner"); err != nil || len(accounts) != 0 {
		t.Fatalf("project before a session: %+v (%v)", accounts, err)
	}

	materials, err = h.service.SessionMaterials(h.ctx, "ws_project", "sess_project", "dev_1", "user_owner", "user_owner")
	if err != nil || len(materials) != 0 {
		t.Fatalf("project without a binding: %+v (%v)", materials, err)
	}
	if err := h.store.SetWorkspaceExternalAccounts(h.ctx, "ws_project", "user_owner", []string{account.ID}); err != nil {
		t.Fatal(err)
	}
	materials, err = h.service.SessionMaterials(h.ctx, "ws_project", "sess_project", "dev_1", "user_owner", "user_owner")
	if err != nil || len(materials) != 1 {
		t.Fatalf("bound project: %+v (%v)", materials, err)
	}

	if _, err := h.store.SetPersonalAgentConnectorLevels(h.ctx, agent.ID, []store.ConnectorAccountPermission{{AccountID: account.ID, Level: store.ConnectorAccessLevelOff}}); err != nil {
		t.Fatal(err)
	}
	off := h.assistantSession(agent, "sess_pa_off")
	materials, err = h.service.SessionMaterials(h.ctx, agent.WorkspaceID, off.ID, "dev_1", "user_owner", "user_owner")
	if err != nil || len(materials) != 0 {
		t.Fatalf("disabled assistant account: %+v (%v)", materials, err)
	}

	other := h.assistant("user_other", "ws_other_pa", "dev_other")
	otherSession := h.assistantSession(other, "sess_other_pa")
	materials, err = h.service.SessionMaterials(h.ctx, other.WorkspaceID, otherSession.ID, "dev_other", "user_other", "user_other")
	if err != nil || len(materials) != 0 {
		t.Fatalf("another person's assistant got the account: %+v (%v)", materials, err)
	}
}

func TestSessionAccountsApplyOwnerDeviceAndWorkspaceRulesToExtensionInstances(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	app, err := h.store.CreateExternalProviderApp(h.ctx, store.ExternalProviderApp{
		Provider: "acme-api", OwnerUserID: "user_owner", Visibility: store.ExternalAppPersonal,
		Label: "Acme", CreatedVia: "extension",
	})
	if err != nil {
		t.Fatal(err)
	}
	account, err := h.store.SaveExternalAccount(h.ctx, store.ExternalAccount{
		AppID: app.ID, Provider: "acme-api", OwnerUserID: "user_owner",
		Label: "Acme", Mode: store.ExternalCredentialServerHeld, Status: store.ExternalAccountReady,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.store.SetWorkspaceExternalAccounts(h.ctx, "ws_ext", "user_owner", []string{account.ID}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                       string
		workspace, session, device string
		want                       int
	}{
		{"owner on own device in bound workspace", "ws_ext", "user_owner", "user_owner", 1},
		{"owner's session on someone else's device", "ws_ext", "user_owner", "user_other", 0},
		{"other person's session", "ws_ext", "user_other", "user_owner", 0},
		{"unbound workspace", "ws_other", "user_owner", "user_owner", 0},
	} {
		accounts, err := h.service.SessionAccounts(h.ctx, tc.workspace, "sess_ext", tc.session, "dev_ext", tc.device)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if len(accounts) != tc.want {
			t.Fatalf("%s: %d accounts, want %d", tc.name, len(accounts), tc.want)
		}
	}

	agent := h.assistant("user_owner", "ws_ext_pa", "dev_ext_pa")
	session := h.assistantSession(agent, "sess_ext_pa")
	accounts, err := h.service.SessionAccounts(h.ctx, agent.WorkspaceID, session.ID, "user_owner", "dev_ext_pa", "user_owner")
	if err != nil || len(accounts) != 1 || accounts[0].ID != account.ID {
		t.Fatalf("assistant extension account without a binding: %+v (%v)", accounts, err)
	}
}

func TestSessionAccountsPreferAReachableDeviceNetworkInstance(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	descriptor := store.ConnectorDescriptor{
		Kind: "acme-api", Label: "Acme API", Holding: store.ConnectorServerHeld,
		Adapter: "extension:acme", Tool: store.ConnectorTool{Command: "acme"},
		ServerHeld: &store.ConnectorServerHeldSpec{
			Fields:   []store.ConnectorField{{ID: "baseUrl", Type: "url", Required: true, Label: "URL"}},
			Upstream: store.ConnectorServerHeldUpstream{BaseField: "baseUrl", PathPrefix: "/api"},
			Network:  store.ConnectorServerHeldNetwork{Holdings: []string{"server", "device"}, PublicOnly: true},
		},
	}
	create := func(label, network string, available []store.ConnectorServerHeldDeviceCheck) store.ExternalAccount {
		t.Helper()
		data, err := json.Marshal(store.ExtensionInstanceData{
			Descriptor: descriptor, Values: map[string]string{"baseUrl": "https://acme.example"},
			Routes:  []store.ConnectorServerHeldRoute{{Method: "GET", Path: "/api/read", Access: "read"}},
			Network: network, AvailableDevices: available,
		})
		if err != nil {
			t.Fatal(err)
		}
		app, err := h.store.CreateExternalProviderApp(h.ctx, store.ExternalProviderApp{
			Provider: "acme-api", OwnerUserID: "user_owner", Visibility: store.ExternalAppPersonal,
			Label: label, CreatedVia: "extension", ExtensionData: string(data),
		})
		if err != nil {
			t.Fatal(err)
		}
		account, err := h.store.SaveExternalAccount(h.ctx, store.ExternalAccount{
			AppID: app.ID, Provider: "acme-api", OwnerUserID: "user_owner",
			Label: label, Mode: store.ExternalCredentialServerHeld, Status: store.ExternalAccountReady,
		})
		if err != nil {
			t.Fatal(err)
		}
		return account
	}
	server := create("Public", "server", nil)
	device := create("Intranet", "device", []store.ConnectorServerHeldDeviceCheck{{
		DeviceID: "dev_ext", Name: "byte-dev", Status: "ok", CheckedAt: "2026-11-11T00:00:00Z",
	}})
	if err := h.store.SetWorkspaceExternalAccounts(h.ctx, "ws_ext", "user_owner", []string{server.ID, device.ID}); err != nil {
		t.Fatal(err)
	}
	accounts, err := h.service.SessionAccounts(h.ctx, "ws_ext", "sess_ext", "user_owner", "dev_ext", "user_owner")
	if err != nil {
		t.Fatal(err)
	}
	if len(accounts) != 1 || accounts[0].ID != device.ID {
		t.Fatalf("selected accounts = %+v, want the device-network instance", accounts)
	}
}

func TestPersonalAgentLevelOverridesBindingInAssistantWorkspace(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	agent := h.assistant("user_owner", "ws_pa", "dev_1")
	session := h.assistantSession(agent, "sess_pa_bound")
	account := store.ExternalAccount{
		ID: "acct_pa_bound", OwnerUserID: "user_owner", Mode: store.ExternalCredentialServerHeld,
		Status: store.ExternalAccountReady, WorkspaceIDs: []string{agent.WorkspaceID},
	}
	if _, err := h.store.SetPersonalAgentConnectorLevels(h.ctx, agent.ID, []store.ConnectorAccountPermission{{AccountID: account.ID, Level: store.ConnectorAccessLevelOff}}); err != nil {
		t.Fatal(err)
	}
	policy, err := externalaccounts.ResolvePolicy(h.ctx, h.store, session)
	if err != nil {
		t.Fatal(err)
	}
	if externalaccounts.EligibleFor(account, account.WorkspaceIDs, agent.WorkspaceID, agent.UserID, agent.UserID, policy) {
		t.Fatal("an opted-out account stayed eligible through a Personal Agent workspace binding")
	}
}

type recordingIssuer struct {
	requests []externalaccounts.HandleRequest
}

func (r *recordingIssuer) IssueHandles(_ context.Context, request externalaccounts.HandleRequest) (store.ExternalAccountGateway, error) {
	r.requests = append(r.requests, request)
	return store.ExternalAccountGateway{Path: "/api/feishu-gw", AppHandle: "fsg_test", UserHandle: "fsu_test"}, nil
}

func TestProfileNameFitsFeishuCLI(t *testing.T) {
	t.Parallel()
	name := externalaccounts.ProfileName("xacc_0f3c1a2b-9d8e-4c7b-a6f5-123456789abc", "sess_7")
	if !strings.HasPrefix(name, "foundry-") || len(name) > 64 || strings.ContainsAny(name, ". /") || !regexp.MustCompile(`^foundry-[A-Za-z0-9_-]{1,56}$`).MatchString(name) {
		t.Fatalf("profile name %q", name)
	}
	if name == externalaccounts.ProfileName("xacc_0f3c1a2b-9d8e-4c7b-a6f5-123456789abc", "sess_8") {
		t.Fatal("two sessions share a profile")
	}
}

func TestServiceWithoutSecretStoreRefuses(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := sqlitestore.OpenTestTemplate(filepath.Join(dir, "foundry.db"), sqlitestore.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fake := externalaccountstest.NewFakeFeishu("cli", "sec")
	defer fake.Close()
	service := externalaccounts.NewService(st, st, externalaccounts.NewRegistry(fake.Adapter()))
	if _, err := service.CreateApp(context.Background(), "u", store.SaveExternalProviderAppInput{Provider: "feishu", ClientID: "cli", ClientSecret: "sec"}); !errors.Is(err, externalaccounts.ErrSecretsNotConfigured) {
		t.Fatalf("app created without a secret store: %v", err)
	}
}

func TestFeishuAccountsBaseDerivation(t *testing.T) {
	t.Parallel()
	cases := map[string]string{
		"":                            "https://accounts.feishu.cn",
		"https://open.feishu.cn":      "https://accounts.feishu.cn",
		"https://open.larksuite.com/": "https://accounts.larksuite.com",
		"https://gateway.example.com": "https://gateway.example.com",
	}
	for in, want := range cases {
		if got := externalaccounts.FeishuAccountsBase(in); got != want {
			t.Errorf("FeishuAccountsBase(%q) = %q, want %q", in, got, want)
		}
	}
}

func boolPtr(value bool) *bool { return &value }

func parseOrZero(value string) time.Time {
	parsed, _ := externalaccounts.ParseTime(value)
	return parsed
}

func mustGet(t *testing.T, h *harness, id string) store.ExternalAccount {
	t.Helper()
	account, err := h.store.GetExternalAccount(h.ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return account
}

func TestReauthorizationRenewsTheAccountInPlace(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	first := h.connect()
	if _, err := h.service.Update(h.ctx, first, store.ExternalAccountUpdate{KeepAlive: boolPtr(false)}, "user_owner"); err != nil {
		t.Fatalf("turn keep-alive off: %v", err)
	}
	login, err := h.service.BeginLogin(h.ctx, "user_owner", h.app, store.ConnectExternalAccountInput{AppID: h.app.ID, AccountID: first.ID})
	if err != nil {
		t.Fatalf("begin re-authorization: %v", err)
	}
	h.fake.Approve()
	renewed := h.awaitLogin(login.ID).Account.deref(t)
	if renewed.ID != first.ID || renewed.KeepAlive || renewed.Label != first.Label || renewed.CreatedAt != first.CreatedAt {
		t.Fatalf("re-authorization did not renew the account in place: %+v", renewed)
	}
	accounts, _ := h.store.ListExternalAccounts(h.ctx, "user_owner")
	if len(accounts) != 1 {
		t.Fatalf("re-authorization added an account: %d", len(accounts))
	}

	h.fake.Identity.Subject = "ou_someone_else"
	login, err = h.service.BeginLogin(h.ctx, "user_owner", h.app, store.ConnectExternalAccountInput{AppID: h.app.ID, AccountID: first.ID})
	if err != nil {
		t.Fatalf("begin second re-authorization: %v", err)
	}
	h.fake.Approve()
	if result := h.awaitLogin(login.ID); result.Status != "failed" || !strings.Contains(result.Error, "different user") {
		t.Fatalf("another user's sign-in was accepted: %+v", result.ExternalAccountLogin)
	}

	if _, err := h.service.BeginLogin(h.ctx, "user_other", h.app, store.ConnectExternalAccountInput{AppID: h.app.ID, AccountID: first.ID}); !errors.Is(err, store.ErrExternalAccountNotFound) {
		t.Fatalf("someone else's account was re-authorized: %v", err)
	}
}

func TestSignInReadsTheAppAndOrganisationNames(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	account := h.connect()
	if account.AppName != "Fake Agent" || account.TenantName != "Fake Org" {
		t.Fatalf("the signed-in account carries no names: %+v", account)
	}
	app, _ := h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if app.AppName != "Fake Agent" || app.TenantName != "Fake Org" || app.NamesDetail != "" || app.NamesCheckedAt == "" {
		t.Fatalf("names not recorded on the app: %+v", app)
	}
	apps, _ := h.service.ListApps(h.ctx, "user_owner")
	if len(apps) != 1 || len(apps[0].AccountNames) != 1 || apps[0].AccountNames[0] != "Fake Person" {
		t.Fatalf("the app does not name its account for its owner: %+v", apps)
	}
	if others, _ := h.service.ListApps(h.ctx, "user_other"); len(others) != 0 {
		t.Fatalf("another person sees the personal app: %+v", others)
	}
	accounts, _ := h.service.Accounts(h.ctx, "user_owner")
	if accounts[0].AppName != "Fake Agent" || accounts[0].TenantName != "Fake Org" {
		t.Fatalf("listed account carries no names: %+v", accounts[0])
	}

	// Feishu refuses every name: the account works on, the last names stay
	// and the reason is recorded.
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.AppName, fake.TenantName = "Renamed Agent", "Renamed Org"
		fake.BotInfoCode, fake.AppRecordCode, fake.TenantQueryCode = 99991672, 99991672, 99991672
	})
	if refreshed := h.service.RefreshStaleAppNames(h.ctx); refreshed != 0 {
		t.Fatalf("fresh names were read again: %d", refreshed)
	}
	h.clock = h.clock.Add(25 * time.Hour)
	if refreshed := h.service.RefreshStaleAppNames(h.ctx); refreshed != 1 {
		t.Fatalf("stale names were not read again: %d", refreshed)
	}
	app, _ = h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if app.AppName != "Fake Agent" || app.TenantName != "Fake Org" ||
		!strings.Contains(app.NamesDetail, "app name: bot info: code 99991672") || !strings.Contains(app.NamesDetail, "tenant name: code 99991672") {
		t.Fatalf("a refused lookup lost the names or its reason: %+v", app)
	}
	if mustGet(t, h, account.ID).Status != store.ExternalAccountReady {
		t.Fatal("a refused name lookup touched the account")
	}

	// The person grants the organisation scope and refreshes by hand: the
	// missing name is read at once, not after the hour.
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.TenantQueryCode = 0
	})
	refreshed, err := h.service.RefreshNow(h.ctx, mustGet(t, h, account.ID), externalaccounts.Use{By: "manual"})
	if err != nil || refreshed.TenantName != "Renamed Org" {
		t.Fatalf("a manual refresh did not retry the missing name: %v %+v", err, refreshed)
	}
	app, _ = h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if strings.Contains(app.NamesDetail, "tenant name") || !strings.Contains(app.NamesDetail, "app name") {
		t.Fatalf("the retried lookup recorded the wrong reason: %q", app.NamesDetail)
	}

	// Bot info refused, the app's record answers; a failed lookup is retried
	// within the hour, not the day.
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.AppRecordCode, fake.TenantQueryCode = 0, 0
	})
	h.clock = h.clock.Add(61 * time.Minute)
	if refreshed := h.service.RefreshStaleAppNames(h.ctx); refreshed != 1 {
		t.Fatalf("a failed lookup was not retried: %d", refreshed)
	}
	app, _ = h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if app.AppName != "Renamed Agent" || app.TenantName != "Renamed Org" || app.NamesDetail != "" {
		t.Fatalf("the app record fallback did not name the app: %+v", app)
	}

	// Integrations off: nothing reaches Feishu.
	h.service.Integrations = integrations.New(false)
	h.clock = h.clock.Add(48 * time.Hour)
	before := h.fake.TenantTokensIssued()
	if refreshed := h.service.RefreshStaleAppNames(h.ctx); refreshed != 0 || h.fake.TenantTokensIssued() != before {
		t.Fatalf("names were read with integrations off: %d", refreshed)
	}
}

func TestOrganisationDomainStandsInForARefusedTenantName(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.TenantQueryCode = 99991672
		fake.MailboxEmail = "Ada@Mail.Example.COM"
	})
	account := h.connect()
	if account.TenantName != "" || account.OrgDomain != "mail.example.com" {
		t.Fatalf("sign-in did not read the mailbox domain: %+v", account)
	}

	// enterprise_email wins over the mailbox, read with a live token of the
	// account (no refresh, no use recorded).
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.EnterpriseEmail = "ada@example.com"
	})
	before := mustGet(t, h, account.ID)
	h.clock = h.clock.Add(61 * time.Minute)
	if refreshed := h.service.RefreshStaleAppNames(h.ctx); refreshed != 1 {
		t.Fatalf("names were not read again: %d", refreshed)
	}
	app, _ := h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if app.OrgDomain != "example.com" || app.TenantName != "" {
		t.Fatalf("enterprise_email did not name the organisation: %+v", app)
	}
	if after := mustGet(t, h, account.ID); after.LastUsedAt != before.LastUsedAt || after.LastRefreshedAt != before.LastRefreshedAt {
		t.Fatalf("reading the domain used or refreshed the account: %+v", after)
	}
	accounts, _ := h.service.Accounts(h.ctx, "user_owner")
	if accounts[0].OrgDomain != "example.com" {
		t.Fatalf("listed account carries no domain: %+v", accounts[0])
	}

	// Both refused: the last domain stays and the reason is recorded.
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.EnterpriseEmail, fake.MailboxEmail = "", ""
	})
	if _, err := h.service.RefreshNow(h.ctx, mustGet(t, h, account.ID), externalaccounts.Use{By: "manual"}); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	app, _ = h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if app.OrgDomain != "example.com" || !strings.Contains(app.NamesDetail, "org domain:") {
		t.Fatalf("a refused domain lookup lost the domain or its reason: %+v", app)
	}

	// The organisation's name, once readable, is all that is asked for.
	h.fake.Set(func(fake *externalaccountstest.FakeFeishu) {
		fake.TenantQueryCode = 0
	})
	if _, err := h.service.RefreshNow(h.ctx, mustGet(t, h, account.ID), externalaccounts.Use{By: "manual"}); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	app, _ = h.store.GetExternalProviderApp(h.ctx, h.app.ID)
	if app.TenantName != "Fake Org" || app.NamesDetail != "" {
		t.Fatalf("the tenant name did not take over: %+v", app)
	}
}

func TestEmailDomain(t *testing.T) {
	t.Parallel()
	for address, want := range map[string]string{
		"ada@example.com": "example.com", "a@b@Corp.CN ": "corp.cn", "@example.com": "", "ada@localhost": "", "": "",
	} {
		if got := externalaccounts.EmailDomain(address); got != want {
			t.Errorf("emailDomain(%q) = %q, want %q", address, got, want)
		}
	}
}

// DEV-136: a login through an app chooses from the app's own scopes
// (complete for that app); preset scopes the app lacks are marked so the
// picker cannot pretend a login would get them.
func TestFeishuScopeCatalogIsTheAppsOwnList(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.fake.AppScopes = map[string]int{"im:message": 1, "docx:document:readonly": 1, "contact:user.phone:readonly": 1, "search:app": 0}
	catalog, err := h.service.ScopeCatalog(h.ctx, "feishu", &h.app)
	if err != nil {
		t.Fatal(err)
	}
	if !catalog.Source.Complete || catalog.Replaces || len(catalog.Always) != 2 {
		t.Fatalf("catalog = %+v", catalog.Source)
	}
	byID := map[string]store.ExternalScopeChoice{}
	for _, scope := range catalog.Scopes {
		byID[scope.ID] = scope
	}
	if s := byID["im:message"]; !s.Recommended || s.Unavailable {
		t.Fatalf("im:message = %+v", s)
	}
	if s := byID["contact:user.phone:readonly"]; s.Recommended || s.Unavailable {
		t.Fatalf("app-only scope = %+v", s)
	}
	if s := byID["search:app"]; !s.Approval || !s.Unavailable {
		t.Fatalf("not granted to the app = %+v", s)
	}
	if s := byID["base:app:read"]; !s.Recommended || !s.Unavailable {
		t.Fatalf("preset scope the app lacks = %+v", s)
	}
	if _, ok := byID["offline_access"]; ok {
		t.Fatal("always-scopes are not choices")
	}
	preset, err := h.service.ScopeCatalog(h.ctx, "feishu", nil)
	if err != nil || preset.Source.Complete || len(preset.Scopes) == 0 {
		t.Fatalf("no app: %+v %v", preset.Source, err)
	}
}

// DEV-154: the preset follows the feishu-cli version Foundry runs; a
// release without a generated list takes the newest one before it.
func TestFeishuPresetFollowsTheCLIVersion(t *testing.T) {
	t.Parallel()
	t.Cleanup(func() { externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "") })
	externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "v1.41.0")
	old := externalaccounts.FeishuPresetScopes(false)
	if len(old) != 144 || !strings.Contains(externalaccounts.FeishuPresetSource(), "v1.41.0") {
		t.Fatalf("v1.41.0 preset: %d scopes, %q", len(old), externalaccounts.FeishuPresetSource())
	}
	externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "v1.44.0")
	if got := externalaccounts.FeishuPresetScopes(false); len(got) != 174 {
		t.Fatalf("v1.44.0 preset: %d scopes", len(got))
	}
	externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "v1.45.2")
	if version := externalaccounts.FeishuScopeSetVersion("v1.45.2"); version != "v1.44.0" ||
		!strings.Contains(externalaccounts.FeishuPresetSource(), "not generated") {
		t.Fatalf("unknown release uses %s: %q", version, externalaccounts.FeishuPresetSource())
	}
	if externalaccounts.FeishuScopeSetVersion("v1.10.0") != "v1.41.0" || externalaccounts.FeishuScopeSetVersion("") != "v1.44.0" {
		t.Fatal("versions are ordered by number")
	}
	added := externalaccounts.FeishuPresetAdded("v1.41.0", "v1.44.0")
	if len(added) != 31 || !slices.Contains(added, "slides:presentation:screenshot") {
		t.Fatalf("added = %v", added)
	}

	// The re-authorization prompt: an account granted the v1.41.0 preset
	// lacks what v1.44.0 added once Foundry runs v1.44.0, and nothing
	// while no device runs feishu-cli from Foundry or it runs v1.41.0.
	h := newHarness(t)
	account := store.ExternalAccount{Provider: "feishu", GrantedScopes: old}
	externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "")
	if version, missing := h.service.MissingPresetAdditions(account); version != "" || len(missing) != 0 {
		t.Fatalf("no feishu-cli from Foundry: %s %v", version, missing)
	}
	externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "v1.41.0")
	if _, missing := h.service.MissingPresetAdditions(account); len(missing) != 0 {
		t.Fatalf("v1.41.0 asks nothing new of a v1.41.0 login: %v", missing)
	}
	externalaccounts.SetToolVersion(externalaccounts.FeishuCLITool, "v1.44.0")
	version, missing := h.service.MissingPresetAdditions(account)
	if version != "feishu-cli v1.44.0" || !slices.Equal(missing, added) {
		t.Fatalf("v1.44.0 over a v1.41.0 login: %s %v", version, missing)
	}
	account.GrantedScopes = externalaccounts.FeishuPresetScopes(false)
	if _, missing := h.service.MissingPresetAdditions(account); len(missing) != 0 {
		t.Fatalf("a v1.44.0 login lacks %v", missing)
	}
	if _, missing := h.service.MissingPresetAdditions(store.ExternalAccount{Provider: "cloudflare"}); len(missing) != 0 {
		t.Fatalf("other providers: %v", missing)
	}
}
