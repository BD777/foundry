package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/connectors"
	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

func (h *DaemonHub) DispatchAgentSession(ctx context.Context, session store.AgentSession) error {
	if recoveredSession, recovered, err := h.reconcileAgentSession(ctx, session); err != nil {
		return err
	} else if recovered || recoveredSession.Status != "queued" {
		return nil
	} else {
		session = recoveredSession
	}
	connection := h.connectionFor(session.DeviceID)
	if connection == nil {
		return store.ErrNotFound
	}
	return connection.dispatchAgentSession(ctx, session)
}

var errItemConversationWorkerUpdate = errors.New("item conversation requires an updated worker with read-only session support")

// errPrivateSessionWorkerUpdate: the device's worker cannot keep a private
// chat private (no private_sessions); it is not run there.
var errPrivateSessionWorkerUpdate = errors.New("this device cannot run private chats: it needs Foundry's sandbox (bubblewrap on Linux, or macOS) and an up-to-date worker")

// dispatchAgentSession sends the session's input to the device once,
// whoever dispatches it. The session's dispatch lock covers the send and
// the settlement of a refused one; what it tells the session's observers
// runs after the lock is released, since their reactions may dispatch the
// same session again (CHAT-8).
func (c *daemonConnection) dispatchAgentSession(ctx context.Context, session store.AgentSession) error {
	var released sync.Once
	unlock := c.hub.dispatchLocks.Lock(session.ID)
	release := func() { released.Do(unlock) }
	defer release()
	attempt := modeladmission.SessionAttempt(session)
	// Reserve the attempt before resolving anything: concurrent dispatchers
	// (a claim and the queued-session sweep on hello) send it once.
	c.dispatchedMu.Lock()
	if sent, ok := c.dispatchedSessions[session.ID]; ok && sent == attempt.ID {
		c.dispatchedMu.Unlock()
		return nil
	}
	c.dispatchedSessions[session.ID] = attempt.ID
	if c.dispatchedAt == nil {
		c.dispatchedAt = map[string]time.Time{}
	}
	c.dispatchedAt[session.ID] = time.Now()
	c.dispatchedMu.Unlock()
	if err := c.sendAgentSession(ctx, session); err != nil {
		c.clearDispatchedSession(session.ID)
		var refusal *modeladmission.Refusal
		if errors.As(err, &refusal) && session.IssueID != "" {
			tell, settleErr := c.hub.settleAdmissionRefusal(ctx, session, refusal)
			release()
			if settleErr == nil {
				settleErr = tell()
			}
			if settleErr != nil {
				return errors.Join(err, settleErr)
			}
		}
		if !errors.Is(err, errItemConversationWorkerUpdate) {
			return err
		}
		// A queued input may reach a different worker than the one inbox
		// admission checked. Settle it so it can be retried, and keep the
		// queued sweep free to deliver other types of sessions.
		reason := "Update the worker on this computer and retry, or move the assistant to a computer that supports read-only item conversations."
		if user, lookupErr := c.hub.store.GetUser(ctx, session.CreatedByUserID); lookupErr == nil && strings.HasPrefix(strings.ToLower(user.Locale), "zh") {
			reason = "请更新这台电脑的实际执行组件后重试，或将助理迁移到支持只读事项对话的电脑。"
		}
		failed, failErr := c.hub.store.FailAgentSession(ctx, session.ID, reason)
		release()
		if failErr != nil {
			return failErr
		}
		c.hub.sessions.Changed(ctx, sessions.Completed, failed)
	}
	return nil
}

