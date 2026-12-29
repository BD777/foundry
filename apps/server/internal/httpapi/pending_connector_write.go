package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/connectors"
	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// Connector writes outside what a session was granted wait for the person
// (DEV-265). Each one is a proposal (pa_proposals) and a Needs you item
// found in it on read, as DEV-254 does for unprocessed messages: the page
// says what would be written where, and allow/decline answers the proposal.
// Allowing makes Foundry replay the recorded request itself.

var errWriteAnswered = errors.New("this write was already answered")

// connectorWritePendingKey names one proposal's item.
func connectorWritePendingKey(proposalID string) string {
	return "connector_write:" + proposalID
}

func connectorWriteOpenKeys(items []store.PendingItem) map[string]bool {
	keys := map[string]bool{}
	for _, item := range items {
		if item.Source == store.PendingSourceConnectorWrite && item.State == store.PendingOpen {
			keys[item.Key] = true
		}
	}
	return keys
}

// openConnectorWritePendingKeys reads the open connector-write items: what
// the assistant's overview reconciles against without listing the page.
func (s *Server) openConnectorWritePendingKeys(ctx context.Context, userID string) map[string]bool {
	items, err := s.store.ListPendingItems(ctx, userID, []string{store.PendingOpen}, "", 500)
	if err != nil {
		return map[string]bool{}
	}
	return connectorWriteOpenKeys(items)
}

// reconcileConnectorWritePending brings the person's connector-write items
// up to their pending proposals, and closes the items whose proposal was
// decided or expired. openKeys is the set of open item keys the caller
// listed; it must not be nil. It reports whether anything changed.
func (s *Server) reconcileConnectorWritePending(ctx context.Context, userID string, openKeys map[string]bool) bool {
	agents, err := s.store.ListAssistants(ctx, userID)
	if err != nil {
		return false
	}
	current := map[string]bool{}
	changed := false
	for _, agent := range agents {
		if agent.UserID != userID {
			continue
		}
		proposals, err := s.store.ListPersonalAgentProposals(ctx, agent.ID, []string{store.PersonalAgentProposalPending})
		if err != nil {
			continue
		}
		for _, proposal := range proposals {
			if proposal.Kind != store.PersonalAgentProposalConnectorWrite || proposal.UserID != userID {
				continue
			}
			key := connectorWritePendingKey(proposal.ID)
			current[key] = true
			item := s.connectorWritePendingItem(ctx, proposal, agent)
			if _, recorded, err := s.recordPendingItem(ctx, item); err == nil {
				changed = changed || recorded
			}
		}
	}
	for key := range openKeys {
		if current[key] {
			continue
		}
		// Its proposal left "pending" because the write is being sent now; the
		// answer closes the item with what became of it.
		if _, deciding := s.decidingWrites.Load(key); deciding {
			continue
		}
		resolved, err := s.store.ResolvePendingItems(ctx, store.PendingResolution{
			Key: key, Sources: []string{store.PendingSourceConnectorWrite},
			State: store.PendingDone, ResolutionReason: store.PendingResolutionAutoResolved,
			ResolutionDetail: "proposal_settled",
		})
		if err == nil {
			changed = changed || resolved > 0
		}
	}
	return changed
}

