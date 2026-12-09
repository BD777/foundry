package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/connectors"
	"github.com/foundry-dev/foundry/apps/server/internal/gateway"
	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A connector write outside the grant is a Needs you item (DEV-265), and
// answering it allows the exact recorded request once: a second answer
// replays nothing, and an expired proposal sends nothing.
func TestConnectorWriteProposalIsANeedsYouItemAndReplaysOnce(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	spec, err := json.Marshal(connectors.ConnectorConfirmationSpec{
		AccountID: "xacc_lark", AccountName: "OpenLark", Connector: "openlark",
		Text: "hello", Objects: []permission.GrantObject{{Type: "conversation", ID: "oc_other"}},
		Labels: []gateway.ObjectLabel{{Type: "conversation", ID: "oc_other", Name: "Gao Yibin"}},
		Replay: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := f.db.CreatePersonalAgentProposal(ctx, store.PersonalAgentProposal{
		UserID: f.aliceID, AssistantID: agent.ID, Kind: store.PersonalAgentProposalConnectorWrite,
		WorkspaceID: agent.WorkspaceID, Spec: spec, Summary: "A write outside the grant",
		ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !f.server.reconcileConnectorWritePending(ctx, f.aliceID, map[string]bool{}) {
		t.Fatal("the proposal has no pending item")
	}
	items, err := f.db.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	var found *store.PendingItem
	for index := range items {
		if items[index].Source == store.PendingSourceConnectorWrite {
			found = &items[index]
		}
	}
	if found == nil || found.Key != connectorWritePendingKey(proposal.ID) || found.ConnectorWrite == nil ||
		found.ConnectorWrite.ProposalID != proposal.ID || found.ConnectorWrite.AccountName != "OpenLark" ||
		found.ConnectorWrite.Text != "hello" || found.ConnectorWrite.TargetID != "oc_other" ||
		found.ConnectorWrite.TargetName != "Gao Yibin" || found.ConnectorWrite.Action != "message" {
		t.Fatalf("the connector write's item = %+v", found)
	}

	calls := 0
	f.server.assistant.ConnectorReplay = func(context.Context, store.PersonalAgentProposal) (string, error) {
		calls++
		return "message id om_1", nil
	}
	answered, err := f.server.assistant.DecideProposal(ctx, agent, proposal.ID, true, store.PersonalAgentViaWeb)
	if err != nil || answered.Status != store.PersonalAgentProposalApplied || calls != 1 {
		t.Fatalf("allow = %+v (%v), replays %d", answered, err, calls)
	}
	if _, err := f.server.assistant.DecideProposal(ctx, agent, proposal.ID, true, store.PersonalAgentViaWeb); err == nil {
		t.Fatal("a second answer was accepted")
	}
	if calls != 1 {
		t.Fatalf("a second answer replayed: %d", calls)
	}

	// The proposal settled: the next read closes its item.
	if !f.server.reconcileConnectorWritePending(ctx, f.aliceID, map[string]bool{found.Key: true}) {
		t.Fatal("the settled proposal's item stayed open")
	}

	expired, err := f.db.CreatePersonalAgentProposal(ctx, store.PersonalAgentProposal{
		UserID: f.aliceID, AssistantID: agent.ID, Kind: store.PersonalAgentProposalConnectorWrite,
		WorkspaceID: agent.WorkspaceID, Spec: spec, Summary: "Expired",
		ExpiresAt: time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.assistant.DecideProposal(ctx, agent, expired.ID, true, store.PersonalAgentViaWeb); err == nil {
		t.Fatal("an expired proposal was accepted")
	}
	if calls != 1 {
		t.Fatalf("an expired proposal replayed: %d", calls)
	}
}

// A non-message write names its operation and shows what it would send; the
// card never makes it guess from a raw body (DEV-265).
func TestGenericConnectorWriteItemNamesTheOperationAndShowsTheBody(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	spec, err := json.Marshal(connectors.ConnectorConfirmationSpec{
		AccountID: "xacc_lark", AccountName: "OpenLark", Connector: "openlark",
		Method: "POST", Path: "/agent/v1/documents/drive/items",
		Body:      []byte(`{"title":"DEV-265 授权测试（可删）","docType":"docx"}`),
		Operation: "新建云文档", Replay: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := f.db.CreatePersonalAgentProposal(ctx, store.PersonalAgentProposal{
		UserID: f.aliceID, AssistantID: agent.ID, Kind: store.PersonalAgentProposalConnectorWrite,
		WorkspaceID: agent.WorkspaceID, Spec: spec, Summary: "Create a document",
		ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !f.server.reconcileConnectorWritePending(ctx, f.aliceID, map[string]bool{}) {
		t.Fatal("the proposal has no pending item")
	}
	items, err := f.db.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	var found *store.PendingItem
	for index := range items {
		if items[index].Key == connectorWritePendingKey(proposal.ID) {
			found = &items[index]
		}
	}
	if found == nil || found.ConnectorWrite == nil {
		t.Fatalf("the proposal's item = %+v", found)
	}
	detail := found.ConnectorWrite
	if detail.Action != "write" || detail.Operation != "新建云文档" ||
		detail.ExpiresAt != proposal.ExpiresAt ||
		len(detail.Preview) != 2 || detail.Preview[0] != "docType: docx" ||
		detail.Preview[1] != "title: DEV-265 授权测试（可删）" ||
		!strings.Contains(detail.Body, `"title": "DEV-265 授权测试（可删）"`) {
		t.Fatalf("the generic item = %+v", detail)
	}
}

// A helper's held connector write goes to its assistant (handled by it, told
// to it), and the assistant allows it only with the person's own words that
// ask for it; it declines with a reason. The assistant's own conversation's
// write stays the person's to allow.
func TestAssistantAllowsAHelpersWriteWithThePersonsWords(t *testing.T) {
	t.Parallel()
	f := newHelperFixture(t, "对账方案3.4里面有写怎么extract出明细吗？没写的话补充一下")
	ctx := context.Background()
	agent, err := f.server.store.AssistantForSession(ctx, f.conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	propose := func(sessionID string) store.PersonalAgentProposal {
		t.Helper()
		spec, err := json.Marshal(connectors.ConnectorConfirmationSpec{
			AccountID: "xacc_feishu", AccountName: "Alice", Connector: "feishu",
			Method: "DELETE", Path: "/open-apis/drive/v1/files/file_1", Risk: "delete",
		})
		if err != nil {
			t.Fatal(err)
		}
		proposal, err := f.server.store.CreatePersonalAgentProposal(ctx, store.PersonalAgentProposal{
			UserID: f.aliceID, AssistantID: agent.ID, SessionID: sessionID, Kind: store.PersonalAgentProposalConnectorWrite,
			WorkspaceID: "ws_alice", Spec: spec, Summary: "Delete a file",
			ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano),
		})
		if err != nil {
			t.Fatal(err)
		}
		f.server.connectorProposalCreated(proposal)
		return proposal
	}
	itemOf := func(proposal store.PersonalAgentProposal) store.PendingItem {
		t.Helper()
		items, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen, store.PendingDone}, "", 50)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if item.Key == connectorWritePendingKey(proposal.ID) {
				return item
			}
		}
		t.Fatalf("proposal %s has no item", proposal.ID)
		return store.PendingItem{}
	}
	call := f.caller(t, f.conversation)

	helperWrite := propose(f.helper.ID)
	item := itemOf(helperWrite)
	if item.Handler != store.PendingHandlerAssistant || item.State != store.PendingOpen {
		t.Fatalf("a helper's write is not the assistant's to handle: %+v", item)
	}
	if text, failed := call("needs_you", map[string]any{"op": "resolve", "itemId": item.ID, "answer": "Approve"}); !failed || !strings.Contains(text, "needs personQuote") {
		t.Fatalf("approve without the person's words = %v %s", failed, text)
	}
	if text, failed := call("needs_you", map[string]any{"op": "resolve", "itemId": item.ID, "answer": "Approve", "personQuote": "删掉这个文件"}); !failed || !strings.Contains(text, "personQuote is not in") {
		t.Fatalf("approve with words the person did not write = %v %s", failed, text)
	}
	reply := store.AgentSessionEvent{
		ID: "evt_short_write_reply", SessionID: f.conversation.ID, Level: "info", Label: store.EventLabelUserMessage,
		At:      time.Now().UTC().Format(time.RFC3339Nano),
		Message: &store.TranscriptMessage{ID: "msg_short_write_reply", Kind: "user", Text: "写"},
	}
	if err := f.db.AppendAgentSessionEvent(ctx, reply); err != nil {
		t.Fatal(err)
	}
	if text, failed := call("needs_you", map[string]any{"op": "resolve", "itemId": item.ID, "answer": "Approve", "personQuote": "写"}); !failed || !strings.Contains(text, "personQuote is not in") {
		t.Fatalf("the shorter relay quote changed the connector write gate: %v %s", failed, text)
	}
	if pending := itemOf(helperWrite); pending.State != store.PendingOpen {
		t.Fatalf("the proposal did not stay open after a refused approval: %+v", pending)
	}
	text, failed := call("needs_you", map[string]any{"op": "resolve", "itemId": item.ID, "answer": "Approve", "personQuote": "没写的话补充一下"})
	if failed || !strings.Contains(text, `"write": "accepted"`) {
		t.Fatalf("approve with the person's words = %v %s", failed, text)
	}
	if decided, err := f.server.store.GetPersonalAgentProposal(ctx, agent.ID, helperWrite.ID); err != nil || decided.DecidedVia != store.PersonalAgentViaAssistant {
		t.Fatalf("the write's proposal = %+v (%v)", decided, err)
	}
	if closed := itemOf(helperWrite); closed.State != store.PendingDone || closed.Outcome != store.PendingOutcomeAssistantAnswered ||
		!strings.Contains(closed.Answer, "> 没写的话补充一下") {
		t.Fatalf("the allowed write's item = %+v", closed)
	}

	declined := propose(f.helper.ID)
	if text, failed := call("needs_you", map[string]any{"op": "resolve", "itemId": itemOf(declined).ID, "reason": "只让补充 3.4，没让删文件"}); failed || !strings.Contains(text, `"write": "declined"`) {
		t.Fatalf("decline = %v %s", failed, text)
	}

	own := propose(f.conversation.ID)
	ownItem := itemOf(own)
	if ownItem.Handler != store.PendingHandlerPerson {
		t.Fatalf("the assistant's own write is not the person's: %+v", ownItem)
	}
	if text, failed := call("needs_you", map[string]any{"op": "resolve", "itemId": ownItem.ID, "answer": "Approve", "personQuote": "没写的话补充一下"}); !failed || !strings.Contains(text, "only the person allows") {
		t.Fatalf("the assistant allowing its own write = %v %s", failed, text)
	}
}

func groupedWriteProposal(t *testing.T, f digestFixture, agent store.PersonalAgent, spec connectors.ConnectorConfirmationSpec) store.PersonalAgentProposal {
	t.Helper()
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := f.db.CreatePersonalAgentProposal(context.Background(), store.PersonalAgentProposal{
		UserID: f.aliceID, AssistantID: agent.ID, SessionID: "sess_grouped", Kind: store.PersonalAgentProposalConnectorWrite,
		WorkspaceID: agent.WorkspaceID, Spec: raw, Summary: "wants a write",
		ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	return proposal
}

func pendingItemOfProposal(t *testing.T, f digestFixture, proposalID string) store.PendingItem {
	t.Helper()
	items, err := f.db.ListPendingItems(context.Background(), f.aliceID, []string{store.PendingOpen, store.PendingDone}, "", 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.Key == connectorWritePendingKey(proposalID) {
			return item
		}
	}
	t.Fatalf("no item for proposal %s", proposalID)
	return store.PendingItem{}
}

// The agent's sentence and group key reach the item, and writes of one
// purpose share a group: by the agent's key, else by the operation, else by
// the same request line over different objects (DEV-412).
func TestConnectorWriteItemCarriesThePurposeAndGroup(t *testing.T) {
	t.Parallel()
	asc := func(id string) connectors.ConnectorConfirmationSpec {
		return connectors.ConnectorConfirmationSpec{
			AccountID: "xacc_asc", AccountName: "Team key", Connector: "appstoreconnect",
			Method: "PATCH", Path: "/api/connectors/appstoreconnect/gateway/v1/subscriptions/" + id,
		}
	}
	monthly, yearly := asc("6837957460"), asc("6837957313")
	if connectorWriteGroup(monthly, false) != connectorWriteGroup(yearly, false) {
		t.Fatalf("the same change to two objects is two groups: %q, %q", connectorWriteGroup(monthly, false), connectorWriteGroup(yearly, false))
	}
	other := asc("6837957313")
	other.Method = "DELETE"
	if connectorWriteGroup(other, false) == connectorWriteGroup(yearly, false) {
		t.Fatal("a delete grouped with a patch")
	}
	keyed := monthly
	keyed.Group = "review-notes"
	if got := connectorWriteGroup(keyed, false); got != "key:review-notes" {
		t.Fatalf("the agent's key = %q", got)
	}
	named := monthly
	named.Operation = "Update a subscription"
	if got := connectorWriteGroup(named, true); got != "op:xacc_asc:Update a subscription" {
		t.Fatalf("the operation group = %q", got)
	}

	f := newDigestFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	keyed.Purpose = "Blinklet Pro monthly: update the review note"
	proposal := groupedWriteProposal(t, f, agent, keyed)
	f.server.connectorProposalCreated(proposal)
	detail := pendingItemOfProposal(t, f, proposal.ID).ConnectorWrite
	if detail == nil || detail.Purpose != keyed.Purpose || detail.Group != "key:review-notes" || detail.OperationNamed {
		t.Fatalf("the item's detail = %+v", detail)
	}
}

// Writes of one group are decided one by one: each replays on its own, a
// failed one does not stop another, a declined one sends nothing, and each
// item keeps its own outcome (DEV-412).
func TestGroupedConnectorWritesAreDecidedAndReplayedIndependently(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	proposals := make([]store.PersonalAgentProposal, 3)
	for index, id := range []string{"1", "2", "3"} {
		spec := connectors.ConnectorConfirmationSpec{
			AccountID: "xacc_asc", AccountName: "Team key", Connector: "appstoreconnect",
			Method: "PATCH", Path: "/v1/subscriptions/" + id, Replay: true, Group: "review-notes",
			Purpose: "Subscription " + id + ": update the review note",
		}
		proposals[index] = groupedWriteProposal(t, f, agent, spec)
		f.server.connectorProposalCreated(proposals[index])
	}
	var replayed []string
	f.server.assistant.ConnectorReplay = func(_ context.Context, proposal store.PersonalAgentProposal) (string, error) {
		replayed = append(replayed, proposal.ID)
		if proposal.ID == proposals[0].ID {
			return "", errors.New("the connector answered 409")
		}
		return "", nil
	}
	decide := func(proposal store.PersonalAgentProposal, allow bool) {
		t.Helper()
		item := pendingItemOfProposal(t, f, proposal.ID)
		body, _ := json.Marshal(map[string]bool{"allow": allow})
		request := httptest.NewRequest(http.MethodPost, "/api/pending-items/"+item.ID+"/decide", bytes.NewReader(body))
		request.SetPathValue("id", item.ID)
		request = request.WithContext(actorInContext(request.Context(), Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}))
		recorder := httptest.NewRecorder()
		f.server.handleDecidePendingItem(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("decide %s = %d %s", proposal.ID, recorder.Code, recorder.Body.String())
		}
	}
	decide(proposals[0], true)
	decide(proposals[1], true)
	decide(proposals[2], false)

	if len(replayed) != 2 || replayed[0] != proposals[0].ID || replayed[1] != proposals[1].ID {
		t.Fatalf("replays = %v, want the two allowed writes only", replayed)
	}
	want := []struct{ answer, reason string }{
		{store.PersonalAgentProposalFailed, "the connector answered 409"},
		{store.PersonalAgentProposalApplied, ""},
		{store.PersonalAgentProposalDeclined, ""},
	}
	for index, proposal := range proposals {
		item := pendingItemOfProposal(t, f, proposal.ID)
		if item.State != store.PendingDone || item.Answer != want[index].answer || item.AnswerReason != want[index].reason {
			t.Fatalf("write %d: state %s answer %q reason %q, want %q %q", index+1, item.State, item.Answer, item.AnswerReason, want[index].answer, want[index].reason)
		}
	}
}