func (c *daemonConnection) sendAgentSession(ctx context.Context, session store.AgentSession) error {
	if session.Input.ExecutionBudget != nil {
		if _, err := assistant.EnsureRunControl(ctx, c.hub.store, session); err != nil {
			return err
		}
	}
	ctx = sessions.ObservePreparation(ctx, func(phase string, started time.Time) {
		c.hub.dispatchTiming.RecordInput(session.CreatedByUserID, session.Input.ID, session.ID, dispatchtiming.Elapsed(phase, started))
	})
	started := time.Now()
	spec, err := c.sessionLaunchSpec(ctx, session)
	if err != nil {
		return err
	}
	dispatchID := session.DispatchID
	if dispatchID == "" {
		dispatchID = session.Input.ID
	}
	spec.DispatchTiming = c.hub.dispatchTiming.BindDevice(session.CreatedByUserID, session.Input.ID, session.ID, dispatchID, session.DeviceID, dispatchtiming.Elapsed("device.payload", started))
	endEncode := sessions.StartPreparation(ctx, "prep.payload_encode")
	payload, err := json.Marshal(spec)
	endEncode()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Reserve the send only after preparation. A cancelled preparation must
	// not turn a retryable input into one awaiting a native receipt.
	allowed, err := c.hub.store.AuthorizePersonalAgentDispatch(ctx, session.ID, session.Input.ID)
	if err != nil {
		return err
	}
	if !allowed {
		return nil
	}
	allowed, err = c.reserveModelAdmission(ctx, session, spec.Profile)
	if err != nil || !allowed {
		return err
	}
	if spec.DispatchTiming {
		c.hub.dispatchTiming.Record(session.CreatedByUserID, dispatchtiming.Link{InputID: session.Input.ID, SessionID: session.ID, DispatchID: dispatchID}, dispatchtiming.Mark("device.queue"), false)
	}
	if !c.queue(wsEnvelope{Type: wsRunSessionType, Payload: payload}) {
		c.hub.releaseModelAdmission(context.WithoutCancel(ctx), session, true)
		return store.ErrNotFound
	}
	return nil
}

