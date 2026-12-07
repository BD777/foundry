package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/google/uuid"
)

// assistantQuestionSpace names the inbox ids of answers to assistant questions.
var assistantQuestionSpace = uuid.MustParse("9b1e4c2a-7f3d-4a58-8c6e-2d5f0a7b3e19")

// needs_you ask (docs/assistant-orchestration.md §h, DEV-293): the assistant
// asks the person a question only they can answer. It does not wait: the
// question is an item in the person's list, and their answer comes back to
// the conversation that asked as a Foundry message naming the question.

type askQuestion struct {
	Header   string `json:"header"`
	Question string `json:"question"`
	Options  []struct {
		Label       string `json:"label"`
		Description string `json:"description"`
	} `json:"options"`
	MultiSelect bool  `json:"multiSelect"`
	Recommended []int `json:"recommended"`
}

func parseAskQuestions(raw json.RawMessage) ([]store.AgentQuestion, error) {
	var input []askQuestion
	if err := json.Unmarshal(raw, &input); err != nil || len(input) < 1 || len(input) > 4 {
		return nil, fmt.Errorf("ask needs questions: 1 to 4 objects with question and options, not top-level question/options")
	}
	out := make([]store.AgentQuestion, len(input))
	for i, q := range input {
		title, header := strings.TrimSpace(q.Question), strings.TrimSpace(q.Header)
		if title == "" || utf8.RuneCountInString(title) > 1000 || utf8.RuneCountInString(header) > 12 {
			return nil, fmt.Errorf("questions[%d] needs question (1–1000 characters) and an optional header (up to 12 characters)", i)
		}
		if len(q.Options) < 2 || len(q.Options) > 4 {
			return nil, fmt.Errorf("questions[%d].options needs 2 to 4 objects with label and optional description", i)
		}
		answer := store.AgentQuestion{Title: title, Header: header, MultiSelect: q.MultiSelect, Recommended: q.Recommended}
		for _, option := range q.Options {
			label, detail := strings.TrimSpace(option.Label), strings.TrimSpace(option.Description)
			if label == "" || utf8.RuneCountInString(label) > 160 || utf8.RuneCountInString(detail) > 600 || slices.Contains(answer.Options, label) {
				return nil, fmt.Errorf("questions[%d].options needs distinct labels (1–160 characters) and descriptions up to 600 characters", i)
			}
			answer.Options = append(answer.Options, label)
			answer.Descriptions = append(answer.Descriptions, detail)
		}
		if !q.MultiSelect && len(q.Recommended) > 1 {
			return nil, fmt.Errorf("questions[%d].recommended allows at most one index for single select", i)
		}
		seen := map[int]bool{}
		for _, index := range q.Recommended {
			if index < 0 || index >= len(q.Options) || seen[index] {
				return nil, fmt.Errorf("questions[%d].recommended needs distinct zero-based option indexes", i)
			}
			seen[index] = true
		}
		slices.Sort(answer.Recommended)
		out[i] = answer
	}
	return out, nil
}

func (s *Server) askNeedsYou(call mcpCall, scope assistant.Scope) (string, error) {
	ctx := call.r.Context()
	questions, err := parseAskQuestions(call.args["questions"])
	if err != nil {
		return "", &statusError{http.StatusBadRequest, err}
	}
	background := strings.TrimSpace(mcpArgString(call.args, "context"))
	itemID, helperID := strings.TrimSpace(mcpArgString(call.args, "itemId")), strings.TrimSpace(mcpArgString(call.args, "sessionId"))
	if utf8.RuneCountInString(background) > 2000 || (itemID != "" && helperID != "") {
		return "", &statusError{http.StatusBadRequest, fmt.Errorf("ask takes context up to 2000 characters and at most one of itemId or sessionId")}
	}
	session, err := s.store.GetAgentSessionSummary(ctx, scope.SessionID)
	if err != nil {
		return "", err
	}
	owner, ok := s.assistant.Conversation(ctx, session)
	if !ok || owner.ID != scope.Agent.ID {
		return "", &statusError{http.StatusForbidden, fmt.Errorf("ask is available in the assistant's own conversation")}
	}
	if itemID == "" && helperID == "" {
		itemID = scope.ItemID
	}
	workspaceID := session.WorkspaceID
	if helperID != "" {
		helper, ok := s.needsYouHelper(ctx, scope.Agent, helperID)
		if !ok {
			return "", &statusError{http.StatusForbidden, fmt.Errorf("sessionId must name a helper of this assistant")}
		}
		workspaceID = helper.WorkspaceID
	}
	if itemID != "" {
		item, err := s.store.GetPersonalAgentItem(ctx, scope.Agent.ID, itemID)
		if err != nil || item.Status != store.PersonalAgentItemOpen || item.ArchivedAt != "" {
			return "", &statusError{http.StatusNotFound, fmt.Errorf("itemId must name one of this assistant's open items")}
		}
		if item.HomeWorkspaceID != "" {
			workspaceID = item.HomeWorkspaceID
		}
	}
	data, err := json.Marshal(questions)
	if err != nil {
		return "", err
	}
	title := pendingTitle(questions[0].Title)
	item, _, err := s.recordPendingItem(ctx, store.PendingItem{
		UserID: scope.Agent.UserID, AssistantID: scope.Agent.ID, WorkspaceID: workspaceID, SessionID: session.ID,
		Source: store.PendingSourceAssistantQuestion, Key: flow.Key("assistant_question", scope.Agent.UserID, session.ID, itemID, helperID, background, string(data)),
		Title: title, Excerpt: questions[0].Title, Context: background, Questions: questions, Handler: store.PendingHandlerPerson,
		WaitItemID: itemID, AnswerSessionID: helperID,
	})
	if err != nil {
		return "", err
	}
	return encodeJSON(map[string]any{"asked": s.needsYouLineOf(ctx, item)})
}

