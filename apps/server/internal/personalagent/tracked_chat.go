package personalagent

import (
	"fmt"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const TrackedChatNotice = "tracked_chat"

// TrackedChatSignal keeps the same factual input for both tracking entry points.
func TrackedChatSignal(session store.AgentSession, note, kind string) store.PersonalAgentItemSignal {
	return store.PersonalAgentItemSignal{
		ID: uuid.NewString(), SenderSessionID: store.PersonalAgentItemSignalSystemSender,
		Prompt: Notice(fmt.Sprintf("%s\nChat: %s\nStatus: %s\nTurn: %s",
			note, session.ID, session.Status, session.Input.ID)),
		Delivery: store.DeliveryTurnEnd,
		Source:   &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: TrackedChatNotice, SessionID: session.ID, Status: session.Status, Notices: []store.AgentSessionNotice{{Kind: kind, SessionID: session.ID, WorkspaceID: session.WorkspaceID, Title: session.Title}}},
	}
}