// sessionLaunchSpec is everything the device needs to run the session's
// input: the server profile and credential, skills, the Issue it works on,
// a session token and the external accounts it may act as.
func (c *daemonConnection) sessionLaunchSpec(ctx context.Context, session store.AgentSession) (wsRunSessionPayload, error) {
	var assistantRun assistant.Run
	var isAssistant bool
	var assistantConversation wsAssistantConversation
	if c.hub.assistantRun != nil {
		var err error
		endInstructions := sessions.StartPreparation(ctx, "prep.assistant_instructions")
		assistantRun, isAssistant, err = c.hub.assistantRun(ctx, session)
		endInstructions()
		if err != nil {
			return wsRunSessionPayload{}, fmt.Errorf("prepare the assistant's instructions: %w", err)
		}
		if isAssistant && assistantRun.ItemConversation {
			if !c.hasCapability(store.DaemonCapabilityReadOnlyAssistantItemSessions) {
				return wsRunSessionPayload{}, errItemConversationWorkerUpdate
			}
			assistantConversation = wsAssistantItemConversation
		}
	}
	if session.Private && !c.hasCapability(store.DaemonCapabilityPrivateSessions) {
		return wsRunSessionPayload{}, errPrivateSessionWorkerUpdate
	}
	if session.Private && c.hub.privateSessions.Purging(session.ID) {
		return wsRunSessionPayload{}, errSessionPurging
	}
	if session.Provider == "antigravity" && session.ForkNativeSessionID != "" && !c.hasCapability(store.DaemonCapabilityAntigravityFork) {
		conversation, err := c.hub.store.AgentSessionConversation(ctx, session.ID)
		if err != nil {
			return wsRunSessionPayload{}, fmt.Errorf("read the conversation to fork: %w", err)
		}
		session.ForkNativeSessionID, session.Input.ImportedContext = "", conversation
	}
	endProfile := sessions.StartPreparation(ctx, "prep.profile_account")
	if err := c.hub.store.BindNativeAccount(ctx, session); err != nil {
		endProfile()
		return wsRunSessionPayload{}, err
	}
	profile, err := c.hub.serverProfileForSession(ctx, session)
	if err != nil {
		endProfile()
		return wsRunSessionPayload{}, fmt.Errorf("resolve server profile: %w", err)
	}
	var credential string
	if profile != nil {
		credential, err = c.hub.serverProfileCredential(ctx, profile.ID)
	} else {
		credential, err = c.hub.dispatchCredential(ctx, session)
	}
	endProfile()
	if err != nil {
		return wsRunSessionPayload{}, fmt.Errorf("resolve server credential: %w", err)
	}
	endConnectors := sessions.StartPreparation(ctx, "prep.connectors")
	connectorUses := c.hub.sessionConnectors(ctx, session, c.actor)
	endConnectors()
	endSkills := sessions.StartPreparation(ctx, "prep.skills")
	defer endSkills()
	// Resolve the workspace's skill selection to current latest revisions. An
	// empty slice is authoritative: the runtime exposes no skills at all.
	// A bundle that ships a CLI gives the skills of the version the device's
	// CLI is (docs/skills.md, Bundle 版本), and the session runs that CLI.
	var toolPins []store.SessionToolPin
	kinds := connectorKinds(connectorUses.ExternalAccounts, connectorUses.DeviceConnectors)
	var deviceConnectors *connectors.DeviceHeld
	if c.hub.connectors != nil {
		deviceConnectors = c.hub.connectors.Devices
	}
	if sources, err := resolveWorkspaceSkills(ctx, c.hub.store, session.WorkspaceID); err != nil {
		return wsRunSessionPayload{}, fmt.Errorf("resolve workspace skills: %w", err)
	} else if toolBundles, err := connectorToolBundles(ctx, c.hub.store, deviceConnectors, session.DeviceID, kinds); err != nil {
		return wsRunSessionPayload{}, fmt.Errorf("resolve connector tool skills: %w", err)
	} else if deviceOwn, err := workspaceDeviceOwnSkills(ctx, c.hub.store, session.WorkspaceID, session.DeviceID, session.Provider); err != nil {
		return wsRunSessionPayload{}, fmt.Errorf("read the device's own skills: %w", err)
	} else if refs, packagePins, err := workspacePackageSkills(
		ctx, c.hub.store, c.actor.AccountID(), session.WorkspaceID, session.DeviceID,
		kinds, toolBundles, deviceOwn,
		withBuiltinSkills(sources.Refs, session.Provider),
	); err != nil {
		return wsRunSessionPayload{}, err
	} else if refs, toolPins, err = deviceSkillRefs(ctx, c.hub.store, &c.hub.bundles, refs, session.DeviceID); err != nil {
		return wsRunSessionPayload{}, fmt.Errorf("resolve the device's bundle versions: %w", err)
	} else {
		toolPins = mergeToolPins(toolPins, packagePins)
		session.SkillRefs = refs
	}
	endSkills()
	defer sessions.StartPreparation(ctx, "prep.payload_assembly")()
	session.QuestionsTo, _ = questionRouting(c.hub.responsibleFor(ctx, session))
	if session.Source != store.SessionSourceVerification && !store.IsPromptOnlySessionSource(session.Source) {
		drafts, err := c.hub.store.WorkspaceDrafts(ctx, session.WorkspaceID, session.WorkspaceID)
		if err != nil {
			return wsRunSessionPayload{}, err
		}
		session.WorkspaceDraftSkills = drafts.Enabled
	}
	var (
		issue         *store.Issue
		userFiles     string
		clarification *store.ClarificationTurn
	)
	if session.Role == store.AgentSessionRoleIssueClarification {
		turn, err := c.hub.store.ClarificationTurn(ctx, session.IssueID)
		if err != nil {
			return wsRunSessionPayload{}, err
		}
		clarification = &turn
	}
	if session.Role == store.AgentSessionRoleIssueExecution {
		loaded, err := c.hub.store.ExecutionIssue(ctx, session.IssueID)
		if err != nil {
			return wsRunSessionPayload{}, fmt.Errorf("load the issue to execute: %w", err)
		}
		issue = &loaded
		userFiles = issueUserFiles(loaded, c.actor)
	}
	// A session in a message channel's lineage (a helper it started) keeps
	// its workspace writable, but not the person's own files and sign-ins
	// (DEV-265). The channel's own session is already read-only.
	if userFiles == "" && session.Role != store.AgentSessionRoleIssueExecution && channelLineage(ctx, c.hub.store, session) {
		userFiles = "hidden"
	}
	// A digest summary reads its prompt only: without a token it has no
	// Foundry tools, and it acts as nobody elsewhere (workspace_digests.go).
	if session.Source == store.SessionSourceDigest {
		return wsRunSessionPayload{Session: session, Profile: profile, Credential: credential}, nil
	}
	// Mint a session token per dispatch; earlier ones stay valid. Failure does
	// not block a run (the web UI needs no token); the agent-facing surface
	// simply stays unavailable for this process until the next one. A token
	// of a session in an Issue reaches only that Issue (agentScope).
	sessionToken, tokenErr := c.hub.store.MintAgentSessionToken(ctx, session.ID)
	if tokenErr != nil {
		log.Printf("mint session token for %s: %v", session.ID, tokenErr)
		sessionToken = ""
	}
	var assistantFiles []wsSetupWorkspaceFile
	if isAssistant {
		session.Role = store.AgentSessionRolePersonalAgent
		assistantFiles = assistantSetupFiles(assistantRun.Files, c.hasCapability)
		session.Input = assistant.WithTurnContext(session.Input, assistantRun.TurnContext)
	}
	return wsRunSessionPayload{
		Session: session, Profile: profile, Credential: credential, SessionToken: sessionToken, Issue: issue,
		UserFiles: userFiles, Clarification: clarification, ExternalAccounts: connectorUses.ExternalAccounts,
		DeviceConnectors: connectorUses.DeviceConnectors, PersonalAgentFiles: assistantFiles, ToolPins: toolPins,
		AssistantConversation: assistantConversation,
	}, nil
}

