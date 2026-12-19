package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (c *daemonConnection) handleEnvelope(ctx context.Context, envelope wsEnvelope) error {
	deviceID, _ := c.registrationSnapshot()
	// Pieces (reply_chunk) and the envelope they assemble are each recorded.
	if c.hub != nil {
		c.hub.wire.Envelope("in", deviceID, envelope.Type, envelope.ID, envelope.Error, envelope.Payload)
	}
	if deviceID == "" && envelope.Type != wsHelloType {
		return errors.New("daemon websocket requires hello before other messages")
	}
	if deviceID != "" && envelope.Type == wsHelloType {
		return errors.New("daemon websocket is already registered")
	}
	if err := c.authorizeTarget(ctx, envelope); err != nil {
		return err
	}
	if envelope.Type == wsReplyChunkType {
		whole, complete, err := c.handleEnvelopePiece(envelope)
		if err != nil || !complete {
			return err
		}
		return c.handleEnvelope(ctx, whole)
	}
	c.traffic.add("logical", envelope.Type, len(envelope.Payload))
	handle, ok := inboundHandlers[envelope.Type]
	if !ok {
		return errors.New("unknown websocket message type: " + envelope.Type)
	}
	return handle(c, ctx, envelope)
}

type inboundHandler func(c *daemonConnection, ctx context.Context, envelope wsEnvelope) error

