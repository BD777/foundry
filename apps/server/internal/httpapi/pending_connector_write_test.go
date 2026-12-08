package httpapi

import (
	"context"
	"encoding/json"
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