// assistantSetupFiles are the run's files this worker takes, in the form the
// worker writes them. An older worker writes AGENTS.md whole, so the person's
// edits are not kept there (the editor says so). Computer files go only to a
// worker that declares assistant_computer_files (DEV-338): an older one refuses
// their path and its runs would not start, while the same files still reach
// the device through the workspace digests Foundry writes there.
func assistantSetupFiles(files []personalagent.WorkspaceFile, hasCapability func(string) bool) []wsSetupWorkspaceFile {
	var out []wsSetupWorkspaceFile
	for _, file := range files {
		if isComputerFile(file.Path) && !hasCapability(store.DaemonCapabilityAssistantComputerFiles) {
			continue
		}
		switch {
		case !file.ManagedBlock:
			out = append(out, wsSetupWorkspaceFile{Path: file.Path, Content: file.Content})
		case hasCapability(store.DaemonCapabilityAssistantInstructionsBlock):
			out = append(out, wsSetupWorkspaceFile{Path: file.Path, Content: file.Content, ManagedBlock: true, Seed: file.Seed})
		default:
			out = append(out, wsSetupWorkspaceFile{Path: file.Path, Content: file.Whole})
		}
	}
	return out
}

// isComputerFile reports whether a run file is one of the assistant's
// computer files, which only a Worker declaring assistant_computer_files takes.
func isComputerFile(path string) bool {
	return strings.HasPrefix(path, workspacedigest.ComputerFilesDir+"/")
}

// sessionDispatched reports that this input of the session was already sent.
func (c *daemonConnection) sessionDispatched(sessionID string, attemptID string) bool {
	c.dispatchedMu.Lock()
	defer c.dispatchedMu.Unlock()
	sent, ok := c.dispatchedSessions[sessionID]
	return ok && sent == attemptID
}

