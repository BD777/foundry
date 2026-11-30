package httpapi

import (
	"context"
	"errors"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/upkeep"
	"github.com/foundry-dev/foundry/apps/server/internal/redact"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

// What the Personal Agent knows of a person's projects and devices
// (docs/personal-agent.md §3): workspacedigest keeps the digests and writes
// their summary files; here they are fed. Only people with an assistant have
// digests. Every read (get_workspace, the L0 index, a run's files) first
// brings the person's digests up to date with the store, so renames,
// archives, devices coming and going and lost memberships show at once; the
// observers below refresh a workspace's digests when its sessions end or its
// Issues change, and run the summaries that fell due, each a read-only
// session with source "digest" in the person's assistant workspace. A
// digest or summary change rewrites that project's summary file in each
// affected assistant's home.

// workspaceDigests is the digest service; the assistant's tools call its
// Find, Digest, Index and Devices with the person's id.
func (s *Server) workspaceDigests() *workspacedigest.Service {
	service := workspacedigest.New(s.store, digestSources{s})
	service.Wake = s.wakeDigestSummaries
	return service
}

// observeWorkspaceDigests follows devices connecting, which changes digests
// (their workspaces' files and online state, and the assistant's home
// device coming back to run due summaries); server.go registers
// workspaceDigestReactions for sessions ending and Issues changing.
func (s *Server) observeWorkspaceDigests() {
	reactions := workspaceDigestReactions{s}
	connected := s.hub.onDeviceConnected
	s.hub.onDeviceConnected = func(ctx context.Context, deviceID string) {
		if connected != nil {
			connected(ctx, deviceID)
		}
		reactions.deviceConnected(ctx, deviceID)
	}
}

// refreshWorkspaceDigests brings everyone's digest of a workspace up to
// date. Reads do so anyway; a writer that wants the change in the next
// summary's schedule at once (a rename, a skill or connector change) may
// call it.
func (s *Server) refreshWorkspaceDigests(ctx context.Context, workspaceID string) {
	if strings.TrimSpace(workspaceID) == "" {
		return
	}
	if err := s.workspaceDigests().Refresh(ctx, workspaceID); err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			log.Printf("refresh digests of %s: %v", workspaceID, err)
		}
		return
	}
	s.queueAssistantProjectFiles(workspaceID)
}

// queueAssistantProjectFiles rewrites each affected assistant's project
// summary files after a digest changed, off the caller's path.
func (s *Server) queueAssistantProjectFiles(workspaceID string) {
	if s.assistant == nil || s.hub == nil {
		return
	}
	s.hub.work.Go(func() {
		ctx, cancel := context.WithTimeout(s.hub.work.ctx, 2*time.Minute)
		defer cancel()
		s.refreshAssistantProjectFiles(ctx, workspaceID)
	})
}

// refreshAssistantProjectFiles writes the project files of every assistant
// whose person can read the workspace. Each writer removes files of projects
// its assistant no longer covers (archived or outside its package).
func (s *Server) refreshAssistantProjectFiles(ctx context.Context, workspaceID string) {
	readers, err := (digestSources{s}).Readers(ctx, workspaceID)
	if err != nil {
		return
	}
	for _, reader := range readers {
		agents, err := s.store.ListAssistants(ctx, reader.UserID)
		if err != nil {
			continue
		}
		for _, agent := range agents {
			if err := s.assistant.WriteProjectFiles(ctx, agent); err != nil {
				log.Printf("assistant %s: write project files after %s changed: %v", agent.ID, workspaceID, err)
			}
		}
	}
}

type workspaceDigestReactions struct{ s *Server }

// sessionChanged refreshes the digests of a workspace whose session ended
// and takes a summary session's answer.
func (r workspaceDigestReactions) SessionChanged(ctx context.Context, change sessions.Change, session store.AgentSession) {
	if change != sessions.Completed {
		return
	}
	if session.Source == store.SessionSourceDigest {
		r.s.finishDigestSummary(ctx, session)
		return
	}
	r.s.refreshWorkspaceDigests(ctx, session.WorkspaceID)
}

func (r workspaceDigestReactions) IssueUpdated(issue store.Issue) {
	r.s.refreshWorkspaceDigests(context.Background(), issue.WorkspaceID)
}

