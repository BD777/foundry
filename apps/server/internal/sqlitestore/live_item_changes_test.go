package sqlitestore

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// itemObserverForTest is told which items a change of item data names, as
// "items user:data place ids".
type itemObserverForTest struct{ liveObserverForTest }

func (o *itemObserverForTest) ItemDataChanged(userID string, data store.AccountData, inPlace bool, itemIDs ...string) {
	place := "moved"
	if inPlace {
		place = "in-place"
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.told = append(o.told, "items "+userID+":"+string(data)+" "+place+" "+strings.Join(itemIDs, ","))
}

// A write of one item's data names the item, so browsers showing other
// items read nothing: an answer marks it in place, an edit may move it in a
// list, an operation of it names it too.
func TestItemDataChangesNameTheirItems(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	observer := &itemObserverForTest{}
	db.ObserveLiveChanges(observer)
	ctx := context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "user_a", AssistantID: "asst_named", Text: "Answer the landlord"})
	if err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, &observer.liveObserverForTest, "added", "items user_a:assistantItems moved "+item.ID)
	if err := db.MarkPersonalAgentItemAnswer(ctx, "asst_named", item.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, &observer.liveObserverForTest, "answered", "items user_a:assistantItems in-place "+item.ID)
}