func (c *daemonConnection) clearDispatchedSession(sessionID string) {
	c.dispatchedMu.Lock()
	delete(c.dispatchedSessions, sessionID)
	delete(c.dispatchedAt, sessionID)
	c.dispatchedMu.Unlock()
}

// unstartedResendAfter is how long an input sent on a live connection may
// stay queued before it is sent on that connection again. A Worker that
// lost its execution host's acknowledgement (outcome unknown) neither
// started it nor said so, and the input waited until the device happened
// to reconnect (DEV-399, 2026-12-09: an hour). The Worker and its host
// drop a repeat of an input they already hold, so a resend is safe.
var unstartedResendAfter = 3 * time.Minute

// ResendUnstarted sends each live connection's long-unstarted inputs again
// (resendUnstarted).
func (h *DaemonHub) ResendUnstarted(ctx context.Context, now time.Time) {
	h.mu.Lock()
	connections := make([]*daemonConnection, 0, len(h.connections))
	for _, connection := range h.connections {
		connections = append(connections, connection)
	}
	h.mu.Unlock()
	for _, connection := range connections {
		connection.resendUnstarted(ctx, now)
	}
}

// resendUnstarted sends again the inputs this connection sent at least
// unstartedResendAfter ago that are still queued under the same attempt
// and that the device does not claim, through the queued-session sweep
// (dispatchQueuedAgentSessions) so they go out in order with its checks.
// Inputs that started or moved on are forgotten.
func (c *daemonConnection) resendUnstarted(ctx context.Context, now time.Time) {
	deviceID, _ := c.registrationSnapshot()
	if deviceID == "" {
		return
	}
	type sent struct {
		attempt string
		at      time.Time
	}
	due := map[string]sent{}
	c.dispatchedMu.Lock()
	for sessionID, at := range c.dispatchedAt {
		if now.Sub(at) >= unstartedResendAfter {
			due[sessionID] = sent{attempt: c.dispatchedSessions[sessionID], at: at}
		}
	}
	c.dispatchedMu.Unlock()
	workspaces := map[string]bool{}
	for sessionID, input := range due {
		session, err := c.hub.store.GetAgentSessionSummary(ctx, sessionID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			continue
		}
		waiting := err == nil && session.Status == "queued" && session.DeviceID == deviceID &&
			modeladmission.SessionAttempt(session).ID == input.attempt && !c.hub.HasActiveSession(deviceID, sessionID)
		// Forget it only if no dispatcher sent it again meanwhile.
		c.dispatchedMu.Lock()
		current := c.dispatchedAt[sessionID]
		if current.Equal(input.at) && c.dispatchedSessions[sessionID] == input.attempt {
			delete(c.dispatchedSessions, sessionID)
			delete(c.dispatchedAt, sessionID)
		} else {
			waiting = false
		}
		c.dispatchedMu.Unlock()
		if waiting {
			log.Printf("unstarted resend: device=%s session=%s input=%s age=%s: sent on this connection, still not started; sending it again",
				deviceID, sessionID, session.Input.ID, now.Sub(input.at).Round(time.Second))
			workspaces[session.WorkspaceID] = true
		}
	}
	for workspaceID := range workspaces {
		c.dispatchQueuedAgentSessions(workspaceID)
	}
}

// channelLineage reports whether session came from a message channel,
// directly or through a session it started (DEV-265), by the same bounded
// parent walk permission uses.
func channelLineage(ctx context.Context, st interface {
	GetAgentSessionSummary(context.Context, string) (store.AgentSession, error)
}, session store.AgentSession) bool {
	current := session
	for range 8 {
		if current.Input.ChannelOrigin != nil {
			return true
		}
		if current.ParentSessionID == "" {
			return false
		}
		parent, err := st.GetAgentSessionSummary(ctx, current.ParentSessionID)
		if err != nil {
			return false
		}
		current = parent
	}
	return false
}