// assistantQuestionOp is hand_over or resolve on an item the assistant asked
// itself. The person answers such an item, so hand_over has nothing to do;
// resolve withdraws the question while nobody has answered it.
func (s *Server) assistantQuestionOp(call mcpCall, scope assistant.Scope, op string, item store.PendingItem) (string, error) {
	ctx := call.r.Context()
	if item.AssistantID != scope.Agent.ID && !s.askedInConversation(ctx, scope.Agent, item) {
		return "", &statusError{http.StatusForbidden, fmt.Errorf("only the questions this assistant asked")}
	}
	if op != "resolve" {
		return "", &statusError{http.StatusBadRequest, fmt.Errorf("the person answers a question you asked: resolve it to withdraw it")}
	}
	if item.State != store.PendingOpen {
		return "", &statusError{http.StatusConflict, fmt.Errorf("item %s is %s, no longer open", item.ID, item.State)}
	}
	if mcpArgString(call.args, "answer") != "" || mcpArgString(call.args, "reason") != "" {
		return "", &statusError{http.StatusBadRequest, fmt.Errorf("a question you asked takes no answer or reason: resolve it alone to withdraw it")}
	}
	withdrawn, err := s.store.ResolvePendingItem(ctx, item.UserID, item.ID, store.PendingDone, store.PendingOutcomeWithdrawn, store.PendingAnswer{})
	if err != nil {
		return "", err
	}
	return encodeJSON(map[string]any{"withdrawn": s.needsYouLineOf(ctx, withdrawn)})
}

// askedInConversation reports whether item is a question the runtime asked
// on its card in one of agent's own conversations: the assistant asked it as
// surely as with needs_you ask, and withdraws it the same way.
func (s *Server) askedInConversation(ctx context.Context, agent store.PersonalAgent, item store.PendingItem) bool {
	if item.Source != store.PendingSourceQuestion || item.SessionID == "" {
		return false
	}
	session, err := s.store.GetAgentSessionSummary(ctx, item.SessionID)
	if err != nil {
		return false
	}
	owner, ok := s.assistant.Conversation(ctx, session)
	return ok && owner.ID == agent.ID
}

