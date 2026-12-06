package assistant

import (
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Service) timeInbox(entry store.PersonalAgentInboxEntry, point dispatchtiming.Point, bind bool) {
	source := ""
	if entry.RootID != "" && entry.RootID != entry.ID {
		source = flow.InputID(entry.RootID)
	}
	s.timing.Record(entry.UserID, dispatchtiming.Link{
		SourceInputID: source,
		InboxID:       entry.ID, InputID: entry.InputID, ItemID: entry.ItemID, SessionID: entry.SessionID,
	}, point, bind)
}

func (s *Service) timeOperation(op store.PersonalAgentOperation, point dispatchtiming.Point, bind bool) {
	s.timing.Record(op.UserID, dispatchtiming.Link{
		OperationID: op.ID, InputID: op.InputID, SourceInputID: op.SourceInputID, ItemID: op.ItemID, SessionID: op.SessionID,
	}, point, bind)
}

func timedReason(phase, reason string) dispatchtiming.Point {
	return dispatchtiming.Point{Phase: phase, Reason: reason, At: time.Now()}
}