// issueUserFiles decides whether an Issue may use the device owner's own
// files and credentials: only when the device owner started it.
func issueUserFiles(issue store.Issue, device Actor) string {
	if owner := device.AccountID(); owner != "" && issue.CreatedByUserID == owner {
		return "readable"
	}
	return "hidden"
}

// unsettledSessions lists this device's queued, running and blocked sessions
// in one workspace, or in all of its workspaces when workspaceID is empty.
func (c *daemonConnection) unsettledSessions(workspaceID string) ([]store.AgentSession, error) {
	if workspaceID == "" {
		return c.unsettledSessionsIn(nil)
	}
	return c.unsettledSessionsIn(map[string]bool{workspaceID: true})
}

// unsettledSessionsIn is unsettledSessions of several workspaces (nil: all
// of them), in one read.
func (c *daemonConnection) unsettledSessionsIn(workspaceIDs map[string]bool) ([]store.AgentSession, error) {
	deviceID, _ := c.registrationSnapshot()
	onDevice, err := c.hub.store.UnsettledAgentSessionsOnDevice(context.Background(), deviceID)
	if err != nil {
		return nil, err
	}
	unsettled := onDevice[:0]
	for _, session := range onDevice {
		if session.DeviceID == deviceID && store.IsActiveSessionStatus(session.Status) &&
			(workspaceIDs == nil || workspaceIDs[session.WorkspaceID]) {
			unsettled = append(unsettled, session)
		}
	}
	return unsettled, nil
}

// dispatchQueuedAgentSessions sends the device its queued sessions in one
// workspace, or in all of them when workspaceID is empty, in the order
// their inputs were queued: work that waited for the device starts as it
// was sent, at most the device's maxConcurrentTasks at once (the worker's
// scheduler holds the rest).
func (c *daemonConnection) dispatchQueuedAgentSessions(workspaceID string) {
	if workspaceID == "" {
		c.dispatchQueuedAgentSessionsIn(nil)
		return
	}
	c.dispatchQueuedAgentSessionsIn(map[string]bool{workspaceID: true})
}

// dispatchQueuedAgentSessionsIn is dispatchQueuedAgentSessions of several
// workspaces (nil: all of them), read once: a device's registrations each
// ask for theirs, coalesced (queuedDispatch).
func (c *daemonConnection) dispatchQueuedAgentSessionsIn(workspaceIDs map[string]bool) {
	unsettled, err := c.unsettledSessionsIn(workspaceIDs)
	if err != nil {
		c.reply(wsEnvelope{Type: wsErrorType, Error: err.Error()})
		return
	}
	slices.SortStableFunc(unsettled, func(a, b store.AgentSession) int {
		queuedA, _ := sessions.QueuedSince(a)
		queuedB, _ := sessions.QueuedSince(b)
		return queuedA.Compare(queuedB)
	})
	for _, session := range unsettled {
		if session.Status != "queued" {
			continue
		}
		// One still being started is sent by its starter, after what must
		// come before its device hears of it (a digest summary's claim).
		if c.hub.awaitSessionStart != nil && c.hub.awaitSessionStart(session.ID) {
			current, err := c.hub.store.GetAgentSessionSummary(context.Background(), session.ID)
			if err != nil || current.Status != "queued" || current.Input.ID != session.Input.ID {
				continue
			}
		}
		reconciled, recovered, err := c.hub.reconcileAgentSession(context.Background(), session)
		if err != nil {
			c.reply(wsEnvelope{Type: wsErrorType, Error: err.Error()})
			return
		}
		if recovered || reconciled.Status != "queued" {
			continue
		}
		session = reconciled
		if c.sessionDispatched(session.ID, modeladmission.SessionAttempt(session).ID) {
			continue
		}
		// A workspace moving to another device keeps it queued until it
		// arrives there.
		if movingWorkspace(context.Background(), c.hub.store, session.WorkspaceID) != nil {
			continue
		}
		// The device would refuse it; fail it with the reason instead.
		if refusal := unservedWorkspace(context.Background(), c.hub.store, session.WorkspaceID); refusal != nil {
			if failed, err := c.hub.store.FailAgentSession(context.Background(), session.ID, refusal.Error()); err == nil {
				c.hub.sessions.Changed(context.Background(), sessions.Completed, failed)
			}
			continue
		}
		if err := c.dispatchAgentSession(context.Background(), session); err != nil {
			var refusal *modeladmission.Refusal
			if errors.As(err, &refusal) {
				if session.IssueID == "" {
					if failed, applied, failErr := c.hub.store.SettleAgentSessionInput(context.Background(), session.ID, session.Input.ID, "", "", refusal.Error()); failErr == nil && applied {
						c.hub.sessions.Changed(context.Background(), sessions.Completed, failed)
					}
				}
				continue
			}
			c.reply(wsEnvelope{Type: wsErrorType, Error: err.Error()})
			return
		}
	}
}

