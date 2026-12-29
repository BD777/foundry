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
	return groupedWriteProposalIn(t, f, agent, "sess_grouped", spec)
}

func groupedWriteProposalIn(t *testing.T, f digestFixture, agent store.PersonalAgent, sessionID string, spec connectors.ConnectorConfirmationSpec) store.PersonalAgentProposal {
	t.Helper()
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := f.db.CreatePersonalAgentProposal(context.Background(), store.PersonalAgentProposal{
		UserID: f.aliceID, AssistantID: agent.ID, SessionID: sessionID, Kind: store.PersonalAgentProposalConnectorWrite,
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

func decideWriteItem(t *testing.T, f digestFixture, item store.PendingItem, allow bool) {
	t.Helper()
	body, _ := json.Marshal(map[string]bool{"allow": allow})
	request := httptest.NewRequest(http.MethodPost, "/api/pending-items/"+item.ID+"/decide", bytes.NewReader(body))
	request.SetPathValue("id", item.ID)
	request = request.WithContext(actorInContext(request.Context(), Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}))
	recorder := httptest.NewRecorder()
	f.server.handleDecidePendingItem(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("decide %s = %d %s", item.ID, recorder.Code, recorder.Body.String())
	}
}

// listedWrites reads the list as the page does and returns the connector
// by item id with the open count.
func listedWrites(t *testing.T, f digestFixture) (map[string]pendingItemView, int) {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "/api/pending-items", nil)
	request = request.WithContext(actorInContext(request.Context(), Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}))
	recorder := httptest.NewRecorder()
	f.server.handleListPendingItems(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("list = %d %s", recorder.Code, recorder.Body.String())
	}
	var list pendingItemList
	if err := json.Unmarshal(recorder.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	writes := map[string]pendingItemView{}
	for _, item := range list.Items {
		if item.Source == store.PendingSourceConnectorWrite {
			writes[item.ID] = item
		}
	}
	return writes, list.Open
}

// A write answered in one tab stays in the list with its group, with its
// outcome, so a fresh read (a reload, another tab, the phone) shows
// "1 of 3 decided"; once the group is decided it stays only for the hold
// and then leaves the open list (DEV-412).
func TestAnsweredWriteStaysInTheListWithItsGroup(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	session, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_budget", AgentID: "agent_budget", Provider: "claude", Prompt: "update the review notes", Source: "chat", CreatedByUserID: f.aliceID,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Sending takes a moment, and another client reads the list meanwhile.
	listedWhileSending := 0
	f.server.assistant.ConnectorReplay = func(context.Context, store.PersonalAgentProposal) (string, error) {
		writes, _ := listedWrites(t, f)
		listedWhileSending = len(writes)
		return "", nil
	}
	proposals := make([]store.PersonalAgentProposal, 3)
	for index, id := range []string{"1", "2", "3"} {
		proposals[index] = groupedWriteProposalIn(t, f, agent, session.ID, connectors.ConnectorConfirmationSpec{
			AccountID: "xacc_asc", AccountName: "Team key", Connector: "appstoreconnect",
			Method: "PATCH", Path: "/v1/subscriptions/" + id, Replay: true, Group: "review-notes",
			Purpose: "Subscription " + id + ": update the review note",
		})
		f.server.connectorProposalCreated(proposals[index])
	}
	writes, open := listedWrites(t, f)
	if len(writes) != 3 || open != 3 {
		t.Fatalf("before an answer: %d writes, open %d", len(writes), open)
	}

	// Tab A answers one write; a fresh read still lists all three.
	decideWriteItem(t, f, pendingItemOfProposal(t, f, proposals[1].ID), true)
	writes, open = listedWrites(t, f)
	if len(writes) != 3 || open != 2 || listedWhileSending != 3 {
		t.Fatalf("after one answer: %d writes, open %d, %d while it was sent; want 3, 2 and 3", len(writes), open, listedWhileSending)
	}
	answered := writes[pendingItemOfProposal(t, f, proposals[1].ID).ID]
	if answered.State != store.PendingDone || answered.Answer != store.PersonalAgentProposalApplied || answered.ConnectorWrite == nil || !answered.ConnectorWrite.GroupHeld {
		t.Fatalf("the answered write = %s %q held=%v, want done applied held", answered.State, answered.Answer, answered.ConnectorWrite != nil && answered.ConnectorWrite.GroupHeld)
	}
	for _, id := range []string{proposals[0].ID, proposals[2].ID} {
		waiting := writes[pendingItemOfProposal(t, f, id).ID]
		if waiting.State != store.PendingOpen || (waiting.ConnectorWrite != nil && waiting.ConnectorWrite.GroupHeld) {
			t.Fatalf("a waiting write = %+v", waiting)
		}
	}

	// The group finishes: all three stay for the hold, none counts as open,
	// and after the hold they are plain resolved rows.
	decideWriteItem(t, f, pendingItemOfProposal(t, f, proposals[0].ID), true)
	decideWriteItem(t, f, pendingItemOfProposal(t, f, proposals[2].ID), false)
	writes, open = listedWrites(t, f)
	if open != 0 {
		t.Fatalf("a decided group still counts %d open", open)
	}
	for _, write := range writes {
		if write.State != store.PendingDone || write.ConnectorWrite == nil || !write.ConnectorWrite.GroupHeld {
			t.Fatalf("a decided group's write inside the hold = %+v", write)
		}
	}
	items, err := f.db.ListPendingItems(ctx, f.aliceID, []string{store.PendingDone}, "", 100)
	if err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(connectorWriteHold + time.Minute)
	if held := heldConnectorWrites(items, later); len(held) != 0 {
		t.Fatalf("after the hold %d writes are still held", len(held))
	}
}

func heldTestItem(id, group, state, answer, createdAt, resolvedAt string) store.PendingItem {
	return store.PendingItem{
		ID: id, Source: store.PendingSourceConnectorWrite, SessionID: "sess_1", AssistantID: "asst_1",
		State: state, Answer: answer, CreatedAt: createdAt, ResolvedAt: resolvedAt,
		ConnectorWrite: &store.PendingConnectorWriteDetail{Group: group},
	}
}

// Which answered writes a group holds (DEV-412).
func TestHeldConnectorWritesBelongToTheirOpenGroup(t *testing.T) {
	t.Parallel()
	const t0, t1, t2, t3 = "2026-12-09T10:00:00Z", "2026-12-09T10:00:05Z", "2026-12-09T10:01:00Z", "2026-12-09T10:02:00Z"
	now := func(text string) time.Time { parsed, _ := time.Parse(time.RFC3339, text); return parsed }

	// A write still waits: the ones answered after it was made are held;
	// one answered before it, a group that had finished, is not.
	items := []store.PendingItem{
		heldTestItem("early", "g", store.PendingDone, "applied", "2026-12-09T09:00:00Z", "2026-12-09T09:00:30Z"),
		heldTestItem("answered", "g", store.PendingDone, "applied", t0, t2),
		heldTestItem("waiting", "g", store.PendingOpen, "", t1, ""),
		heldTestItem("other-group", "h", store.PendingDone, "applied", t0, t2),
	}
	held := heldConnectorWrites(items, now(t3))
	if !held["answered"] || held["early"] || held["other-group"] || held["waiting"] {
		t.Fatalf("held with a waiting write = %v", held)
	}

	// Nothing waits: the group's answers stay for the hold after its last one.
	items = []store.PendingItem{
		heldTestItem("a", "g", store.PendingDone, "applied", t0, t1),
		heldTestItem("b", "g", store.PendingDone, "declined", t0, t2),
	}
	if held := heldConnectorWrites(items, now(t2).Add(connectorWriteHold-time.Second)); !held["a"] || !held["b"] {
		t.Fatalf("inside the hold = %v", held)
	}
	if held := heldConnectorWrites(items, now(t2).Add(connectorWriteHold+time.Second)); len(held) != 0 {
		t.Fatalf("after the hold = %v", held)
	}

	// A write that was not sent is held longer, so the failure is read.
	items[1].Answer = "failed"
	if held := heldConnectorWrites(items, now(t2).Add(connectorWriteHold+time.Minute)); !held["a"] || !held["b"] {
		t.Fatalf("a failed write's group = %v", held)
	}
	if held := heldConnectorWrites(items, now(t2).Add(connectorWriteHoldFailure+time.Second)); len(held) != 0 {
		t.Fatalf("after the failure hold = %v", held)
	}

	// The assistant's answer or a write of no group is never held.
	items = []store.PendingItem{
		heldTestItem("assistant", "g", store.PendingDone, "applied", t0, t1),
		heldTestItem("waiting", "g", store.PendingOpen, "", t0, ""),
		heldTestItem("loose", "", store.PendingDone, "applied", t0, t1),
	}
	items[0].AnsweredBy = store.PendingAnsweredByAssistant
	if held := heldConnectorWrites(items, now(t2)); len(held) != 0 {
		t.Fatalf("held = %v", held)
	}
}
