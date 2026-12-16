package assistant

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type failingOperationStore struct {
	*sqlitestore.Store
	calls int
}

func (s *failingOperationStore) GetAssistant(context.Context, string) (store.PersonalAgent, error) {
	s.calls++
	return store.PersonalAgent{}, errors.New("operation preparation unavailable")
}

func TestOperationPreparationFailureReleasesClaim(t *testing.T) {
	t.Parallel()
	db, err := sqlitestore.OpenTestTemplate(t.TempDir()+"/foundry.db", sqlitestore.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		UserID: "alice", AssistantID: "asst_test", Text: "Read the notes", HomeWorkspaceID: "ws_notes",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"},
	})
	if err != nil {
		t.Fatal(err)
	}
	op, err := db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
		ID: "op", UserID: item.UserID, AssistantID: item.AssistantID, ItemID: item.ID, IntentRevision: item.IntentRevision,
		StepKey: "read", WorkspaceID: item.HomeWorkspaceID, SourceSessionID: "parent", InputID: "input", Prompt: "Read", RequestHash: "hash",
	})
	if err != nil {
		t.Fatal(err)
	}
	st := &failingOperationStore{Store: db}
	service := &Service{store: st}
	service.drainOperations(ctx)
	due, err := db.DuePersonalAgentOperations(ctx, time.Now().UTC().Format(time.RFC3339Nano), 20)
	if err != nil || len(due) != 1 || due[0].Status != "waiting" || due[0].LeaseUntil != "" || due[0].Reason != "dispatch_retry" {
		t.Fatalf("first failure did not release its claim: %+v, %v", due, err)
	}
	service.drainOperations(ctx)
	settled, err := db.GetPersonalAgentOperation(ctx, op.AssistantID, op.ID)
	if err != nil || settled.Status != "failed" || settled.Reason != "dispatch_unavailable" || settled.LeaseUntil != "" {
		t.Fatalf("second failure did not settle: %+v, %v", settled, err)
	}
	// The settled failure reads the assistant once more, to tell its item.
	settledCalls := st.calls
	service.drainOperations(ctx)
	if settledCalls != 3 || st.calls != settledCalls {
		t.Fatalf("calls = %d then %d, want 3 and no more attempts", settledCalls, st.calls)
	}
}