// answerAssistantQuestion gives the person's answer to the conversation that
// asked. The answer goes in as the person's own words, framed by Foundry as
// a message that names the question (personalagent.AnswerFrame). It starts a
// turn when the conversation is idle and is delivered at the next boundary when
// it runs, waiting for the device like any queued message. The inbox needs a
// sending session: the conversation itself sends it, and InputSource says it is
// the person's answer relayed by Foundry. The inbox id is fixed by the item, so
// a repeated answer delivers nothing twice. The item then closes as answered by
// the person.
func (s *Server) answerAssistantQuestion(ctx context.Context, item store.PendingItem, answer string, answers ...string) (store.PendingItem, error) {
	prompt := personalagent.AnswerFrame(item.Title, answer)
	if len(item.Questions) > 0 {
		var err error
		prompt, err = questionSetReply(item.ID, item.Questions, answers, 0)
		if err != nil {
			return store.PendingItem{}, &statusError{http.StatusBadRequest, err}
		}
		answer = strings.Join(answers, "\n")
	}
	ref := store.PersonalAgentItemRef{AssistantID: item.AssistantID, ItemID: item.WaitItemID}
	target := assistant.SignalTarget{SessionID: s.assistant.CurrentPart(ctx, item.SessionID)}
	if item.AnswerSessionID != "" {
		target.SessionID = s.assistant.CurrentPart(ctx, item.AnswerSessionID)
	}
	if ref.ItemID != "" {
		target = s.assistant.ItemSignalTarget(ctx, ref)
	}
	if target.SessionID == "" {
		err := s.queueItemSignal(ctx, target, store.SessionInboxItem{
			SenderSessionID: item.SessionID, InputID: uuid.NewSHA1(assistantQuestionSpace, []byte(item.ID)).String(),
			Prompt: prompt, RequestedDelivery: store.DeliveryBoundary,
			InputSource: personalagent.RelaySource(store.NoticeKindQuestionAnswer, item.Title, answer),
		}, "")
		if err != nil {
			return store.PendingItem{}, err
		}
		return s.store.ResolvePendingItem(ctx, item.UserID, item.ID, store.PendingDone, store.PendingOutcomePersonAnswered,
			store.PendingAnswer{Text: answer, By: store.PendingAnsweredByPerson})
	}

	admission, err := s.store.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID:         target.SessionID,
		SenderSessionID:   item.SessionID,
		InputID:           uuid.NewSHA1(assistantQuestionSpace, []byte(item.ID)).String(),
		Prompt:            prompt,
		RequestedDelivery: store.DeliveryBoundary,
		InputSource:       personalagent.RelaySource(store.NoticeKindQuestionAnswer, item.Title, answer),
	}, store.SessionInboxRules{Now: time.Now().UTC(), DedupWindow: sessions.InboxDedupWindow})
	if err != nil {
		return store.PendingItem{}, fmt.Errorf("deliver the answer to session %s: %w", item.SessionID, err)
	}
	if item.AnswerSessionID != "" && target.SessionID != item.SessionID {
		origin := s.assistant.CurrentPart(ctx, item.SessionID)
		if origin != "" && origin != target.SessionID {
			_, err := s.store.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
				SessionID: origin, SenderSessionID: origin,
				InputID:           uuid.NewSHA1(assistantQuestionSpace, []byte("notice:"+item.ID)).String(),
				Prompt:            personalagent.Notice("the person's answer was sent directly to your helper.") + "\n" + prompt,
				RequestedDelivery: store.DeliveryBoundary,
				InputSource:       personalagent.RelaySource(store.NoticeKindQuestionAnswer, item.Title, answer),
			}, store.SessionInboxRules{Now: time.Now().UTC(), DedupWindow: sessions.InboxDedupWindow})
			if err != nil {
				log.Printf("notify assistant of answer to %s: %v", item.ID, err)
			}
		}
	}
	if !admission.Duplicate || item.AnswerSessionID != "" {
		s.sessionService.WakeInbox()
	}
	return s.store.ResolvePendingItem(ctx, item.UserID, item.ID, store.PendingDone, store.PendingOutcomePersonAnswered,
		store.PendingAnswer{Text: answer, By: store.PendingAnsweredByPerson})
}

// handleAnswerPendingItem is the person's answer to one of their items, the
// one answer path (docs/assistant-orchestration.md §h). An assistant's question
// goes to its conversation; other kinds are answered in their conversation for
// now. The request key makes a repeated answer replay the first.
func (s *Server) handleAnswerPendingItem(w http.ResponseWriter, r *http.Request) {
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "pending items belong to a signed-in account")
		return
	}
	var input store.PendingItemAnswerInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	text := strings.TrimSpace(input.Text)
	if text == "" {
		writeError(w, http.StatusBadRequest, "an answer needs text")
		return
	}
	ctx := r.Context()
	id := r.PathValue("id")
	idempotent, handled := s.beginIdempotentRequest(w, r, "pending-items/answer:"+id, input, http.StatusOK)
	if handled {
		return
	}
	defer idempotent.release()
	item, err := s.store.GetPendingItem(ctx, user, id)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "pending item not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "read pending item")
		return
	}
	if item.State != store.PendingOpen {
		writeError(w, http.StatusConflict, "this item is already "+item.State)
		return
	}
	var answered store.PendingItem
	switch item.Source {
	case store.PendingSourceAssistantQuestion:
		if input.Selection != nil {
			writeError(w, http.StatusBadRequest, "selection applies only to item waits")
			return
		}
		answered, err = s.answerAssistantQuestion(ctx, item, text, input.Answers...)
	case store.PendingSourceItemWait:
		answered, err = s.answerItemWait(ctx, item, input)
		if errors.Is(err, errItemWaitSelection) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if errors.Is(err, errItemWaitGone) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
	default:
		writeError(w, http.StatusConflict, "answer this item in its conversation")
		return
	}
	if err != nil {
		var validation *statusError
		if errors.As(err, &validation) {
			writeResult(w, nil, err)
			return
		}
		log.Printf("answer pending item %s: %v", id, err)
		writeError(w, http.StatusInternalServerError, "the answer could not be delivered; try again")
		return
	}
	idempotent.record(ctx, answered)
	writeJSON(w, http.StatusOK, answered)
}

// isAssistantQuestionAnswer reports whether an input is the answer to an
// assistant question. Its turn settles nothing else: the person's own
// questions in that conversation stay open.
func isAssistantQuestionAnswer(source *store.AgentSessionInputSource) bool {
	return source != nil && source.Kind == "foundry_notice" && source.NoticeKind == store.NoticeKindQuestionAnswer
}