// inboundHandlers handle what a device sends, by message type: what it tells
// on its own, and its answers to the server's requests.
var inboundHandlers = map[string]inboundHandler{
	wsHelloType:                       (*daemonConnection).onHello,
	wsHeartbeatType:                   (*daemonConnection).onHeartbeat,
	wsReadyForIssueType:               (*daemonConnection).onReadyForIssue,
	wsBackgroundTaskOutputChangedType: (*daemonConnection).backgroundTaskOutputChanged,
	wsIssueEnvironmentChangedType:     (*daemonConnection).issueEnvironmentChanged,
	wsResourcesReportType:             (*daemonConnection).resourcesReported,
	wsConnectorProgressType:           (*daemonConnection).onConnectorProgress,
	wsWorkspaceFoldersType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return c.workspaceFoldersChanged(envelope)
	},

	// The sessions the device runs (daemon_session_inbound.go).
	wsSessionStartedType:         (*daemonConnection).onSessionStarted,
	wsDispatchTimingType:         (*daemonConnection).onDispatchTiming,
	wsSessionEventType:           (*daemonConnection).onSessionEvent,
	wsSessionBlockedType:         (*daemonConnection).onSessionBlocked,
	wsSessionResumedType:         (*daemonConnection).onSessionResumed,
	wsSessionNativeSessionIDType: (*daemonConnection).onSessionNativeID,
	wsSessionCompleteType:        (*daemonConnection).onSessionCompleted,
	wsSessionTurnType:            (*daemonConnection).onSessionTurn,

	// The session runner and its switch (device_runner.go).
	wsExecutionRunnerType: (*daemonConnection).onExecutionRunner,

	// Answers to the server's requests.
	wsFileReadType:                     answer[wsFileReadPayload],
	wsFileWrittenType:                  answer[wsFileWrittenPayload],
	wsFileManagedType:                  answer[wsFileManagedPayload],
	wsDeviceFileReadType:               answer[wsDeviceFileRead],
	wsContextPatchedType:               answer[wsContextPatchReply],
	wsKnowledgeResultType:              answer[wsKnowledgeReply],
	wsIssueEnvironmentResultType:       answer[wsIssueEnvironmentResult],
	wsEvidenceResultType:               answer[wsEvidenceResult],
	wsWorkspaceInspectedType:           answer[wsWorkspaceInspectionResult],
	wsNativeCliInstalledType:           answer[wsNativeCliInstallResult],
	wsNativeSignInReplyType:            answer[store.NativeSignInReplyPayload],
	wsWorkerUpdateStartedType:          answer[wsWorkerUpdateStarted],
	wsExecutionRunnerReadType:          answer[wsExecutionRunnerRead],
	wsExecutionRunnerSwitchedType:      answer[wsExecutionRunnerSwitched],
	wsWorkerProxySetType:               answer[wsWorkerProxySet],
	wsProviderProxySetType:             answer[wsProviderProxySet],
	wsToolInstalledType:                answer[wsToolInstalled],
	wsToolCheckedType:                  answer[wsToolChecked],
	wsConnectorReplyType:               answer[store.ConnectorReplyPayload],
	wsExtensionReplyType:               answer[store.ExtensionReplyPayload],
	wsRepositoryRefsReadType:           answer[wsRepositoryRefs],
	wsSkillRepositoryFetchedType:       answer[wsSkillRepositoryFetched],
	wsRepositoryToolArchiveFetchedType: answer[wsRepositoryToolArchiveFetched],
	wsDiagnosticsReadyType:             answer[wsDiagnosticsReady],
	wsRepairDoneType:                   answer[wsRepairDone],
	wsNativeAccountInspectedType:       answer[wsNativeAccountInspectionResult],
	wsSubagentTranscriptReadType:       answer[wsSubagentTranscriptReadPayload],
	wsNativeHistoryReadType:            answer[wsNativeHistoryReadPayload],
	wsNativeArchiveResultType:          answer[wsNativeArchiveResultPayload],
	wsSessionPurgeResultType:           answer[wsSessionPurgeResultPayload],
	wsSessionFileReadType:              answer[wsSessionFileReadPayload],
	wsSessionFileDiffReadType:          answer[wsSessionFileDiffReadPayload],
	wsBackgroundTaskOutputReadType:     answer[wsBackgroundTaskOutputReadPayload],
	wsBackgroundTaskStoppedType:        answer[wsBackgroundTaskStoppedPayload],
	wsSessionGoalControlledType:        answer[wsSessionGoalControlledPayload],
	wsSessionUsageReadType:             answer[wsSessionUsageRead],
	wsSubagentsListedType:              answer[wsSubagentsListedPayload],
	wsDirectoriesListedType:            answer[wsDirectoriesListedPayload],
	wsWorkspaceTreeListedType:          answer[wsWorkspaceTreeListedPayload],
	wsWorkspaceArchivedType:            answer[wsWorkspaceArchivedPayload],
	wsServiceListenersListedType:       answer[wsServiceListenersListedPayload],
	wsWorkspaceForgottenType:           answer[wsWorkspaceForgottenPayload],
	wsWorkspaceRelinkedType:            answer[wsWorkspaceRelinkedPayload],
	wsMovedWorkspaceFoundType:          answer[wsMovedWorkspaceFoundPayload],
	// Moving a workspace to another device (workspace_migration_driver.go).
	wsWorkspaceMigrationProgressType:        (*daemonConnection).onWorkspaceMigrationProgress,
	wsWorkspaceMigrationScannedType:         refusable[wsWorkspaceMigrationScannedPayload],
	wsWorkspaceMigrationCheckedType:         refusable[wsWorkspaceMigrationCheckedPayload],
	wsWorkspaceMigrationTransferStartedType: refusable[wsWorkspaceMigrationTransferStartedPayload],
	wsWorkspaceMigrationVerifiedType:        refusable[wsWorkspaceMigrationVerifiedPayload],
	wsWorkspaceMigrationRescannedType:       refusable[wsWorkspaceMigrationRescannedPayload],
	wsWorkspaceMigrationActivatedType:       refusable[wsWorkspaceMigrationActivatedPayload],
	wsWorkspaceMigrationRetiredType:         refusable[wsReplyError],
	wsWorkspaceMigrationAbortedType:         refusable[wsReplyError],
	wsWorkspaceMigrationPurgedType:          refusable[wsWorkspaceMigrationPurgedPayload],
	wsResourceOperatedType:                  answer[store.ResourceOperateResult],
	wsWindowsWindowAccessResultType:         answer[store.WindowsWindowAccessResult],
	wsResourceBackendInstalledType:          answer[store.ResourceBackendInstallResult],
	wsResourceSettingsAppliedType:           answer[store.ResourceSourceSettings],
	wsAttachmentWrittenType:                 answer[wsAttachmentWrittenPayload],
	wsAttachmentChunkReadType:               answer[wsAttachmentChunkReadPayload],
	// External connections: check/remove (external_connections.go) and
	// setup (external_connection_setup.go); a refusal is in the answer.
	wsExternalConnectionCheckedType:        answer[wsExternalConnectionReply],
	wsExternalConnectionRemovedType:        answer[wsExternalConnectionReply],
	wsExternalConnectionSetupReadType:      answer[wsExternalConnectionSetupRead],
	wsExternalConnectionSetupStartedType:   answer[wsExternalConnectionSetupRunReply],
	wsExternalConnectionSetupCancelledType: answer[wsExternalConnectionSetupRunReply],
	wsAgentModelsListedType:                refusable[wsAgentModelsListedPayload],
	wsAgentProfileCheckedType:              refusable[wsAgentProfileCheckedPayload],
	wsProviderKeyReadType:                  refusable[wsProviderKeyReadPayload],
	wsResourcesRefreshedType:               refusable[wsResourcesRefreshedPayload],
	wsSessionSteeredType:                   refusable[wsSessionSteeredPayload],
	wsWorkspaceSkillCheckedOutType:         answer[wsWorkspaceSkillCheckedOut],
	wsWorkspaceSkillsRefreshedType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse[workspaceDraftReply](c, envelope, nil)
	},
	wsSkillsScannedType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsSkillsScannedPayload) error { return replyRefusal(reply.Error) })
	},
	wsSkillFileReadType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsSkillFileReadPayload) error { return replyRefusal(reply.Error) })
	},
	wsSkillContentReadType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsSkillContentReadPayload) error { return replyRefusal(reply.Error) })
	},
	wsWorkerUpdateStatusType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(status wsWorkerUpdateStatus) error {
			if deviceID, _ := c.registrationSnapshot(); deviceID != "" && c.hub.onWorkerUpdateStatus != nil {
				c.hub.onWorkerUpdateStatus(deviceID, status)
			}
			return nil
		})
	},
	wsWorkspaceReadyType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsWorkspaceReadyPayload) error {
			if err := reply.refusal(); err != nil {
				return err
			}
			if reply.Registration.Device.ID != "" {
				if err := c.syncRegistration(reply.Registration); err != nil {
					if c.askForWholeRegistration(envelope.ID, err) {
						return nil
					}
					return err
				}
				c.reply(wsEnvelope{Type: wsRegisteredType, ID: envelope.ID})
				c.hub.queueSkillPreparation(reply.Registration.Device.ID)
				c.dispatchQueued(reply.Registration.Workspace.ID)
				c.askForClaims()
			}
			return nil
		})
	},
	wsAgentProfileUpsertedType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsAgentProfileUpsertedPayload) error {
			if err := reply.refusal(); err != nil {
				return err
			}
			return c.registrationAnswered(reply.Registration)
		})
	},
	wsRuntimeSettingsUpsertedType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsAgentRuntimeSettingsUpsertedPayload) error {
			if err := reply.refusal(); err != nil {
				return err
			}
			return c.registrationAnswered(reply.Registration)
		})
	},
	wsSessionCanceledType: func(c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(reply wsSessionCanceledPayload) error {
			if err := reply.refusal(); err != nil {
				return err
			}
			c.setActiveSession(reply.SessionID, false)
			return nil
		})
	},
	wsResourceResetDoneType: func(c *daemonConnection, ctx context.Context, envelope wsEnvelope) error {
		return deliverDaemonResponse(c, envelope, func(result store.ResourceResetResult) error {
			// A confirmation whose request no longer waits still counts.
			return c.hub.leases.ResetDone(ctx, result.ResourceID, result.Generation, result.Error)
		})
	},
}

