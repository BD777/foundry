package httpapi

import (
	"context"
	"log"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A session another session created keeps its turn until its background work
// settles, so that its creator is told of a result and not of a start. Its
// agent has answered long before: a watch that never ends would keep it
// working in everyone's eyes, and messages for its next turn waiting
// (DEV-433). AgentSession.BackgroundWaitSince tells the two apart.

// backgroundWaitReactions records when a turn starts and stops only waiting,
// tells its viewers, and sends it the messages that waited for the answer.
type backgroundWaitReactions struct{ s *Server }

func (r backgroundWaitReactions) SessionEventRecorded(ctx context.Context, event store.AgentSessionEvent) {
	switch {
	case event.Label == store.ProcessLabelWaitingBackgroundTasks:
		r.s.setBackgroundWait(ctx, event.SessionID, event.At)
	case store.ContinuesTurnLabels[event.Label]:
		r.s.setBackgroundWait(ctx, event.SessionID, "")
	}
}

func (s *Server) setBackgroundWait(ctx context.Context, sessionID, since string) {
	session, changed, err := s.store.SetSessionBackgroundWait(ctx, sessionID, since)
	if err != nil {
		log.Printf("session %s: record its background wait: %v", sessionID, err)
		return
	}
	if !changed {
		return
	}
	s.hub.sessions.Changed(ctx, sessions.Configured, session)
	if since == "" {
		return
	}
	s.sessionService.WakeInbox()
	if hasChatQueue(session) {
		s.kickAnsweredTurn(session.WorkspaceID, session.ID)
	}
}

// kickAnsweredTurn gives a turn that answered and only waits for background
// work the chat's next message, whenever it was to be sent: the agent reads
// it at once. It ends the wait, so the message after it waits for the next
// answer. One the device refuses stays queued as for any running turn.
func (s *Server) kickAnsweredTurn(workspaceID, chatID string) {
	s.chatQueueKicks.Go(func() {
		ctx := context.Background()
		session, found, active, err := s.store.ChatQueueSession(ctx, workspaceID, chatID)
		if err != nil || !found || !active || session.BackgroundWaitSince == "" {
			return
		}
		queue, err := s.store.ChatQueue(ctx, workspaceID, chatID)
		if err != nil {
			return
		}
		next, waits := nextChatQueueItem(queue)
		if !waits || s.startsNextTurn(next, session) {
			return
		}
		sent, err := s.steerChatQueueItem(ctx, workspaceID, chatID, next.ID, store.DeliveryInterrupt)
		if err != nil {
			log.Printf("chat message %s waits for the turn: %v", next.ID, err)
			return
		}
		s.chats.queueChanged(sent)
	})
}

// RecoverBackgroundWaits records the waits nothing recorded: they began under
// an older server, or as this one stopped.
func (s *Server) RecoverBackgroundWaits(ctx context.Context) {
	waits, err := s.store.UnrecordedBackgroundWaits(ctx)
	if err != nil {
		log.Printf("recover background waits: %v", err)
		return
	}
	for sessionID, since := range waits {
		s.setBackgroundWait(ctx, sessionID, since)
	}
}
