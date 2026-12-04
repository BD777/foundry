package connectors

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/gateway"
	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The assistant's own conversation holds the person's Cloudflare zones at the
// highest level: its permission package decides read or write, and every
// change waits for the person's card. A read-only workspace binding elsewhere
// does not cap it (2026-12-02: a DNS record the person approved was refused
// as "Read").
func TestCloudflareAssistantChangesFollowItsPackageAndTheCard(t *testing.T) {
	t.Parallel()
	f := newCFWriteFixture(t, []string{"zone.read", "dns.read", "dns.write"})
	ctx := context.Background()
	session := store.AgentSession{
		ID: "session-assistant", DeviceID: "device-alice", WorkspaceID: "workspace-pa",
		CreatedByUserID: "alice", Status: "running", Role: store.AgentSessionRolePersonalAgent,
		Source: store.SessionSourceChat, WorkspaceAccess: store.SessionWorkspaceAccessRead,
	}
	pkg := permission.DefaultPackage("alice", "pkg-assistant")
	permissionStore := &extensionPermissionStore{
		cfGatewayStore: &cfGatewayStore{Store: f.st, session: session}, workspaceID: "workspace-pa",
		agent: store.PersonalAgent{UserID: "alice", WorkspaceID: "workspace-pa", HomeDeviceID: "device-alice", PermissionPackageID: pkg.ID},
		pkg:   pkg,
	}
	confirmer := &extensionRecordingConfirmer{decision: gateway.ConfirmationDecision{ProposalID: "proposal-dns", Summary: "The assistant wants to change DNS."}}
	g := NewCloudflareGateway(permissionStore, f.gateway.accounts)
	g.UsePermission(permissionStore, confirmer)
	issued, err := g.IssueHandles(ctx, externalaccounts.HandleRequest{SessionID: session.ID, DeviceID: session.DeviceID, WorkspaceID: session.WorkspaceID, UserID: "alice", Account: f.account})
	if err != nil {
		t.Fatal(err)
	}
	create := func() error {
		_, err := callGateway(g, issued.UserHandle, session.DeviceID, "alice", "POST", "/zones/"+cfZone+"/dns_records", nil, []byte(`{"type":"A","name":"grader","content":"192.0.2.10"}`))
		return err
	}

	err = create()
	if err == nil || !strings.Contains(err.Error(), "proposal-dns") || len(confirmer.requests) != 1 {
		t.Fatalf("a write-package change did not wait for the card: %v, requests %+v", err, confirmer.requests)
	}
	if strings.Contains(err.Error(), "dns_edit") {
		t.Fatalf("the assistant was capped by a workspace binding level: %v", err)
	}
	for _, call := range f.upstreamCalls() {
		if call.Method != "GET" {
			t.Fatalf("an unconfirmed change reached Cloudflare: %+v", call)
		}
	}

	permissionStore.pkg.ConnectorAccounts = []store.ConnectorAccountPermission{{AccountID: f.account.ID, Level: store.ConnectorAccessLevelRead}}
	err = create()
	var refusal *CloudflareRefusal
	if !errors.As(err, &refusal) || !strings.Contains(err.Error(), "Assistant settings → Connectors") || len(confirmer.requests) != 1 {
		t.Fatalf("a read-package change was not refused toward the assistant's settings: %v", err)
	}
}