// recoverOrphanedAgentSessions runs when a daemon (re)connects, over every
// workspace of the device. An input the server still counts as running,
// which the new connection does not claim, was left by an earlier daemon
// process; only the device knows whether it finished, so the device is
// asked.
func (c *daemonConnection) recoverOrphanedAgentSessions() {
	deviceID, _ := c.registrationSnapshot()
	sessions, err := c.unsettledSessions("")
	if err != nil {
		c.reply(wsEnvelope{Type: wsErrorType, Error: err.Error()})
		return
	}
	backAt := time.Now()
	var droppedAt time.Time
	if away, _, known := c.hub.awayFor(deviceID, backAt); known {
		droppedAt = backAt.Add(-away)
	}
	for _, session := range sessions {
		if session.Status != "running" && session.Status != "blocked" {
			continue
		}
		if c.hasActiveSession(session.ID) {
			continue
		}
		payload, err := json.Marshal(wsRecoverSessionPayload{
			SessionID: session.ID, InputID: session.Input.ID, WorkspaceID: session.WorkspaceID, IssueID: session.IssueID, Role: session.Role, Source: session.Source,
		})
		if err != nil {
			continue
		}
		log.Printf("asking %s about orphaned session %s input %s", deviceID, session.ID, session.Input.ID)
		c.noteOrphanAsk(session.ID, assistant.LostTurn{DeviceID: deviceID, InputID: session.Input.ID, DroppedAt: droppedAt, BackAt: backAt})
		c.queue(wsEnvelope{Type: wsRecoverSessionType, Payload: payload})
	}
}

// noteOrphanAsk remembers that this connection asked its device about the
// session's input, for the device's answer (takeOrphanAsk).
func (c *daemonConnection) noteOrphanAsk(sessionID string, lost assistant.LostTurn) {
	c.orphanAsksMu.Lock()
	defer c.orphanAsksMu.Unlock()
	if c.orphanAsks == nil {
		c.orphanAsks = map[string]assistant.LostTurn{}
	}
	c.orphanAsks[sessionID] = lost
}

// takeOrphanAsk returns the question asked about the session's input, once,
// and whether there was one: an answer to a question this connection never
// asked (a turn's own completion) is not a recovery.
func (c *daemonConnection) takeOrphanAsk(sessionID, inputID string) (assistant.LostTurn, bool) {
	c.orphanAsksMu.Lock()
	defer c.orphanAsksMu.Unlock()
	lost, ok := c.orphanAsks[sessionID]
	if !ok || lost.InputID != inputID {
		return assistant.LostTurn{}, false
	}
	delete(c.orphanAsks, sessionID)
	return lost, true
}

// deviceLostTurn is the device's answer to recover_session that it runs no
// such turn and kept no result for it: the turn was interrupted. A recorded
// result, or a canceled turn, is not.
func deviceLostTurn(payload wsSessionCompletedPayload) bool {
	return payload.Error != "" && payload.Response == "" && !store.IsCanceledTurnFailure(payload.Error)
}