// deviceConnected refreshes the digests of the device's workspaces, reads
// the instruction files whose intro is out of date, and runs the
// summaries that waited for it.
func (r workspaceDigestReactions) deviceConnected(ctx context.Context, deviceID string) {
	workspaces, err := r.s.store.ListWorkspaces(ctx)
	if err != nil {
		return
	}
	service := r.s.workspaceDigests()
	for _, workspace := range workspaces {
		if workspace.DeviceID != deviceID {
			continue
		}
		r.s.refreshWorkspaceDigests(ctx, workspace.ID)
		if filesRev, wanted, err := service.IntroWanted(ctx, workspace.ID); err == nil && wanted {
			if excerpts := r.s.readInstructionFiles(ctx, workspace); len(excerpts) > 0 {
				if err := service.SetIntro(ctx, workspace.ID, filesRev, excerpts[0].Content); err != nil {
					log.Printf("save intro of %s: %v", workspace.ID, err)
				}
			}
		}
	}
	// What waited for an assistant's device runs now it is back.
	r.s.runDigestSummaries(ctx, digestRetryOffline)
}

// digestSources reads what digests are compiled from, as the person may
// read it.
type digestSources struct{ s *Server }

// Readable lists the workspaces the person is a member of: digests follow
// membership, the same as what an agent acting for them reaches. An
// assistant's own workspace has none.
func (d digestSources) Readable(ctx context.Context, userID string) ([]workspacedigest.Access, error) {
	roles, err := d.s.store.WorkspaceRolesForUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	workspaces, err := d.s.store.ListWorkspaces(ctx)
	if err != nil {
		return nil, err
	}
	accesses := []workspacedigest.Access{}
	for _, workspace := range workspaces {
		if role := roles[workspace.ID]; role != "" && workspace.Kind != store.WorkspaceKindPersonalAgent {
			accesses = append(accesses, workspacedigest.Access{UserID: userID, WorkspaceID: workspace.ID, Role: role})
		}
	}
	return accesses, nil
}

// Readers lists the workspace's members who have an assistant.
func (d digestSources) Readers(ctx context.Context, workspaceID string) ([]workspacedigest.Access, error) {
	workspace, err := d.s.store.GetWorkspace(ctx, workspaceID)
	if err != nil || workspace.Kind == store.WorkspaceKindPersonalAgent {
		return nil, err
	}
	members, err := d.s.store.ListWorkspaceMembers(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	readers := []workspacedigest.Access{}
	for _, member := range members {
		if _, err := d.s.store.GetPersonalAgent(ctx, member.UserID); err == nil {
			readers = append(readers, workspacedigest.Access{UserID: member.UserID, WorkspaceID: workspaceID, Role: member.Role})
		} else if !errors.Is(err, store.ErrNotFound) {
			return nil, err
		}
	}
	return readers, nil
}

func (d digestSources) Collect(ctx context.Context, access workspacedigest.Access) (workspacedigest.Source, error) {
	s, workspaceID := d.s, access.WorkspaceID
	workspace, err := s.store.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return workspacedigest.Source{}, err
	}
	source := workspacedigest.Source{Workspace: workspace, DeviceOnline: workspace.DeviceID != "" && s.hub.HasConnection(workspace.DeviceID)}
	if source.Purpose, err = s.store.WorkspacePurpose(ctx, workspaceID); err != nil && !errors.Is(err, store.ErrNotFound) {
		return source, err
	}
	if source.Sessions, err = s.store.ListAgentSessionSummaries(ctx, workspaceID); err != nil {
		return source, err
	}
	if source.Chats, err = s.store.ListChats(ctx, workspaceID); err != nil {
		return source, err
	}
	// Maintenance output is a proposal, not new domain activity. Remove both
	// its Foundry and native chat projections before computing ContentRev.
	inputs, e := s.store.PersonalAgentMaintenanceInputs(ctx, workspaceID)
	if e != nil {
		return source, e
	}
	excluded := map[string]bool{}
	kept := source.Sessions[:0]
	for _, session := range source.Sessions {
		if inputs[session.Input.ID] {
			excluded[session.ID] = true
			if session.NativeSessionID != "" {
				excluded[session.NativeSessionID] = true
			}
			continue
		}
		kept = append(kept, session)
	}
	source.Sessions = kept
	chats := source.Chats[:0]
	for _, chat := range source.Chats {
		if !excluded[chat.ID] && !excluded[chat.NativeSessionID] {
			chats = append(chats, chat)
		}
	}
	source.Chats = chats
	titles, err := s.store.ListChatTitles(ctx, workspaceID)
	if err != nil {
		return source, err
	}
	named := map[string]string{}
	for _, title := range titles {
		named[title.ChatID] = title.Title
	}
	for i, chat := range source.Chats {
		if title := strings.TrimSpace(named[chat.ID]); title != "" {
			source.Chats[i].Title = title
		}
	}
	for i, session := range source.Sessions {
		if title := strings.TrimSpace(named[session.ID]); title != "" {
			source.Sessions[i].Title = title
		}
	}
	if source.Issues, err = s.store.ListIssues(ctx, workspaceID); err != nil {
		return source, err
	}
	if source.Files, err = s.store.ListWorkspaceFiles(ctx, workspaceID); err != nil {
		return source, err
	}
	selected, err := s.store.ResolveSessionSkills(ctx, workspaceID)
	if err != nil {
		return source, err
	}
	for _, skill := range selected {
		source.Skills = append(source.Skills, skill.Name)
	}
	source.ConnectorRefs, err = d.connectors(ctx, access.UserID, workspace)
	for _, ref := range source.ConnectorRefs {
		source.Connectors = append(source.Connectors, ref.Name)
	}
	return source, err
}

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