// answer hands a device's answer to the request waiting for it; one nobody
// waits for any more is dropped.
func answer[T any](c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
	return deliverDaemonResponse[T](c, envelope, nil)
}

// refusable is answer for an answer that may refuse its request: a refusal
// nobody waits for any more goes back to the device as an error.
func refusable[T deviceReply](c *daemonConnection, _ context.Context, envelope wsEnvelope) error {
	return deliverDaemonResponse(c, envelope, func(reply T) error { return reply.refusal() })
}

func (c *daemonConnection) onHello(_ context.Context, envelope wsEnvelope) error {
	var registration store.DaemonRegistration
	if err := decodeWebSocketPayload(envelope.Payload, &registration); err != nil {
		return err
	}
	if err := c.syncRegistration(registration); err != nil {
		if c.askForWholeRegistration(envelope.ID, err) {
			// Not registered yet: the device sends its hello again in full.
			return nil
		}
		return err
	}
	c.applyServedWorkspaces(registration)
	// A worker that connects again may have restarted: lists read from it
	// before may name subagents that ended with its old processes.
	c.hub.subagents.invalidateAll()
	c.reply(wsEnvelope{Type: wsRegisteredType, ID: envelope.ID})
	deviceID := registration.Device.ID
	// The claim and queued-session passes are under way before the hello's
	// own work (onDeviceConnected) starts. A daemon serves several
	// workspaces; hello names only one of them.
	c.askForClaims()
	c.dispatchQueued("")
	// Devices that connect together (all of them, after a restart) start
	// their non-urgent follow-up work in turns (afterConnectSpread).
	c.hub.connectSpread.begin(deviceID, time.Now())
	if c.hub.onDeviceConnected != nil {
		c.hub.work.Go(func() { c.hub.onDeviceConnected(c.lifetime, deviceID) })
	}
	c.hub.work.Go(c.recoverOrphanedAgentSessions)
	c.hub.afterConnectSpread(c.lifetime, deviceID, func() {
		c.hub.work.Go(func() { c.hub.reconcileNativeArchives(deviceID) })
		c.hub.work.Go(func() { c.hub.reconcileSessionPurges(deviceID) })
	})
	return nil
}