// connectorWritePendingItem is one pending proposal as a Needs you item:
// the account, the target object, the message's own words, and the origin.
func (s *Server) connectorWritePendingItem(ctx context.Context, proposal store.PersonalAgentProposal, agent store.PersonalAgent) store.PendingItem {
	var spec connectors.ConnectorConfirmationSpec
	_ = json.Unmarshal(proposal.Spec, &spec)
	name := strings.TrimSpace(spec.AccountName)
	if name == "" {
		name = strings.TrimSpace(spec.Connector)
	}
	operation := strings.TrimSpace(spec.Operation)
	operationNamed := operation != ""
	if operation == "" {
		operation = strings.TrimSpace(spec.Method + " " + spec.Path)
	}
	preview, bodyText := connectors.PreviewBody(spec.Body)
	action := "write"
	switch {
	case strings.Contains(spec.Path, "/reactions"):
		action = "reaction"
	case strings.TrimSpace(spec.Text) != "":
		action = "message"
	}
	detail := &store.PendingConnectorWriteDetail{
		ProposalID:     proposal.ID,
		Action:         action,
		Operation:      operation,
		ExpiresAt:      proposal.ExpiresAt,
		OperationNamed: operationNamed,
		Purpose:        spec.Purpose,
		Group:          connectorWriteGroup(spec, operationNamed),
		AccountName:    name,
		Text:           textcut.Excerpt(spec.Text, pendingExcerptLimit),
		Preview:        preview,
		Body:           bodyText,
	}
	if len(spec.Objects) > 0 {
		detail.TargetType, detail.TargetID = spec.Objects[0].Type, spec.Objects[0].ID
		for _, label := range spec.Labels {
			if label.Type == detail.TargetType && label.ID == detail.TargetID {
				detail.TargetName = strings.TrimSpace(label.Name)
				break
			}
		}
	}
	workspaceID := proposal.WorkspaceID
	handler := store.PendingHandlerPerson
	if session, err := s.store.GetAgentSessionSummary(ctx, proposal.SessionID); err == nil {
		if session.WorkspaceID != "" {
			workspaceID = session.WorkspaceID
		}
		detail.FromHelper = session.ParentSessionID != ""
		if s.assistantAllowsConnectorWrites(ctx, agent, session) {
			handler = store.PendingHandlerAssistant
		}
		if origin := session.Input.ChannelOrigin; origin != nil {
			detail.ChannelName = origin.ChannelName
			detail.ConversationKind = string(origin.Conversation.Kind)
			detail.ConversationName = origin.Conversation.Name
		}
	}
	key := connectorWritePendingKey(proposal.ID)
	return store.PendingItem{
		UserID: proposal.UserID, AssistantID: agent.ID, WorkspaceID: workspaceID,
		SessionID: proposal.SessionID, Source: store.PendingSourceConnectorWrite,
		Key: key, EventID: key, Title: name,
		Excerpt:        textcut.Excerpt(spec.Text, pendingExcerptLimit),
		Handler:        handler,
		ConnectorWrite: detail,
	}
}

// connectorWriteGroup is the key that puts writes of one session made for
// one purpose on one card: the key the session gave them, else the
// connector's own operation name, else the request line with its identifier
// segments (those that hold a digit) folded, so the same change to several
// objects groups. The page adds the session.
func connectorWriteGroup(spec connectors.ConnectorConfirmationSpec, operationNamed bool) string {
	if spec.Group != "" {
		return "key:" + spec.Group
	}
	if operationNamed {
		return "op:" + spec.AccountID + ":" + strings.TrimSpace(spec.Operation)
	}
	segments := strings.Split(spec.Path, "/")
	for index, segment := range segments {
		if strings.ContainsAny(segment, "0123456789") {
			segments[index] = "{id}"
		}
	}
	return "req:" + spec.AccountID + ":" + strings.ToUpper(spec.Method) + " " + strings.Join(segments, "/")
}

// How long the writes of a group that was decided stay on its card in the
// list once none is left to decide (the outcomes are read in that time), and
// how far back from its last answer a group's decided writes belong to it.
const (
	connectorWriteHold        = 30 * time.Second
	connectorWriteHoldFailure = 5 * time.Minute
	connectorWriteHoldSpan    = 10 * time.Minute
)

// heldConnectorWrites names the answered writes the list shows with their
// group (DEV-412): the ones the person answered while another write of the
// group, made before the answer, was still waiting; and, once none waits,
// the group's answered writes for connectorWriteHold after its last answer
// (connectorWriteHoldFailure when one was not sent). Every client reading the
// list then sees the same "1 of 3 decided", and a decided group leaves the
// open list by itself.
func heldConnectorWrites(items []store.PendingItem, now time.Time) map[string]bool {
	type group struct{ open, decided []store.PendingItem }
	groups := map[string]*group{}
	for _, item := range items {
		if item.Source != store.PendingSourceConnectorWrite || item.ConnectorWrite == nil || item.ConnectorWrite.Group == "" ||
			store.PendingHandledBy(item) != store.PendingHandlerPerson {
			continue
		}
		key := item.SessionID + "\x00" + item.AssistantID + "\x00" + item.ConnectorWrite.Group
		g := groups[key]
		if g == nil {
			g = &group{}
			groups[key] = g
		}
		switch {
		case item.State == store.PendingOpen:
			g.open = append(g.open, item)
		case item.State == store.PendingDone && item.AnsweredBy != store.PendingAnsweredByAssistant && connectorWriteDecided(item):
			g.decided = append(g.decided, item)
		}
	}
	at := func(text string) time.Time {
		parsed, _ := time.Parse(time.RFC3339Nano, text)
		return parsed
	}
	held := map[string]bool{}
	for _, g := range groups {
		if len(g.decided) == 0 {
			continue
		}
		var latest time.Time
		for _, item := range g.decided {
			latest = maxTime(latest, at(item.ResolvedAt))
		}
		if len(g.open) > 0 {
			for _, item := range g.decided {
				answered := at(item.ResolvedAt)
				for _, waiting := range g.open {
					if !at(waiting.CreatedAt).After(answered) {
						held[item.ID] = true
						break
					}
				}
			}
			continue
		}
		linger, failed := connectorWriteHold, false
		for _, item := range g.decided {
			if at(item.ResolvedAt).After(latest.Add(-connectorWriteHoldSpan)) && item.Answer == store.PersonalAgentProposalFailed {
				failed = true
			}
		}
		if failed {
			linger = connectorWriteHoldFailure
		}
		if !now.Before(latest.Add(linger)) {
			continue
		}
		for _, item := range g.decided {
			if at(item.ResolvedAt).After(latest.Add(-connectorWriteHoldSpan)) {
				held[item.ID] = true
			}
		}
	}
	return held
}

