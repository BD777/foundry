package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestModelOptionsWorkspaceScopeAndDisabledProvider(t *testing.T) {
	t.Parallel()
	f := newExternalAccountsFixture(t)
	ctx := context.Background()
	_, err := f.db.SaveProfile(ctx, store.SaveProfileInput{
		ID: "catalog-hub", Runtime: "codex", Label: "Catalog Hub", OwnerUserID: f.aliceID,
		ConnectionType: "openai_compatible", BaseURL: "https://catalog.example", Models: []string{"alpha", "beta"},
	})
	if err != nil {
		t.Fatal(err)
	}

	alice := f.providerSession(store.CreateAgentSessionInput{CreatedByUserID: f.aliceID})
	var page store.ModelOptionsPage
	alice.ok("model_options", `{"workspaceId":"ws_alice","limit":1}`, &page)
	if len(page.Options) != 1 || page.NextCursor == "" {
		t.Fatalf("first page = %+v", page)
	}
	alice.ok("model_options", fmt.Sprintf(`{"workspaceId":"ws_alice","cursor":%q,"limit":10}`, page.NextCursor), &page)
	if len(page.Options) != 1 || page.Options[0].Status != "provider_not_enabled" || page.Options[0].Model != "beta" || page.Options[0].ProfileID != "catalog-hub" {
		t.Fatalf("second page = %+v", page)
	}
	if _, failed, _ := alice.call("model_options", `{"workspaceId":"ws_bob"}`); !failed {
		t.Fatal("catalog exposed another person's workspace")
	}
	bob := f.providerSession(store.CreateAgentSessionInput{CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_bob"})
	response, failed, rpcFailure := bob.call("model_options", `{"workspaceId":"ws_bob"}`)
	if failed || strings.Contains(response, "catalog-hub") {
		t.Fatalf("Bob catalog = %q, RPC failure %q", response, rpcFailure)
	}
}

func TestModelOptionsRESTProfilePaging(t *testing.T) {
	t.Parallel()
	f := newExternalAccountsFixture(t)
	models := make([]string, 24)
	for i := range models {
		models[i] = fmt.Sprintf("model-%02d", i)
	}
	if _, err := f.db.SaveProfile(context.Background(), store.SaveProfileInput{
		ID: "paged", OwnerUserID: f.aliceID, Runtime: "codex", Label: "Paged catalog",
		ConnectionType: "openai_compatible", BaseURL: "https://catalog.example", Models: models,
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := "/api/workspaces/ws_alice/model-options?profileId=paged"
	total, cursor := 0, ""
	for {
		var page store.ModelOptionsPage
		f.call(f.alice, http.MethodGet, endpoint+"&cursor="+cursor, "", http.StatusOK, "paged catalog", &page)
		for _, option := range page.Options {
			if total >= len(models) || option.Model != models[total] || option.Status != "provider_not_enabled" {
				t.Fatalf("row %d = %+v", total, option)
			}
			total++
		}
		if page.NextCursor == "" {
			break
		}
		if page.NextCursor == cursor || total >= len(models) {
			t.Fatalf("invalid continuation after %d rows: %+v", total, page)
		}
		cursor = page.NextCursor
	}
	if total != len(models) || cursor == "" {
		t.Fatalf("received %d rows with last cursor %q", total, cursor)
	}
	var exact store.ModelOptionsPage
	f.call(f.alice, http.MethodGet, endpoint+"&model=model-23", "", http.StatusOK, "exact model", &exact)
	if len(exact.Options) != 1 || exact.Options[0].Model != "model-23" || exact.NextCursor != "" {
		t.Fatalf("exact model = %+v", exact)
	}
	f.call(f.alice, http.MethodGet, endpoint+"&model=model-23&cursor="+cursor, "", http.StatusBadRequest, "cursor bound to profile and model", nil)
}

func TestModelProviderSettingsRESTAndMCP(t *testing.T) {
	t.Parallel()
	f := newExternalAccountsFixture(t)
	ctx := context.Background()
	_, err := f.db.SaveProfile(ctx, store.SaveProfileInput{
		ID: "limits-hub", Runtime: "codex", Label: "Limits Hub", OwnerUserID: f.aliceID,
		ConnectionType: "openai_compatible", BaseURL: "https://limits.example",
	})
	if err != nil {
		t.Fatal(err)
	}
	factsURL := "/api/model-providers/limits-hub/facts"
	f.call(f.alice, http.MethodPut, factsURL, `{"limits":{"qpm":10,"tpm":25000,"maxConcurrency":2,"monthlyBudgetUsdMicros":10000},
		"models":{"flash":{"limits":{"qpm":3},"price":{"inputPerMillion":1,"outputPerMillion":2,"cacheReadPerMillion":0,"cacheWritePerMillion":0}}}}`,
		http.StatusOK, "write provider settings", nil)
	p := f.providerSession(store.CreateAgentSessionInput{CreatedByUserID: f.aliceID})
	var result store.ModelProviderFacts
	p.ok("list_model_providers", `{"providerId":"limits-hub","facts":true}`, &result)
	if result.Settings.Limits == nil || result.Settings.Limits.Qpm != 10 || result.Settings.Price != nil ||
		result.Settings.Models["flash"].Price == nil || result.Settings.Models["flash"].Limits.Qpm != 3 {
		t.Fatalf("settings = %+v", result.Settings)
	}
	f.call(f.alice, http.MethodPut, factsURL, `{"limits":{"qpm":-1}}`, http.StatusBadRequest, "negative limit", nil)
	f.call(f.alice, http.MethodPut, factsURL, `{"subscriptionThresholdPercent":95}`, http.StatusBadRequest, "threshold on API", nil)
	f.call(f.bob, http.MethodGet, factsURL+"?deviceId=dev_alice", "", http.StatusNotFound, "settings on shared device", nil)
	result = store.ModelProviderFacts{}
	p.ok("save_model_provider", `{"providerId":"limits-hub","settings":{}}`, &result)
	f.call(f.alice, http.MethodGet, factsURL, "", http.StatusOK, "settings cleared", &result)
	if result.Settings.Limits != nil || len(result.Settings.Models) != 0 {
		t.Fatalf("settings were not cleared: %+v", result.Settings)
	}
}

func TestModelQuotaCanonicalProvenanceAndHeadroom(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	timestamp := now.Add(-time.Minute).Format(time.RFC3339Nano)
	zero, heavy, reset := 0.0, 98.0, float64(now.Add(time.Hour).Unix())
	raw := []store.NativeAccountUsage{
		{ID: "codex:primary"},
		{ID: "codex:secondary", UsedPercent: &zero, ResetsAt: &reset},
		{ID: "gemini", Scope: "model", Model: "target", UsedPercent: &heavy, ResetsAt: &reset},
	}
	row := store.AgentProfileProjection{Runtime: "codex"}
	result := store.NativeAccountInspection{CheckedAt: timestamp, Usage: raw}
	windows := inspectedModelWindows(row, result)
	if windows[0].UsedPercent != nil || *windows[1].UsedPercent != 0 || windows[1].Scope != "account" || windows[2].Scope != "model" {
		t.Fatalf("windows = %+v", windows)
	}
	window, ok := store.CurrentNativeModelQuota(windows, "target", now)
	if !ok || *window.UsedPercent != 98 || window.ResetsAt == nil {
		t.Fatalf("model-specific headroom = %+v, %v", window, ok)
	}
	for _, test := range []struct {
		name, model string
		windows     []store.ModelQuotaWindow
		at          time.Time
	}{
		{"other model", "other", windows, now},
		{"stale", "target", windows, now.Add(6 * time.Minute)},
		{"expired", "target", windows, now.Add(2 * time.Hour)},
		{"gateway", "target", canonicalModelQuota("claude", "session_observation", timestamp, raw), now},
	} {
		t.Run(test.name, func(t *testing.T) {
			if window, ok := store.CurrentNativeModelQuota(test.windows, test.model, test.at); ok && *window.UsedPercent > store.DefaultSubscriptionThreshold {
				t.Fatalf("unattributable window blocked choice: %+v", window)
			}
		})
	}
	result.QuotaMayBeCached = true
	if cached := inspectedModelWindows(row, result); cached[1].ObservedAt != "" || cached[1].UsedPercent == nil {
		t.Fatalf("cached window = %+v", cached[1])
	}
}

func TestModelOptionsByteBudgetAndCursorScope(t *testing.T) {
	t.Parallel()
	rows := make([]store.ModelOption, 20)
	for i := range rows {
		rows[i] = store.ModelOption{ProfileID: "provider", Model: fmt.Sprint(i), Runtime: "claude",
			Account: strings.Repeat("账", 52), CostClass: "api", Status: "available", Note: strings.Repeat("说", 100)}
	}
	scope := modelOptionsCursorScope("ws_a", "task")
	first, err := pageModelOptions(rows, scope, "", 20, "")
	if err != nil || len(first) > modelOptionsMaxBytes {
		t.Fatalf("page = %d bytes, err %v", len(first), err)
	}
	var page store.ModelOptionsPage
	if err := json.Unmarshal([]byte(first), &page); err != nil || page.NextCursor == "" || len(page.Options) == 0 {
		t.Fatalf("page = %+v, err %v", page, err)
	}
	if _, err := pageModelOptions(rows, modelOptionsCursorScope("ws_b", "task"), page.NextCursor, 20, ""); err == nil {
		t.Fatal("cursor was accepted on another workspace")
	}
}

func TestModelOptionsSessionObservedQuotaIsScoped(t *testing.T) {
	t.Parallel()
	f := newExternalAccountsFixture(t)
	ctx := context.Background()
	if err := f.db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_alice", Label: "Device", Status: "connected"},
		Workspace: store.WorkspaceProjection{ID: "ws_alice", Name: "W", LocalPath: "/tmp/ws_alice"},
		AgentProfiles: []store.AgentProfileProjection{
			{ID: "gateway", DeviceID: "dev_alice", Label: "Gateway", Runtime: "claude", ConnectionType: "external", Status: "healthy"},
		},
		Agents: []store.AgentProjection{
			{ID: "agent_alice", ProfileID: "gateway", WorkspaceID: "ws_alice", DeviceID: "dev_alice", Provider: "claude", Status: "healthy"},
		},
	}); err != nil {
		t.Fatal(err)
	}
	session, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", AgentID: "agent_alice", ProfileID: "gateway", Provider: "claude", Prompt: "quota fixture",
	})
	if err != nil {
		t.Fatal(err)
	}
	used := 99.0
	at := time.Now().UTC().Format(time.RFC3339Nano)
	if err := f.db.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
		ID: "evt_gateway_quota", SessionID: session.ID, Label: "Model request usage", At: at, Level: "info",
		Metadata: &store.AgentSessionEventMetadata{AccountUsage: &store.ObservedAccountUsage{
			ObservedAt: at, Windows: []store.NativeAccountUsage{{ID: "seven_day", UsedPercent: &used}},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	tool := f.personProviders()
	args := fmt.Sprintf(`{"workspaceId":"ws_alice","profileId":"gateway","sessionId":%q}`, session.ID)
	var facts store.ModelProviderFacts
	tool.ok("model_options", args, &facts)
	if len(facts.Windows) != 1 || facts.Windows[0].LimitID != "seven_day" ||
		facts.Windows[0].Source != "session_observation" || *facts.Windows[0].UsedPercent != 99 {
		t.Fatalf("observation = %+v", facts.Windows)
	}
	var page store.ModelOptionsPage
	tool.ok("model_options", `{"workspaceId":"ws_alice"}`, &page)
	for _, option := range page.Options {
		if option.UsedPercent != nil {
			t.Fatalf("gateway observation treated as account binding: %+v", option)
		}
	}
	bob := providerTools{t: t, f: f, cookie: f.bob}
	if _, failed, _ := bob.call("model_options", args); !failed {
		t.Fatal("another member read a session observation")
	}
}

func TestModelQuotaDoesNotReuseAnotherLoginGeneration(t *testing.T) {
	t.Parallel()
	now := time.Now()
	server := &Server{hub: NewServer(newEmptyTestStore(t)).hub}
	row := store.AgentProfileProjection{DeviceID: "dev", ID: "claude_local", Runtime: "claude", RuntimeGeneration: "old", Status: "healthy"}
	server.modelQuotas.entries = map[modelQuotaKey]modelQuotaEntry{
		{"dev", "claude_local", "claude", "old"}: {
			readAt: now,
			result: store.NativeAccountInspection{QuotaStatus: "supported", Usage: []store.NativeAccountUsage{{ID: "five_hour"}}},
		},
	}
	if result := server.nativeModelQuota(row); result.QuotaStatus != "supported" || len(result.Usage) != 1 {
		t.Fatalf("cached quota = %+v", result)
	}
	row.RuntimeGeneration = "new"
	if result := server.nativeModelQuota(row); result.QuotaStatus != "unknown" || len(result.Usage) != 0 {
		t.Fatalf("quota crossed generations: %+v", result)
	}
	row.Status = "missing_auth"
	if result := server.nativeModelQuota(row); result.QuotaStatus != "unavailable" || len(result.Usage) != 0 {
		t.Fatalf("signed-out quota = %+v", result)
	}
}