// askForWholeRegistration answers a registration that left out sections
// the server does not have with registration_needed; false for any other
// error.
func (c *daemonConnection) askForWholeRegistration(id string, err error) bool {
	var needed *registrationNeededError
	if !errors.As(err, &needed) {
		return false
	}
	c.reply(registrationNeededEnvelope(id, needed.sections))
	return true
}

func (c *daemonConnection) onHeartbeat(_ context.Context, envelope wsEnvelope) error {
	c.noteHeartbeat(envelope.Payload)
	c.reply(wsEnvelope{Type: wsAckType, ID: envelope.ID})
	return nil
}

func (c *daemonConnection) onReadyForIssue(_ context.Context, envelope wsEnvelope) error {
	c.reply(wsEnvelope{Type: wsAckType, ID: envelope.ID})
	c.askForClaims()
	return nil
}

// errForeignTarget refuses a message about an issue, run or session that
// belongs to another device.
var errForeignTarget = errors.New("message targets work of another device")

// authorizeTarget keeps a device's messages to its own issues, runs and
// sessions. Only package tests produce a daemon actor without a device id.
func (c *daemonConnection) authorizeTarget(ctx context.Context, envelope wsEnvelope) error {
	deviceID := c.actor.DeviceID
	if deviceID == "" {
		return nil
	}
	var probe struct {
		SessionID string `json:"sessionId"`
		InputID   string `json:"inputId"`
		Event     struct {
			SessionID string `json:"sessionId"`
		} `json:"event"`
	}
	switch envelope.Type {
	case wsSessionSteeredType, wsSessionCanceledType, wsSessionStartedType, wsSessionEventType,
		wsSessionBlockedType, wsSessionResumedType, wsSessionNativeSessionIDType, wsSessionCompleteType,
		wsSessionTurnType:
	default:
		return nil
	}
	if err := json.Unmarshal(envelope.Payload, &probe); err != nil {
		return err
	}
	sessionID := probe.SessionID
	if envelope.Type == wsSessionEventType {
		sessionID = probe.Event.SessionID
	}
	if c.targets.confirmed(sessionID, time.Now()) {
		return nil
	}
	// Only the session's device is needed: a whole session read costs its
	// archive lookups too.
	owner, err := c.hub.store.AgentSessionDeviceID(ctx, sessionID)
	if err != nil {
		return fmt.Errorf("authorize session %q input %q from device %q: %w", sessionID, probe.InputID, deviceID, err)
	}
	if owner != deviceID {
		return fmt.Errorf("%w: session %q input %q belongs to %q, actor %q", errForeignTarget, sessionID, probe.InputID, owner, deviceID)
	}
	c.targets.confirm(sessionID, time.Now())
	return nil
}

// targetConfirmation is how long a session the device was just confirmed
// to run stays confirmed. A running turn streams many events a second and
// a reconnecting device replays its outbox, each one checked against the
// store (DEV-399: the read pool's busiest callers after a restart). A
// session handed to another device within it may still take the old
// device's events for that moment, as one already in flight would.
const targetConfirmation = 2 * time.Second

// confirmedTargets are the sessions a connection's device was confirmed to
// run, until when.
type confirmedTargets struct {
	mu    sync.Mutex
	until map[string]time.Time
}

func (t *confirmedTargets) confirmed(sessionID string, now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return now.Before(t.until[sessionID])
}

func (t *confirmedTargets) confirm(sessionID string, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.until == nil {
		t.until = map[string]time.Time{}
	}
	for id, until := range t.until {
		if !now.Before(until) {
			delete(t.until, id)
		}
	}
	t.until[sessionID] = now.Add(targetConfirmation)
}

// sessionLifecycleTypes are the session messages a worker keeps until the
// server acknowledges them (its reliable session outbox).
var sessionLifecycleTypes = map[string]bool{
	wsSessionStartedType: true, wsSessionEventType: true, wsSessionBlockedType: true,
	wsSessionResumedType: true, wsSessionNativeSessionIDType: true, wsSessionCompleteType: true,
	wsSessionTurnType: true,
}

// refusedForGood reports a session message refused for a reason no retry
// changes: its session does not exist (any more), no longer takes it, or
// belongs to another device. Other failures (the store) may pass.
func refusedForGood(messageType string, err error) bool {
	return sessionLifecycleTypes[messageType] &&
		(errors.Is(err, errForeignTarget) || errors.Is(err, store.ErrNotFound))
}