// connectorWriteDecided reports whether the item was closed by the person's
// answer to its write, which records the proposal's outcome as its answer.
func connectorWriteDecided(item store.PendingItem) bool {
	switch item.Answer {
	case store.PersonalAgentProposalApplied, store.PersonalAgentProposalFailed,
		store.PersonalAgentProposalDeclined, store.PersonalAgentProposalAccepted:
		return true
	}
	return false
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// assistantAllowsConnectorWrites reports whether a write session holds goes
// to agent first (docs/assistant-orchestration.md §h): session is a helper
// agent handed work to, outside any message channel. The assistant allows
// it only with the person's own words asking for it (needs_you resolve);
// a channel's writes stay the person's (DEV-265).
func (s *Server) assistantAllowsConnectorWrites(ctx context.Context, agent store.PersonalAgent, session store.AgentSession) bool {
	responsible := s.assistant.ResponsibleFor(ctx, session)
	if responsible.Party != assistant.ResponsibleAssistant || responsible.Assistant.ID != agent.ID {
		return false
	}
	access, err := permission.Resolve(ctx, s.store, session)
	return err == nil && access.Channel == nil
}

// connectorProposalCreated records a new connector write's item at once,
// so its handler (the person, or the assistant for its helper) hears of it
// without waiting for someone to open Needs you.
func (s *Server) connectorProposalCreated(proposal store.PersonalAgentProposal) {
	s.assistant.ProposalCreated(proposal)
	if proposal.Kind != store.PersonalAgentProposalConnectorWrite {
		return
	}
	ctx := context.Background()
	agent, err := s.store.GetAssistant(ctx, proposal.AssistantID)
	if err != nil || agent.UserID != proposal.UserID {
		return
	}
	if _, _, err := s.recordPendingItem(ctx, s.connectorWritePendingItem(ctx, proposal, agent)); err != nil {
		log.Printf("record connector write %s: %v", proposal.ID, err)
	}
}

// resolveConnectorWrite is needs_you resolve on a connector write of one of
// the assistant's helpers. answer "Approve" with personQuote (the person's
// own words in this conversation asking for the write, checked with
// the standard quote grounding rules) allows it; reason declines it. Without the
// person's words the assistant hands it over instead.
func (s *Server) resolveConnectorWrite(call mcpCall, scope assistant.Scope, item store.PendingItem) (string, error) {
	ctx := call.r.Context()
	if item.State != store.PendingOpen {
		return "", &statusError{http.StatusConflict, fmt.Errorf("item %s is %s, no longer open", item.ID, item.State)}
	}
	if item.ConnectorWrite == nil || item.ConnectorWrite.ProposalID == "" || item.AssistantID != scope.Agent.ID {
		return "", &statusError{http.StatusForbidden, fmt.Errorf("only items of your own helpers: the person handles the others in their list")}
	}
	session, err := s.store.GetAgentSessionSummary(ctx, item.SessionID)
	if err != nil || !s.assistantAllowsConnectorWrites(ctx, scope.Agent, session) {
		return "", &statusError{http.StatusForbidden, fmt.Errorf("only the person allows this write: it is not from one of your helpers outside a message channel; hand it over")}
	}
	if s.channelSessionOfAssistant(ctx, scope.Agent, scope.SessionID) {
		return "", &statusError{http.StatusForbidden, fmt.Errorf("a connector write is allowed from your own conversation, not from a message channel's")}
	}
	answer := strings.TrimSpace(mcpArgString(call.args, "answer"))
	reason := strings.TrimSpace(mcpArgString(call.args, "reason"))
	var allow bool
	var closedWith string
	switch {
	case answer != "" && reason != "":
		return "", &statusError{http.StatusBadRequest, fmt.Errorf("resolve takes an answer or a reason, not both")}
	case reason != "":
		if utf8.RuneCountInString(reason) > needsYouNoteLimit {
			return "", &statusError{http.StatusBadRequest, fmt.Errorf("reason must be 1 to %d characters", needsYouNoteLimit)}
		}
		closedWith = reason
	case strings.EqualFold(answer, "approve"):
		fact, err := s.personQuoteFact(ctx, call.actor, call.args, false)
		if err != nil {
			return "", err
		}
		if fact == "" {
			return "", &statusError{http.StatusBadRequest, fmt.Errorf("allowing a connector write needs personQuote: the person's own words in this conversation that ask for it; without them hand it over")}
		}
		allow, closedWith = true, withPersonQuoteFact(answer, fact)
	default:
		return "", &statusError{http.StatusBadRequest, fmt.Errorf("a connector write is resolved with answer \"Approve\" and personQuote, which allows it, or with reason, which declines it")}
	}
	if _, deciding := s.decidingWrites.LoadOrStore(item.Key, true); deciding {
		return "", &statusError{http.StatusConflict, errWriteAnswered}
	}
	defer s.decidingWrites.Delete(item.Key)
	proposal, err := s.assistant.DecideProposal(ctx, scope.Agent, item.ConnectorWrite.ProposalID, allow, store.PersonalAgentViaAssistant)
	if err != nil {
		return "", err
	}
	closed, err := s.store.ResolvePendingItem(ctx, scope.Agent.UserID, item.ID, store.PendingDone, store.PendingOutcomeAssistantAnswered,
		store.PendingAnswer{Text: closedWith, By: store.PendingAnsweredByAssistant})
	if err != nil {
		return "", err
	}
	return encodeJSON(map[string]any{"resolved": []needsYouLine{s.needsYouLineOf(ctx, closed)}, "write": proposal.Status})
}

// handleDecidePendingItem answers one connector-write item: allow sends the
// recorded request through Foundry, decline sends nothing. The proposal's
// pending->accepted transition is the once-only guard.
func (s *Server) handleDecidePendingItem(w http.ResponseWriter, r *http.Request) {
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "pending items belong to a signed-in account")
		return
	}
	var input struct {
		Allow *bool `json:"allow"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	if input.Allow == nil {
		writeError(w, http.StatusBadRequest, "an answer says allow true or false")
		return
	}
	ctx := r.Context()
	item, err := s.store.GetPendingItem(ctx, user, r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "pending item not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "read pending item")
		return
	}
	if item.Source != store.PendingSourceConnectorWrite || item.ConnectorWrite == nil || item.ConnectorWrite.ProposalID == "" {
		writeError(w, http.StatusConflict, "only a connector write is allowed or refused here")
		return
	}
	if item.State != store.PendingOpen {
		writeError(w, http.StatusConflict, errWriteAnswered.Error())
		return
	}
	agent, err := s.store.GetAssistant(ctx, item.AssistantID)
	if err != nil || agent.UserID != user {
		writeError(w, http.StatusNotFound, "the assistant this write belongs to was not found")
		return
	}
	if _, deciding := s.decidingWrites.LoadOrStore(item.Key, true); deciding {
		writeError(w, http.StatusConflict, errWriteAnswered.Error())
		return
	}
	defer s.decidingWrites.Delete(item.Key)
	proposal, err := s.assistant.DecideProposal(ctx, agent, item.ConnectorWrite.ProposalID, *input.Allow, store.PersonalAgentViaWeb)
	if err != nil {
		writeResult(w, proposal, err)
		return
	}
	// What became of the write stays on its item: allowed and sent, not sent
	// with the reason, or declined. Each write of a group has its own.
	result := store.PendingAnswer{Text: proposal.Status, Reason: proposal.Error}
	if _, err := s.store.ResolvePendingItem(ctx, user, item.ID, store.PendingDone, store.PendingOutcomePersonAnswered, result); err != nil {
		writeError(w, http.StatusInternalServerError, "the write was answered, but its item could not be closed")
		return
	}
	writeJSON(w, http.StatusOK, proposal)
}
