package httpapi

import (
	"context"
	"errors"
	"log"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

// connectors names the logins the workspace's sessions may use, each with
// its account: the device-held connectors bound there, the accounts bound to
// it, and the logins its computer gives sessions there without a binding.
func (d digestSources) connectors(ctx context.Context, userID string, workspace store.WorkspaceProjection) ([]store.DigestConnector, error) {
	refs := []store.DigestConnector{}
	name := func(kind string) string {
		if descriptor, ok := d.s.connectors.Lookup(kind); ok && descriptor.Label != "" {
			return descriptor.Label
		}
		return kind
	}
	bindings, err := d.s.connectors.Devices.Bindings(ctx, workspace.ID)
	if err != nil {
		return nil, err
	}
	for _, binding := range bindings {
		refs = append(refs, store.DigestConnector{Name: name(binding.Kind), AccountID: externalaccounts.DeviceAccountID(binding.DeviceID, binding.Kind)})
	}
	accounts, err := d.s.store.ListWorkspaceExternalAccounts(ctx, workspace.ID)
	if err != nil {
		return nil, err
	}
	for _, binding := range accounts {
		account, err := d.s.store.GetExternalAccount(ctx, binding.AccountID)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		refs = append(refs, store.DigestConnector{Name: name(account.Provider), AccountID: account.ID})
	}
	computer, err := d.computerConnectors(ctx, userID, workspace)
	if err != nil {
		return nil, err
	}
	return mergeConnectorRefs(refs, computer), nil
}

// mergeConnectorRefs lists a workspace's logins once each. A login the computer
// gives its sessions is named with how it reaches the computer, so that line
// replaces the bare binding for the same account.
func mergeConnectorRefs(logins, computer []store.DigestConnector) []store.DigestConnector {
	out := append([]store.DigestConnector{}, computer...)
	seen := map[string]bool{}
	for _, ref := range computer {
		seen[ref.AccountID] = true
	}
	for _, login := range logins {
		if seen[login.AccountID] {
			continue
		}
		seen[login.AccountID] = true
		out = append(out, login)
	}
	return out
}

// computerConnectors are the logins the workspace's computer gives its
// sessions without a binding (computerConnectorRefs).
func (d digestSources) computerConnectors(ctx context.Context, userID string, workspace store.WorkspaceProjection) ([]store.DigestConnector, error) {
	if workspace.DeviceID == "" {
		return nil, nil
	}
	computer := workspace.DeviceLabel
	if computer == "" {
		computer = workspace.DeviceID
	}
	onComputer := d.deviceAccounts(ctx, userID, []store.DeviceProjection{{ID: workspace.DeviceID, Label: computer}}, func(string) bool { return true })
	owned, err := d.s.store.DevicesOwnedBy(ctx, userID)
	if err != nil {
		return nil, err
	}
	ownsComputer := false
	for _, id := range owned {
		ownsComputer = ownsComputer || id == workspace.DeviceID
	}
	return computerConnectorRefs(onComputer[workspace.DeviceID], computer, ownsComputer), nil
}

// computerConnectorRefs are the logins a computer gives its sessions: the
// person's own device logins, when the person owns the computer, and the
// server-held accounts that reach the outside through its network. Each says
// where it comes from.
func computerConnectorRefs(accounts []store.DeviceAccount, computer string, ownsComputer bool) []store.DigestConnector {
	refs := []store.DigestConnector{}
	for _, account := range accounts {
		var how string
		switch {
		case account.Holding == store.DeviceAccountHeldOnDevice && ownsComputer:
			how = "device login on " + computer
		case account.Holding == store.DeviceAccountHeldByServer && account.ThroughDevice:
			how = "through " + computer + "'s network"
		default:
			continue
		}
		refs = append(refs, store.DigestConnector{Name: workspacedigest.AccountName(account) + ": " + how, AccountID: account.AccountID})
	}
	return refs
}

// deviceAccounts are the logins each of the person's computers gives its
// sessions, by device: its own device logins, and the server-held accounts
// that AllowSessionAccount lets a session on that device use, so the
// listing and the session rule cannot disagree. allows keeps only the
// accounts the reader's permission package grants.
//
// It never fails the digest that asks: a read that fails is logged and the
// logins it would have given are left out, so one account cannot take a
// digest, the index or a run's files down with it.
func (d digestSources) deviceAccounts(ctx context.Context, userID string, devices []store.DeviceProjection, allows func(accountID string) bool) map[string][]store.DeviceAccount {
	s := d.s
	out := map[string][]store.DeviceAccount{}
	ids := make([]string, 0, len(devices))
	for _, device := range devices {
		ids = append(ids, device.ID)
	}
	states, err := s.connectors.Devices.States(ctx, ids)
	if err != nil {
		log.Printf("digest: device logins of %v: %v", ids, err)
		states = nil
	}
	for _, state := range states {
		accountID := externalaccounts.DeviceAccountID(state.DeviceID, state.Kind)
		if !allows(accountID) {
			continue
		}
		status, listed := workspacedigest.AccountStatus(string(state.Status))
		if !listed {
			continue
		}
		label, command := d.connectorNames(state.Kind)
		out[state.DeviceID] = append(out[state.DeviceID], store.DeviceAccount{
			AccountID: accountID, Label: label, Command: command, Identity: state.Identity,
			Holding: store.DeviceAccountHeldOnDevice, Status: status,
		})
	}
	accounts, err := s.connectors.ServerHeld.AccountsIncludingExtensions(ctx, userID)
	if err != nil {
		log.Printf("digest: server-held accounts of %s: %v", userID, err)
		accounts = nil
	}
	seen := map[string]bool{}
	for _, account := range accounts {
		if !allows(account.ID) || seen[account.ID] {
			continue
		}
		seen[account.ID] = true
		status, listed := workspacedigest.AccountStatus(string(account.Status))
		if !listed {
			continue
		}
		label, command := d.connectorNames(account.Provider)
		throughKnown, throughDevice, throughOK := false, false, false
		for _, device := range devices {
			ok, err := s.connectors.ServerHeld.AllowSessionAccount(ctx, account, device.ID)
			if err != nil {
				log.Printf("digest: session rule for account %s on %s: %v", account.ID, device.ID, err)
				continue
			}
			if !ok {
				continue
			}
			if !throughKnown {
				throughDevice, throughOK = d.throughDevice(ctx, account)
				throughKnown = true
			}
			if !throughOK {
				continue
			}
			out[device.ID] = append(out[device.ID], store.DeviceAccount{
				AccountID: account.ID, Label: label, Command: command, Identity: account.Label, AppName: account.AppName,
				Holding: store.DeviceAccountHeldByServer, ThroughDevice: throughDevice,
				Status: status,
			})
		}
	}
	return out
}

// connectorNames is a connector's display name and program command.
func (d digestSources) connectorNames(kind string) (label, command string) {
	descriptor, ok := d.s.connectors.Lookup(kind)
	if !ok || descriptor.Label == "" {
		return kind, ""
	}
	return descriptor.Label, descriptor.Tool.Command
}

// throughDevice reports whether a server-held account reaches the outside
// through its device's network, not the server's. Only an extension instance
// has a network path: any other server-held account (GitHub, Cloudflare) is
// not through a device and is answered without reading extension data. ok is
// false when the account could not be read; the caller leaves it out.
func (d digestSources) throughDevice(ctx context.Context, account store.ExternalAccount) (through, ok bool) {
	app, err := d.s.store.GetExternalProviderApp(ctx, account.AppID)
	if errors.Is(err, store.ErrNotFound) {
		return false, true
	}
	if err != nil {
		log.Printf("digest: app of account %s: %v", account.ID, err)
		return false, false
	}
	if app.CreatedVia != "extension" {
		return false, true
	}
	data, err := d.s.connectors.ServerHeld.ExtensionData(ctx, app)
	if err != nil {
		log.Printf("digest: extension data of account %s: %v", account.ID, err)
		return false, false
	}
	return data.Network == externalaccounts.ExtensionNetworkDevice, true
}