// reachLabels are the networks a device-held connector's check reached from
// the device, as the device's facts name them.
func reachLabels(place store.DevicePlacement) []string {
	labels := []string{}
	for _, fact := range place.Facts {
		if fact.Key != "reaches" {
			continue
		}
		label := fact.Value
		if fact.Detail != "" {
			label += " (" + fact.Detail + ")"
		}
		labels = append(labels, label)
	}
	return labels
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

func (d digestSources) Devices(ctx context.Context, userID string, allows func(accountID string) bool) ([]workspacedigest.DeviceSource, error) {
	s := d.s
	owned, err := s.store.DevicesOwnedBy(ctx, userID)
	if err != nil {
		return nil, err
	}
	ownedSet := map[string]bool{}
	for _, id := range owned {
		ownedSet[id] = true
	}
	devices, err := s.store.ListDevices(ctx)
	if err != nil {
		return nil, err
	}
	ownedDevices := []store.DeviceProjection{}
	for _, device := range devices {
		if ownedSet[device.ID] {
			ownedDevices = append(ownedDevices, device)
		}
	}
	accounts := d.deviceAccounts(ctx, userID, ownedDevices, allows)
	ids := make([]string, 0, len(ownedDevices))
	for _, device := range ownedDevices {
		ids = append(ids, device.ID)
	}
	placements := map[string]store.DevicePlacement{}
	if err := s.addConnectorFacts(ctx, ids, placements); err != nil {
		log.Printf("digest: connector facts of %v: %v", ids, err)
	}
	workspaces, err := s.store.ListWorkspaces(ctx)
	if err != nil {
		return nil, err
	}
	profiles, err := s.store.ListProfiles(ctx)
	if err != nil {
		return nil, err
	}
	profileLabels := map[string]string{}
	for _, profile := range profiles {
		profileLabels[profile.ID] = profile.Label
	}
	sources := []workspacedigest.DeviceSource{}
	for _, device := range devices {
		if !ownedSet[device.ID] {
			continue
		}
		source := workspacedigest.DeviceSource{Device: device, Online: s.hub.HasConnection(device.ID), Accounts: accounts[device.ID], Reaches: reachLabels(placements[device.ID])}
		if source.Providers, err = s.store.ListProviderHealth(ctx, device.ID); err != nil {
			return nil, err
		}
		inventory, err := s.resources.List(ctx, store.ResourceFilter{SourceID: device.ID})
		if err != nil {
			return nil, err
		}
		for _, instance := range inventory.Instances {
			if instance.Readiness.Ready {
				source.Resources = append(source.Resources, instance.Type)
			}
		}
		bindings, err := s.store.ListDeviceProfiles(ctx, device.ID)
		if err != nil {
			return nil, err
		}
		for _, binding := range bindings {
			if label := profileLabels[binding.ProfileID]; binding.Enabled && label != "" {
				source.ModelServices = append(source.ModelServices, label)
			}
		}
		for _, workspace := range workspaces {
			if workspace.DeviceID == device.ID && workspace.Kind != store.WorkspaceKindPersonalAgent {
				source.WorkspaceCount++
			}
		}
		sources = append(sources, source)
	}
	return sources, nil
}

// How the summaries run.
const (
	// digestDueBatch is how many due summaries one run starts at most.
	digestDueBatch = 20
	// digestRetryAway: a summary waiting for its person's assistant (none,
	// stopped) is looked at again after this.
	digestRetryAway = personalagent.DigestMinInterval
	// digestRetryOffline: one waiting for the assistant's device or its
	// hourly rate.
	digestRetryOffline = 10 * time.Minute
	// digestFileReadTimeout bounds reading a project's instruction files.
	digestFileReadTimeout = 10 * time.Second
	// digestPrimeConcurrency is how many first summaries of one person's
	// projects run at once.
	digestPrimeConcurrency = 3
)

// errDigestBusy: the person's first summaries already run as many as
// they may; the next starts when one of them ends.
var errDigestBusy = errors.New("as many first summaries run as may")

// digestDispatch runs one dispatch at a time: a summary is claimed only
// after its session exists.
var digestDispatch sync.Mutex

// wakeDigestSummaries runs the due summaries at at.
func (s *Server) wakeDigestSummaries(at time.Time) {
	time.AfterFunc(max(time.Until(at), 0)+time.Second, func() {
		s.hub.work.Go(func() { s.runDigestSummaries(s.hub.work.ctx, 0) })
	})
}

// runDigestSummaries starts the summaries due within ahead, most recently
// active projects first, within each person's rate (§14: at most
// DigestMigrationRate an hour), on their assistant's
// home device. What cannot run now is postponed.
func (s *Server) runDigestSummaries(ctx context.Context, ahead time.Duration) {
	digestDispatch.Lock()
	defer digestDispatch.Unlock()
	service := s.workspaceDigests()
	// One wake for everything postponed, at the earliest.
	next := time.Time{}
	service.Wake = func(at time.Time) {
		if next.IsZero() || at.Before(next) {
			next = at
		}
	}
	due, err := service.Due(ctx, ahead, digestDueBatch)
	if err != nil {
		log.Printf("list due digest summaries: %v", err)
		return
	}
	busy := false
	for _, record := range due {
		err := s.startDigestSummary(ctx, service, record)
		switch {
		case errors.Is(err, errDigestBusy):
			busy = true
		case err != nil:
			log.Printf("summary of %s for %s: %v", record.Digest.WorkspaceID, record.Digest.UserID, err)
		}
	}
	// A full batch may hide more that are due; while first summaries wait
	// for a running one, its end runs this again instead.
	if len(due) == digestDueBatch && !busy {
		next = service.Now()
	}
	if !next.IsZero() {
		s.wakeDigestSummaries(next)
	}
}

func (s *Server) startDigestSummary(ctx context.Context, service *workspacedigest.Service, record store.WorkspaceDigestRecord) error {
	now := service.Now()
	// Digests are the person's, not one assistant's: they run on the default
	// assistant's home with its account and settings, whether or not that
	// assistant's conversation is stopped (Foundry's upkeep, not its action).
	// See docs/devlog/DEV-238-upkeep-routing.md.
	agent, err := upkeep.Owner(ctx, s.store, record.Digest.UserID)
	if errors.Is(err, store.ErrNotFound) {
		return service.Postpone(ctx, record, now.Add(digestRetryAway))
	}
	if err != nil {
		return err
	}
	if !s.hub.HasConnection(agent.HomeDeviceID) {
		return service.Postpone(ctx, record, now.Add(digestRetryOffline))
	}
	if record.Digest.SummarizedAt == "" {
		// A project's first summary primes what the assistant knows (§14):
		// every one runs, a few at a time, outside the steady-state limits.
		running, err := s.runningDigestSummaries(ctx, agent.UserID)
		if err != nil {
			return err
		}
		if running >= digestPrimeConcurrency {
			return errDigestBusy
		}
	} else if err := s.digestSummaryAllowed(ctx, service, record, agent, now); err != nil {
		return err
	}
	prompt, err := s.digestSummaryPrompt(ctx, service, record, agent.Settings.Language)
	if err != nil {
		return err
	}
	operationID := flow.Key("digest", agent.UserID, record.Digest.WorkspaceID, record.ContentRev, record.SummaryDueAt)
	runner := upkeep.Runner{Runs: s.runs, Sessions: s.sessionService, Connected: s.hub.HasConnection}
	// BeforeDispatch sees the session even when a later dispatch error loses
	// it from the return value; Abort needs it to release the claim.
	var claimed store.AgentSession
	outcome, err := runner.Start(ctx, upkeep.Request{
		OperationID: operationID,
		Role:        "digest",
		Agent:       agent,
		WorkspaceID: agent.WorkspaceID,
		// The summary reads its project's instruction files only when that
		// machine is online, and the prompt does without them otherwise. It
		// never waits for the project's machine.
		Prompt: prompt,
		Configure: func(input *store.CreateAgentSessionInput) {
			input.Source = store.SessionSourceDigest
			input.CodexSandboxMode, input.CodexApprovalPolicy, input.ClaudePermissionMode = "read-only", "never", "dontAsk"
		},
		Resume: true,
		BeforeDispatch: func(ctx context.Context, snapshot store.PersonalAgentRunSnapshot, session store.AgentSession) error {
			claimed = session
			_ = s.store.BindPersonalAgentRunSnapshot(ctx, agent.ID, snapshot.ID, session.ID)
			ok, err := service.Claim(ctx, record, session.ID)
			if err == nil && !ok {
				err = errDigestRunning
			}
			return err
		},
		Abort: func(ctx context.Context, session store.AgentSession) {
			// The claim is the record's summary_session_id; release it so a
			// failed hand-off does not leave the summary claimed forever.
			if session.ID == "" {
				session = claimed
			}
			if session.ID != "" {
				_, _, _ = service.Complete(ctx, session.ID, false, "")
			}
		},
		Defer: func(ctx context.Context, reason string, delay time.Duration) error {
			return service.Postpone(ctx, record, service.Now().Add(delay))
		},
	})
	if errors.Is(err, upkeep.ErrDeferred) || outcome.Existing {
		return nil
	}
	if err != nil || store.IsActiveSessionStatus(outcome.Session.Status) {
		return err
	}
	// A restart between starting the summary and claiming it left its
	// session (Resume); one that already ended is finished here.
	full, err := s.store.GetAgentSession(ctx, outcome.Session.ID)
	if err != nil {
		return err
	}
	s.finishDigestSummary(ctx, full)
	return nil
}

// errDigestRunning fails a summary started while another of the project
// runs.
var errDigestRunning = errors.New("another summary of this project is running")

// digestSummaryAllowed postpones a summary past the rate of refreshing
// summaries (§14: DigestMigrationRate an hour): errDigestPostponed when it
// did.
func (s *Server) digestSummaryAllowed(ctx context.Context, service *workspacedigest.Service, record store.WorkspaceDigestRecord, agent store.PersonalAgent, now time.Time) error {
	if lastHour, err := service.SummariesSince(ctx, agent.UserID, now.Add(-time.Hour)); err != nil {
		return err
	} else if lastHour >= personalagent.DigestMigrationRate {
		return postponed(service.Postpone(ctx, record, now.Add(digestRetryOffline)))
	}
	return nil
}

// errDigestPostponed: the summary waits for later.
var errDigestPostponed = errors.New("postponed")

func postponed(err error) error {
	if err != nil {
		return err
	}
	return errDigestPostponed
}

// runningDigestSummaries counts the person's summary sessions running.
func (s *Server) runningDigestSummaries(ctx context.Context, userID string) (int, error) {
	records, err := s.store.ListWorkspaceDigests(ctx, userID)
	if err != nil {
		return 0, err
	}
	running := 0
	for _, record := range records {
		if record.SummarySessionID != "" {
			running++
		}
	}
	return running, nil
}

// primeAssistantDigests is setting up the assistant (§14): every project
// the person can read gets its digest now and its first summary soon.
func (s *Server) primeAssistantDigests(ctx context.Context, userID string) {
	if err := s.workspaceDigests().Prime(ctx, userID); err != nil {
		log.Printf("prime the digests of %s: %v", userID, err)
	}
}

// digestSummaryPrompt reads what a summary needs beyond the digest: the
// start of the project's instruction files, from its device when it is
// online, and what its latest sessions answered.
func (s *Server) digestSummaryPrompt(ctx context.Context, service *workspacedigest.Service, record store.WorkspaceDigestRecord, language string) (string, error) {
	digest := record.Digest
	input := workspacedigest.SummaryInput{Digest: digest, Language: language, Requests: record.History, Files: record.Files}
	if workspace, err := s.store.GetWorkspace(ctx, digest.WorkspaceID); err == nil && s.hub.HasConnection(workspace.DeviceID) {
		input.Instructions = s.readInstructionFiles(ctx, workspace)
		if record.NeedsIntro() && len(input.Instructions) > 0 {
			if err := service.SetIntro(ctx, digest.WorkspaceID, record.FilesRev, input.Instructions[0].Content); err != nil {
				return "", err
			}
			input.Digest.Intro = workspacedigest.FirstParagraph(input.Instructions[0].Content)
		}
	}
	for _, recent := range digest.RecentSessions {
		brief := workspacedigest.WorkBrief{Title: recent.Title, Status: recent.Status}
		if session, err := s.store.GetAgentSessionSummary(ctx, recent.ID); err == nil {
			brief.Answer = session.Response
		}
		input.Work = append(input.Work, brief)
	}
	return workspacedigest.SummaryPrompt(input)
}

// readInstructionFiles reads the start of the workspace's AGENTS.md /
// README from its device, at most DigestSourceBytes together, without
// secrets and connection details (redacted before it is cut, so none is
// cut short of its pattern).
func (s *Server) readInstructionFiles(ctx context.Context, workspace store.WorkspaceProjection) []workspacedigest.InstructionExcerpt {
	files, err := s.store.ListWorkspaceFiles(ctx, workspace.ID)
	if err != nil || !s.hub.HasConnection(workspace.DeviceID) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, digestFileReadTimeout)
	defer cancel()
	excerpts := []workspacedigest.InstructionExcerpt{}
	budget := personalagent.DigestSourceBytes
	for _, path := range workspacedigest.InstructionFiles(files) {
		if budget <= 0 || len(excerpts) == 2 {
			break
		}
		read, err := s.hub.ReadWorkspaceFile(ctx, workspace, path)
		if err != nil || strings.TrimSpace(read.Content) == "" {
			continue
		}
		content := redact.Text(textcut.Prefix(read.Content, 2*budget))
		content = textcut.Prefix(content, budget)
		budget -= len(content)
		excerpts = append(excerpts, workspacedigest.InstructionExcerpt{Path: path, Content: content})
	}
	return excerpts
}

// finishDigestSummary takes a summary session's end: a valid answer is the
// project's summary now, anything else keeps the previous one.
func (s *Server) finishDigestSummary(ctx context.Context, session store.AgentSession) {
	record, refused, err := s.workspaceDigests().Complete(ctx, session.ID, session.Status == "completed", session.Response)
	switch {
	case errors.Is(err, workspacedigest.ErrNotSummarySession):
	case err != nil:
		log.Printf("finish summary session %s: %v", session.ID, err)
	case refused != nil:
		log.Printf("summary of %s kept its previous version: %v", record.Digest.WorkspaceID, refused)
	}
	if record.Digest.WorkspaceID != "" {
		s.queueAssistantProjectFiles(record.Digest.WorkspaceID)
	}
	if err == nil {
		// A first summary waiting for this one to end starts now.
		s.hub.work.Go(func() { s.runDigestSummaries(s.hub.work.ctx, 0) })
	}
}
