package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

// The assembled path, not the pure helpers: one person has an extension
// account on its device network (acme-api), an ordinary server-held account
// (GitHub, not an extension) and a device login (corpcli) on the same
// computer. The digest refresh, the assistant's computers, its prompt input and
// its project files all have to succeed, and each login has to be listed on
// the computer it is usable from. A GitHub account once failed the whole
// digest here ("not a connector extension instance").
func TestDigestAndPromptSurviveExtensionAndPlainAccounts(t *testing.T) {
	t.Parallel()
	f := newDigestFixtureReporting(t, []any{acmeServerHeldExtension(), corpcliExtension()})
	ctx := context.Background()
	pairDigestDevice(t, f, "dev_home")
	if _, err := f.server.connectors.Devices.Record(ctx, "dev_home", store.DeviceConnectorState{
		Kind: "corpcli", Status: store.DeviceConnectorReady, SignedIn: true, Identity: "someone",
	}); err != nil {
		t.Fatal(err)
	}

	var descriptor store.ConnectorDescriptor
	raw, err := json.Marshal(acmeServerHeldExtension())
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &descriptor); err != nil {
		t.Fatal(err)
	}
	extensionData, err := json.Marshal(store.ExtensionInstanceData{
		Descriptor:       descriptor,
		Values:           map[string]string{"baseUrl": "https://acme.example", "account": "42"},
		Network:          store.ConnectorServerHeldNetworkPath(externalaccounts.ExtensionNetworkDevice),
		ProbeDeviceID:    "dev_home",
		AvailableDevices: []store.ConnectorServerHeldDeviceCheck{{DeviceID: "dev_home", Status: "ok"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	acmeApp, err := f.db.CreateExternalProviderApp(ctx, store.ExternalProviderApp{
		ID: "xapp_acme", Provider: "acme-api", OwnerUserID: f.aliceID, Visibility: store.ExternalAppPersonal,
		Label: "Acme prod", CreatedVia: "extension", ExtensionData: string(extensionData),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.SaveExternalAccount(ctx, store.ExternalAccount{
		ID: "xacc_acme", AppID: acmeApp.ID, Provider: "acme-api", OwnerUserID: f.aliceID, Label: "Acme prod",
		Mode: store.ExternalCredentialServerHeld, Status: store.ExternalAccountReady,
	}); err != nil {
		t.Fatal(err)
	}
	cloudflareApp, err := f.db.CreateExternalProviderApp(ctx, store.ExternalProviderApp{
		ID: "xapp_cloudflare", Provider: "cloudflare", OwnerUserID: f.aliceID, Visibility: store.ExternalAppPersonal, Label: "Cloudflare",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.SaveExternalAccount(ctx, store.ExternalAccount{
		ID: "xacc_cloudflare", AppID: cloudflareApp.ID, Provider: "cloudflare", OwnerUserID: f.aliceID, Label: "ops@example",
		Mode: store.ExternalCredentialServerHeld, Status: store.ExternalAccountReady,
	}); err != nil {
		t.Fatal(err)
	}

	agent, err := f.server.store.GetPersonalAgent(ctx, f.aliceID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.SetPersonalAgentConnectorLevels(ctx, agent.ID, []store.ConnectorAccountPermission{
		{AccountID: "xacc_acme", Level: store.ConnectorAccessLevelWrite},
		{AccountID: "xacc_cloudflare", Level: store.ConnectorAccessLevelWrite},
		{AccountID: externalaccounts.DeviceAccountID("dev_home", "corpcli"), Level: store.ConnectorAccessLevelWrite},
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := f.server.workspaceDigests().Sync(ctx, f.aliceID); err != nil {
		t.Fatalf("digest refresh failed: %v", err)
	}
	computers, err := f.server.assistant.ComputersFor(ctx, agent)
	if err != nil {
		t.Fatalf("computers failed: %v", err)
	}
	accounts := accountsOfComputer(computers, "dev_home")
	if accounts["xacc_acme"].ThroughDevice != true || accounts["xacc_cloudflare"].Holding != store.DeviceAccountHeldByServer ||
		accounts["xacc_cloudflare"].ThroughDevice || accounts[externalaccounts.DeviceAccountID("dev_home", "corpcli")].Holding != store.DeviceAccountHeldOnDevice {
		t.Fatalf("computer accounts = %+v", accounts)
	}

	input, err := f.server.assistant.PromptInput(ctx, agent, time.Now())
	if err != nil {
		t.Fatalf("prompt input failed: %v", err)
	}
	if len(input.Devices) == 0 || len(accountsOfComputer(input.Devices, "dev_home")) != 3 {
		t.Fatalf("prompt input devices = %+v", input.Devices)
	}

	if err := f.server.assistant.WriteProjectFiles(ctx, agent); err != nil {
		t.Fatalf("write project files failed: %v", err)
	}
	files := f.daemon.workspaceFiles("ws_pa")
	computerFile := files[workspacedigest.ComputerFilesDir+"/macbook.md"]
	for _, want := range []string{
		"- you run here",
		"acme-api — server-held, through this computer's network; Acme prod; ready",
		"corpcli — device login on this computer; someone; ready",
		"Logins any computer can use are listed once in the project index.",
	} {
		if !strings.Contains(computerFile, want) {
			t.Fatalf("computers/macbook.md lacks %q:\n%s", want, computerFile)
		}
	}
	if strings.Contains(computerFile, "Cloudflare") {
		t.Fatalf("computers/macbook.md repeats an any-computer login:\n%s", computerFile)
	}
	index := files[prompt.ProjectIndexPath]
	if !strings.Contains(index, "Accounts usable from any computer: Cloudflare (cf)") {
		t.Fatalf("project index lacks the any-computer line:\n%s", index)
	}
	project := files[workspacedigest.ProjectFilesDir+"/budget.md"]
	if !strings.Contains(project, "acme-api: through MacBook's network") || !strings.Contains(project, "corpcli: device login on MacBook") {
		t.Fatalf("project connectors lack the computer's logins:\n%s", project)
	}
	if strings.Contains(project, "Cloudflare (cf): ") {
		t.Fatalf("a plain server-held account is listed as through the computer:\n%s", project)
	}
}

// accountsOfComputer indexes the accounts listed on the computer with deviceID.
func accountsOfComputer(devices []store.DeviceDigest, deviceID string) map[string]store.DeviceAccount {
	out := map[string]store.DeviceAccount{}
	for _, device := range devices {
		if device.DeviceID != deviceID {
			continue
		}
		for _, account := range device.Accounts {
			out[account.AccountID] = account
		}
	}
	return out
}

// A login the computer gives its sessions replaces the bare binding of the
// same account, so no connector is named twice (mergeConnectorRefs).
func TestMergeConnectorRefsKeepsTheComputerLine(t *testing.T) {
	t.Parallel()
	logins := []store.DigestConnector{{Name: "openlark", AccountID: "ext_openlark"}, {Name: "Feishu", AccountID: "ext_feishu"}}
	computer := []store.DigestConnector{{Name: "OpenLark (olk): through byte-dev's network", AccountID: "ext_openlark"}}
	got := mergeConnectorRefs(logins, computer)
	want := "[{OpenLark (olk): through byte-dev's network ext_openlark} {Feishu ext_feishu}]"
	if fmt.Sprint(got) != want {
		t.Fatalf("merged refs = %v, want %s", got, want)
	}
}
