package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
	"github.com/google/uuid"
)

// Pending items (DEV-079) are what waits for the person in their sessions,
// found in what the sessions already record: questions an Agent asked, an
// Issue's question, a turn that failed, and a permission its runtime refused. Nothing here asks an Agent anything or changes what it is told; no
// model reads anything.

// pendingReactions finds items as sessions and Issues record them, and
// resolves them when the person answers or a later turn makes them moot.
type pendingReactions struct{ s *Server }

// Limits on the words an item keeps: enough to decide without opening the
// chat, never a whole transcript.
const (
	pendingExcerptLimit = 2000
	pendingContextLimit = 1200
	pendingTitleLimit   = 200
	// pendingResolvedWindow is how long resolved items stay listed.
	pendingResolvedWindow = 7 * 24 * time.Hour
)

// pendingSession is the session an event or change belongs to, when items
// are kept for it: a chat the person started, or a helper the person's
// assistant handed work to (docs/assistant-orchestration.md §h). Issue
// executions report through their Issue; utility, verification and other
// Agent-started sessions answer to whoever started them.
func (s *Server) pendingSession(ctx context.Context, sessionID string) (store.AgentSession, bool) {
	session, err := s.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil {
		return store.AgentSession{}, false
	}
	return session, s.pendingKept(ctx, session)
}

// pendingKept reports whether items are kept for session: a chat the person
// started, or a helper its assistant answers for.
func (s *Server) pendingKept(ctx context.Context, session store.AgentSession) bool {
	if session.Private {
		return false
	}
	if pendingChat(session) {
		return true
	}
	if session.ArchivedAt != "" || session.IssueID != "" || session.Source != store.SessionSourceAgent {
		return false
	}
	return s.assistant.ResponsibleFor(ctx, session).Party == assistant.ResponsibleAssistant
}

// pendingAnswers reports whether an input to session answers what it showed
// before: a message from the person, or, for a helper, from the assistant
// conversation that started it; never a timer.
func pendingAnswers(session store.AgentSession, sentBySessionID string) bool {
	return sentBySessionID == "" || (session.ParentSessionID != "" && sentBySessionID == session.ParentSessionID)
}

// pendingChannelPersonMessage reports whether a queued channel turn carries
// the person's own words. A batch with no origin is a direct message and
// counts as before. In a channel batch only a message with
// "sender is the person: yes" that Foundry did not write itself answers.
func pendingChannelPersonMessage(origin *store.MessageChannelOrigin) bool {
	if origin == nil {
		return true
	}
	for _, message := range origin.Messages {
		if message.Sender.IsSelf && !message.Sender.IsOwnWrite {
			return true
		}
	}
	return false
}

// answerTextOf is the answer a message delivers: the answers in a question's
// reply envelope (what the answer card and an assistant's answer send), or the
// message itself.
func answerTextOf(message string) string {
	text := strings.TrimSpace(message)
	open := strings.Index(text, agentQuestionReplyOpen)
	if open < 0 {
		return text
	}
	body := text[open+len(agentQuestionReplyOpen):]
	if end := strings.Index(body, agentQuestionReplyClose); end >= 0 {
		body = body[:end]
	}
	var entries []struct {
		Answer string `json:"answer"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(body)), &entries); err != nil {
		return text
	}
	answers := make([]string, 0, len(entries))
	for _, entry := range entries {
		if answer := strings.TrimSpace(entry.Answer); answer != "" {
			answers = append(answers, answer)
		}
	}
	return strings.Join(answers, "\n")
}

// itemAnswer is the answer an answer envelope gives one question item.
type itemAnswer struct {
	itemID string
	index  int
	text   string
}

// answersByItem is what each question item an answer envelope names is
// answered with: its entries' answers, in order. named is false for a message
// without a reply envelope (a plain steer), which answers the session's items.
func answersByItem(message string) (answers []itemAnswer, named bool) {
	text := strings.TrimSpace(message)
	open := strings.Index(text, agentQuestionReplyOpen)
	if open < 0 {
		return nil, false
	}
	body := text[open+len(agentQuestionReplyOpen):]
	if end := strings.Index(body, agentQuestionReplyClose); end >= 0 {
		body = body[:end]
	}
	var entries []struct {
		QuestionItemID string `json:"questionItemId"`
		Answer         string `json:"answer"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(body)), &entries); err != nil {
		return nil, true
	}
	for _, entry := range entries {
		itemID, index, ok := replyItemTarget(entry.QuestionItemID)
		answer := strings.TrimSpace(entry.Answer)
		if !ok || answer == "" {
			continue
		}
		answers = append(answers, itemAnswer{itemID: itemID, index: index, text: answer})
	}
	return answers, true
}

// replyItemTarget decodes the call ID and question index of an envelope entry.
func replyItemTarget(questionItemID string) (string, int, bool) {
	var target []json.RawMessage
	if json.Unmarshal([]byte(questionItemID), &target) != nil || len(target) != 3 {
		return "", 0, false
	}
	var itemID string
	var index *int
	if json.Unmarshal(target[1], &itemID) != nil || itemID == "" ||
		json.Unmarshal(target[2], &index) != nil || index == nil || *index < 0 {
		return "", 0, false
	}
	return itemID, *index, true
}

// pendingAnswerable are the sources an answer to a session settles.
var pendingAnswerable = []string{store.PendingSourceQuestion, store.PendingSourceTurnFailed, store.PendingSourceNeedsHands, store.PendingSourceHelperStuck}

// pendingSettledByNextMessage are the sources the person's next plain message
// in an assistant's conversation settles: everything answerable but its questions.
var pendingSettledByNextMessage = []string{store.PendingSourceTurnFailed, store.PendingSourceNeedsHands, store.PendingSourceHelperStuck}

// pendingChat is a chat the person started and holds: not a session another
// session started (orchestration, scheduled work), which reports to it.
func pendingChat(session store.AgentSession) bool {
	return !session.Private && session.CreatedByUserID != "" && session.Role == "" && session.ParentSessionID == "" &&
		(session.Source == "" || session.Source == store.SessionSourceChat) && session.ArchivedAt == ""
}

func (r pendingReactions) SessionEventRecorded(ctx context.Context, event store.AgentSessionEvent) {
	if event.Label == store.EventLabelSteeredIntoTurn {
		if event.Metadata != nil && isAssistantQuestionAnswer(event.Metadata.InputSource) {
			return
		}
		// The person (or a helper's assistant) steered a running turn: what
		// it showed before is answered.
		session, kept := r.s.pendingSession(ctx, event.SessionID)
		sender := ""
		if event.Metadata != nil {
			sender = event.Metadata.SentBySessionID
		}
		if kept && pendingAnswers(session, sender) {
			r.answeredBy(ctx, session, sender, event.At, event.Detail)
		}
		return
	}
	if !pendingCandidateEvent(event) {
		return
	}
	session, kept := r.s.pendingSession(ctx, event.SessionID)
	if !kept {
		return
	}
	responsible := r.s.assistant.ResponsibleFor(ctx, session)
	handler, assistantID := responsible.Handler()
	holdsTurn := responsible.Party == assistant.ResponsiblePerson
	for _, item := range pendingItemsFromEvent(event, holdsTurn) {
		item.UserID, item.WorkspaceID, item.SessionID = session.CreatedByUserID, session.WorkspaceID, session.ID
		item.Handler, item.AssistantID = handler, assistantID
		if item.Source == store.PendingSourceQuestion {
			prose, err := r.s.store.NativeQuestionContext(ctx, event.SessionID, event.ID)
			if err != nil {
				log.Printf("read native question context for %s: %v", event.ID, err)
			}
			item.Context = prose
		}
		if _, _, err := r.s.recordPendingItem(ctx, item); err != nil {
			log.Printf("record pending item of %s: %v", event.ID, err)
		}
	}
}

func (r pendingReactions) SessionChanged(ctx context.Context, change sessions.Change, session store.AgentSession) {
	if !r.s.pendingKept(ctx, session) {
		return
	}
	switch change {
	case sessions.Queued:
		// A new message from the person (a helper's: also from the assistant
		// that started it; never a timer) answers what it showed before. A
		// channel turn only counts when it carries the person's own words:
		// an echo of the assistant's write, or another person's message,
		// answers nothing.
		input := session.Input
		if input.ID == "" || !pendingAnswers(session, input.SentBySessionID) || input.TimerFire != nil ||
			!pendingChannelPersonMessage(input.ChannelOrigin) || isAssistantQuestionAnswer(input.InputSource) {
			return
		}
		before := input.At
		if before == "" {
			before = formatPendingTime(time.Now())
		}
		r.answeredBy(ctx, session, input.SentBySessionID, before, input.Prompt)
	case sessions.Completed:
		// A stuck helper's turn ended, however; a stopped session waits for
		// nothing.
		r.resolve(ctx, store.PendingResolution{SessionID: session.ID, State: store.PendingSuperseded, Sources: []string{store.PendingSourceHelperStuck}})
		if session.Status == "canceled" {
			r.resolve(ctx, store.PendingResolution{SessionID: session.ID, State: store.PendingSuperseded})
			return
		}
		// A question that held the turn stays open after its turn ends: the
		// person may answer it later, and the answer is the chat's next
		// message. Their next message in the chat closes it.
		// A turn that completed makes an earlier failure moot.
		if session.Status == "completed" {
			r.closePreviousTurnFailures(ctx, session)
		}
	}
}

// answeredBy settles what a message to session answers, sent at at by
// sender (the person, or the assistant that started a helper). A reply
// envelope (a question card's answer) answers the items it names, each with
// its own answers; the other open items stay open. A plain message answers
// the session's open items, except the questions of an assistant's own
// conversation: there the person hands over one unrelated thing after
// another, and whether a message answers a question is the assistant's
// judgement, not Foundry's. Those close on their card's answer or when the
// assistant withdraws them (needs_you resolve).
func (r pendingReactions) answeredBy(ctx context.Context, session store.AgentSession, sender, at, message string) {
	outcome, by := store.PendingOutcomePersonAnswered, store.PendingAnsweredByPerson
	acknowledgedAt := ""
	if session.ParentSessionID != "" && sender == session.ParentSessionID {
		outcome, by, acknowledgedAt = store.PendingOutcomeAssistantAnswered, store.PendingAnsweredByAssistant, at
	}
	resolution := store.PendingResolution{
		SessionID: session.ID, Before: at, State: store.PendingReplied,
		Sources: pendingAnswerable, Outcome: outcome, AcknowledgedAt: acknowledgedAt,
	}
	if answers, named := answersByItem(message); named {
		resolution.Sources = []string{store.PendingSourceQuestion}
		sets := map[string]map[int]string{}
		for _, a := range answers {
			if sets[a.itemID] == nil {
				sets[a.itemID] = map[int]string{}
			}
			sets[a.itemID][a.index] = a.text
		}
		for id, replies := range sets {
			resolution.MessageID = id
			resolution.QuestionAnswers = replies
			resolution.Answer = store.PendingAnswer{By: by}
			r.resolve(ctx, resolution)
		}
		return
	}
	if _, conversation := r.s.assistant.Conversation(ctx, session); conversation {
		resolution.Sources = pendingSettledByNextMessage
	}
	resolution.Answer = store.PendingAnswer{Text: answerTextOf(message), By: by}
	r.resolve(ctx, resolution)
}

// observeQuestionSettled closes the item of a question or approval its worker
// reports settled without an answer (timed out, declined, interrupted, its
// process ended). A question that held the person's own chat is kept open: the
// runtime stopped waiting, the person did not, and their later answer reaches
// the chat as its next message. It reports whether the event was that report,
// a receipt that is not transcript.
func (s *Server) observeQuestionSettled(ctx context.Context, event store.AgentSessionEvent) bool {
	if event.Label != store.EventLabelQuestionSettled {
		return false
	}
	messageID := strings.TrimSpace(event.Detail)
	if messageID == "" {
		return true
	}
	session, kept := s.pendingSession(ctx, event.SessionID)
	if !kept || (session.Provider != "antigravity" && s.assistant.ResponsibleFor(ctx, session).Party == assistant.ResponsiblePerson) {
		return true
	}
	pendingReactions{s}.resolve(ctx, store.PendingResolution{SessionID: event.SessionID, MessageID: messageID, State: store.PendingSuperseded, Sources: []string{store.PendingSourceQuestion}})
	return true
}

func (r pendingReactions) IssueUpdated(issue store.Issue) {
	if issue.CreatedByUserID == "" {
		return
	}
	ctx := context.Background()
	if question := issue.Question; question != nil && !pendingIssueClosed(issue.Status) {
		key := "issue:" + issue.ID + ":" + question.ID
		item := store.PendingItem{
			UserID: issue.CreatedByUserID, WorkspaceID: issue.WorkspaceID, SessionID: question.RunID, IssueID: issue.ID,
			EventID: question.ID, Source: store.PendingSourceIssueQuestion, Rule: question.Kind, Key: key,
			Title: pendingTitle(issue.Title), Excerpt: textcut.Excerpt(question.Text, pendingExcerptLimit),
			Options: question.Options,
		}
		if _, _, err := r.s.store.RecordPendingItem(ctx, item); err != nil {
			log.Printf("record pending question of %s: %v", issue.ID, err)
		}
		r.resolve(ctx, store.PendingResolution{IssueID: issue.ID, ExceptKey: key, State: store.PendingSuperseded})
		return
	}
	outcome := store.PendingOutcomePersonAnswered
	if pendingIssueClosed(issue.Status) {
		outcome = store.PendingOutcomeAutoResolved
	}
	r.resolve(ctx, store.PendingResolution{IssueID: issue.ID, State: store.PendingSuperseded, Outcome: outcome})
}

func (r pendingReactions) resolve(ctx context.Context, resolution store.PendingResolution) {
	if _, err := r.s.store.ResolvePendingItems(ctx, resolution); err != nil {
		log.Printf("resolve pending items: %v", err)
	}
}

func pendingIssueClosed(status string) bool {
	switch status {
	case "done", "closed", "canceled", "cancelled", "accepted", "rejected":
		return true
	}
	return false
}

// pendingCandidateEvent is a cheap test before anything is read: only
// these events can hold an item. A tool's output is never scanned for one.
func pendingCandidateEvent(event store.AgentSessionEvent) bool {
	if event.Message != nil && len(event.Message.Questions) > 0 {
		return true
	}
	return event.Label == store.ProcessLabelPermissionDenied
}

// pendingItemsFromEvent is what an event holds for the person, without the
// person and session it belongs to. holdsTurn says the question waits in the
// person's own chat: only then is it held by its turn. A question a helper
// raised waits for its responsible party's answer, not the turn.
func pendingItemsFromEvent(event store.AgentSessionEvent, holdsTurn bool) []store.PendingItem {
	message := event.Message
	if message != nil && len(message.Questions) > 0 {
		first := message.Questions[0]
		title := strings.TrimSpace(first.Title)
		if title == "" {
			return nil
		}
		rule := ""
		if holdsTurn && message.Delivery == "" {
			rule = store.PendingRuleHeld
		}
		return []store.PendingItem{{
			EventID: event.ID, MessageID: message.ID, Source: store.PendingSourceQuestion, Rule: rule,
			Key:   "question:" + event.SessionID + ":" + message.ID + ":0",
			Title: pendingTitle(title), Excerpt: title,
			Questions: message.Questions, Options: first.Options, Approval: first.Approval,
			Detail: approvalDetail(first), QuestionDetails: pendingQuestionDetails(first),
		}}
	}
	// A permission its runtime refused is a structured fact (the native
	// permission_denied event); a tool's output is never read for one.
	if event.Label == store.ProcessLabelPermissionDenied {
		detail := strings.TrimSpace(event.Detail)
		if detail == "" {
			return nil
		}
		return []store.PendingItem{{
			EventID: event.ID, Source: store.PendingSourceNeedsHands, Rule: "permission", Key: "hands:" + event.SessionID + ":permission",
			Title: pendingTitle(firstLine(detail)), Excerpt: textcut.Excerpt(detail, pendingExcerptLimit),
		}}
	}
	return nil
}

func pendingQuestionDetails(question store.AgentQuestion) *store.PendingQuestionDetails {
	if question.Approval {
		return nil
	}
	return &store.PendingQuestionDetails{
		Header: question.Header, Descriptions: question.Descriptions, Background: question.Detail,
		MultiSelect: question.MultiSelect, Unranked: question.Unranked,
	}
}

// approvalDetail is what an approval asks about (its command, or the changes),
// kept on the item so the list shows it after the prompt is gone.
func approvalDetail(question store.AgentQuestion) string {
	if !question.Approval {
		return ""
	}
	return textcut.Excerpt(strings.TrimSpace(question.Detail), pendingContextLimit)
}

// pendingAnswerContext is the end of the answer that asked: the paragraphs
// right before its questions, cut at a paragraph boundary.
func pendingAnswerContext(text string) string {
	text = strings.TrimSpace(text)
	if len(text) <= pendingContextLimit {
		return text
	}
	tail := text[len(text)-pendingContextLimit:]
	if cut := strings.Index(tail, "\n\n"); cut >= 0 && cut < len(tail)-1 {
		tail = tail[cut+2:]
	}
	return strings.TrimSpace(tail)
}

func pendingTitle(text string) string {
	return textcut.Excerpt(firstLine(text), pendingTitleLimit)
}

func firstLine(text string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	return strings.TrimSpace(line)
}

func formatPendingTime(value time.Time) string {
	return value.UTC().Format(time.RFC3339Nano)
}

// pendingItemView is an item as the person reads it: with the title of its
// session and the name of its workspace.
type pendingItemView struct {
	store.PendingItem
	store.PendingSessionReference
	WorkspaceName string `json:"workspaceName,omitempty"`
	AssistantName string `json:"assistantName,omitempty"`
	QuestionIndex *int   `json:"questionIndex,omitempty"`
	Assumed       bool   `json:"assumed,omitempty"`
	// MessageAt is when an unprocessed assistant message was sent: its inbox
	// entry's time, which the item (recorded later) does not carry (DEV-254).
	MessageAt string `json:"messageAt,omitempty"`
	// ItemID, ItemAssistantID and ItemText name the open item the entry is
	// stuck on (assistant.ReadPendingLinks), when its session works on one.
	ItemID          string `json:"itemId,omitempty"`
	ItemAssistantID string `json:"itemAssistantId,omitempty"`
	ItemText        string `json:"itemText,omitempty"`
	ItemWaitText    string `json:"itemWaitText,omitempty"`
	// ConversationAssistant is the assistant whose own conversation the
	// entry's session is: the page names that assistant, not the
	// conversation's title, which its first message gave it.
	ConversationAssistant *pendingAssistantView `json:"conversationAssistant,omitempty"`
	// Notice is what became of an open request's notice to the person: its
	// state, or why it has none. Absent for an item that never gets one.
	Notice *pendingNoticeView `json:"notice,omitempty"`
	// Origin is where an open item began: the person's own words that set its
	// work going (pending_origin.go).
	Origin *pendingOriginView `json:"origin,omitempty"`
}

type pendingAssistantView struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	IsDefault bool   `json:"isDefault"`
}

type pendingItemList struct {
	Items []pendingItemView `json:"items"`
	// Assistants are all of the person's assistants, for the page's filter.
	Assistants []pendingAssistantView `json:"assistants"`
	// The open counts are the person's whole inbox, whatever part of it the
	// items below are (pendingCounts).
	pendingCounts
}

// pendingCounts is what is open for the person: the requests they handle
// (Open, and BySession per chat), those their assistant handles
// (AssistantOpen), and the open notes the assistant told them, which ask for
// nothing and are not counted as requests (NoticeOpen). WithoutIssues is the
// same tally without the items that belong to an Issue: what a client that
// hides Issues shows. The list answers with them and so does
// /api/pending-items/counts, both tallied by add, so the two cannot differ.
type pendingCounts struct {
	pendingTally
	WithoutIssues pendingTally `json:"withoutIssues"`
}

type pendingTally struct {
	Open          int            `json:"open"`
	AssistantOpen int            `json:"assistantOpen"`
	NoticeOpen    int            `json:"noticeOpen"`
	BySession     map[string]int `json:"bySession"`
}

func newPendingCounts() pendingCounts {
	return pendingCounts{
		pendingTally:  pendingTally{BySession: map[string]int{}},
		WithoutIssues: pendingTally{BySession: map[string]int{}},
	}
}

func (c *pendingCounts) add(item store.PendingItem) {
	c.pendingTally.add(item)
	if item.IssueID == "" {
		c.WithoutIssues.add(item)
	}
}

func (c *pendingTally) add(item store.PendingItem) {
	switch {
	case item.State != store.PendingOpen:
	case store.PendingHandledBy(item) == store.PendingHandlerAssistant:
		c.AssistantOpen++
	case item.Source == store.PendingSourceNotice:
		c.NoticeOpen++
	default:
		c.Open++
		if item.SessionID != "" && item.Source != store.PendingSourceIssueQuestion {
			c.BySession[item.SessionID]++
		}
	}
}

// pendingEntry is an item the person may see, with its session when it has
// one.
type pendingEntry struct {
	item    store.PendingItem
	session *store.AgentSession
}

// pendingScan is the person's items as one answer reads them: the open ones
// and those resolved in the last week, after the reconcile steps that bring
// them up to what Foundry knows now. It reads the database only.
type pendingScan struct {
	open, recent []store.PendingItem
}

func (p pendingScan) listed() []store.PendingItem {
	return append(append(make([]store.PendingItem, 0, len(p.open)+len(p.recent)), p.open...), p.recent...)
}

// scanPending lists the person's items and reconciles them: a connected
// account, a device sign-in, a connector write proposal or an unprocessed
// message can change what is open with the clock or with another service
// alone, so every answer, counts included, settles them first.
func (s *Server) scanPending(ctx context.Context, user string) (pendingScan, error) {
	since := formatPendingTime(time.Now().Add(-pendingResolvedWindow))
	resolvedStates := []string{store.PendingReplied, store.PendingSuperseded, store.PendingDone, store.PendingDismissed, store.PendingAbandoned}
	read := func() (pendingScan, error) {
		open, err := s.store.ListVisibleOpenPendingItems(ctx, user)
		if err != nil {
			return pendingScan{}, errors.New("list open pending items")
		}
		recent, err := s.store.ListVisiblePendingItems(ctx, user, resolvedStates, since, 300)
		if err != nil {
			return pendingScan{}, errors.New("list recent pending items")
		}
		return pendingScan{open: open, recent: recent}, nil
	}
	scan, err := read()
	if err != nil {
		return scan, err
	}
	changed := s.reconcilePersonalPending(ctx, user, scan.listed())
	if s.reconcileInboxPending(ctx, user, inboxOpenKeys(scan.open)) {
		changed = true
	}
	if s.reconcileConnectorWritePending(ctx, user, connectorWriteOpenKeys(scan.open)) {
		changed = true
	}
	if !changed {
		return scan, nil
	}
	if scan, err = read(); err != nil {
		return scan, errors.New("refresh pending items")
	}
	return scan, nil
}

// pendingEntries are the scan's items once each whose session is still
// there and not archived. Both the list and the counts are made of them.
// Their sessions are read together: one read per item filled the read pool
// on every poll of the counts.
func (s *Server) pendingEntries(ctx context.Context, scan pendingScan) ([]pendingEntry, error) {
	listed := scan.listed()
	ids := make([]string, 0, len(listed))
	wanted := map[string]bool{}
	for _, item := range listed {
		if item.SessionID != "" && !wanted[item.SessionID] {
			wanted[item.SessionID] = true
			ids = append(ids, item.SessionID)
		}
	}
	sessions, err := s.store.GetAgentSessionSummaries(ctx, ids)
	if err != nil {
		return nil, errors.New("read pending item sessions")
	}
	seen := map[string]bool{}
	var entries []pendingEntry
	for _, item := range listed {
		if seen[item.ID] {
			continue
		}
		seen[item.ID] = true
		if item.SessionID == "" {
			entries = append(entries, pendingEntry{item: item})
			continue
		}
		session, found := sessions[item.SessionID]
		if !found || session.ArchivedAt != "" {
			continue
		}
		entries = append(entries, pendingEntry{item: item, session: &session})
	}
	return entries, nil
}

func tallyPending(entries []pendingEntry) pendingCounts {
	counts := newPendingCounts()
	for _, entry := range entries {
		counts.add(entry.item)
	}
	return counts
}

// handlePendingCounts answers only what is open, in numbers: what the shell
// shows on every page, without the items or what is resolved.
func (s *Server) handlePendingCounts(w http.ResponseWriter, r *http.Request) {
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "pending items belong to a signed-in account")
		return
	}
	scan, err := s.scanPending(r.Context(), user)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	entries, err := s.pendingEntries(r.Context(), scan)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	body, err := json.Marshal(tallyPending(entries))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "encode pending counts")
		return
	}
	writeCacheableJSON(w, r, body)
}

// pendingReadScope narrows a list to what a view shows. state=open: the
// open items, and the answered connector writes still held with their
// group's card (heldConnectorWrites), which a client shows as open;
// sessionId: of that, one chat's. Without either, the list holds the items
// resolved in the last week too.
type pendingReadScope struct {
	open      bool
	sessionID string
}

func pendingScopeOf(r *http.Request) (pendingReadScope, error) {
	scope := pendingReadScope{sessionID: r.URL.Query().Get("sessionId")}
	switch state := r.URL.Query().Get("state"); state {
	case "":
	case store.PendingOpen:
		scope.open = true
	default:
		return scope, errors.New("state can only be open")
	}
	scope.open = scope.open || scope.sessionID != ""
	return scope, nil
}

func (scope pendingReadScope) keeps(item store.PendingItem, held bool) bool {
	if !scope.open {
		return true
	}
	if item.State != store.PendingOpen && !held {
		return false
	}
	return scope.sessionID == "" || item.SessionID == scope.sessionID
}

// handleListPendingItems lists the person's open items and those resolved
// in the last week, each with the open item it is stuck on, or only the
// open ones (pendingReadScope). An item of a session since archived or
// deleted is left out.
func (s *Server) handleListPendingItems(w http.ResponseWriter, r *http.Request) {
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "pending items belong to a signed-in account")
		return
	}
	scope, err := pendingScopeOf(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx := r.Context()
	assistants, err := s.store.ListAssistants(ctx, user)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "list assistants for pending items")
		return
	}
	assistantNames := make(map[string]string, len(assistants))
	result := pendingItemList{
		Items:      []pendingItemView{},
		Assistants: make([]pendingAssistantView, 0, len(assistants)),
	}
	for _, assistant := range assistants {
		assistantNames[assistant.ID] = assistant.Name
		result.Assistants = append(result.Assistants, pendingAssistantView{
			ID: assistant.ID, Name: assistant.Name, IsDefault: assistant.IsDefault,
		})
	}
	scan, err := s.scanPending(ctx, user)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	entries, err := s.pendingEntries(ctx, scan)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	result.pendingCounts = tallyPending(entries)
	held := heldConnectorWrites(scan.listed(), time.Now())
	var shown []pendingEntry
	shownItems := make([]store.PendingItem, 0, len(entries))
	for _, entry := range entries {
		if scope.keeps(entry.item, held[entry.item.ID]) {
			shown = append(shown, entry)
			shownItems = append(shownItems, entry.item)
		}
	}
	links, err := s.assistant.ReadPendingLinks(ctx, user, shownItems)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "read the items pending items are stuck on")
		return
	}
	chatTitles := map[string]map[string]string{}
	conversations := map[string]*pendingAssistantView{}
	workspaces := map[string]string{}
	bot := s.cachedNoticeBot()
	for _, entry := range shown {
		item := entry.item
		view := pendingItemView{PendingItem: item, AssistantName: assistantNames[item.AssistantID]}
		if held[item.ID] {
			detail := *item.ConnectorWrite
			detail.GroupHeld = true
			view.ConnectorWrite = &detail
		}
		if item.Source == store.PendingSourceQuestion {
			index := item.QuestionIndex()
			view.QuestionIndex = &index
		}
		link, waitText := links.Resolve(item)
		view.ItemID, view.ItemAssistantID, view.ItemText = link.ItemID, link.AssistantID, link.Text
		view.ItemWaitText = waitText
		if found, ok := links.InboxEntry(item.ID); ok {
			view.MessageAt = found.CreatedAt
		}
		if session := entry.session; session != nil {
			if _, seen := conversations[item.SessionID]; !seen {
				conversations[item.SessionID] = nil
				if s.assistant != nil {
					if agent, ok := s.assistant.Conversation(ctx, *session); ok {
						conversations[item.SessionID] = &pendingAssistantView{ID: agent.ID, Name: agent.Name, IsDefault: agent.IsDefault}
					}
				}
			}
			titles, seen := chatTitles[session.WorkspaceID]
			if !seen {
				named, err := s.store.ListChatTitles(ctx, session.WorkspaceID)
				if err != nil {
					writeError(w, http.StatusInternalServerError, "read pending item chat titles")
					return
				}
				titles = make(map[string]string, len(named))
				for _, title := range named {
					titles[title.ChatID] = title.Title
				}
				chatTitles[session.WorkspaceID] = titles
			}
			view.SessionTitle = titles[session.ID]
			if view.SessionTitle == "" {
				view.SessionTitle = session.Title
			}
			view.SessionWorkspaceID = session.WorkspaceID
			view.Assumed = item.State == store.PendingOpen && item.Rule == store.PendingRuleHeld &&
				(session.Status == "completed" || session.Status == "failed")
			view.ConversationAssistant = conversations[item.SessionID]
			if item.State == store.PendingOpen {
				view.Origin = s.pendingOrigin(ctx, item, *session)
			}
		}
		name, seen := workspaces[item.WorkspaceID]
		if !seen {
			if workspace, err := s.store.GetWorkspace(ctx, item.WorkspaceID); err == nil {
				name = workspace.Name
			}
			workspaces[item.WorkspaceID] = name
		}
		view.WorkspaceName = name
		if view.Notice, err = s.noticeViewOf(ctx, item, bot); err != nil {
			writeError(w, http.StatusInternalServerError, "read pending item notice")
			return
		}
		result.Items = append(result.Items, view)
	}
	body, err := json.Marshal(result)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "encode pending items")
		return
	}
	writeCacheableJSON(w, r, body)
}

// handleSetPendingItemState marks one of the person's items done or
// dismissed, or opens it again.
func (s *Server) handleSetPendingItemState(w http.ResponseWriter, r *http.Request) {
	var input struct {
		State string `json:"state"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "pending items belong to a signed-in account")
		return
	}
	ctx := r.Context()
	current, err := s.store.GetPendingItem(ctx, user, r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "pending item not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "read pending item")
		return
	}
	if current.Source == store.PendingSourceItemWait {
		s.itemWaits.actions.Lock()
		defer s.itemWaits.actions.Unlock()
		current, err = s.store.GetPendingItem(ctx, user, current.ID)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		if input.State == store.PendingOpen {
			target, err := s.store.GetPersonalAgentItemOfUser(ctx, user, current.WaitItemID)
			if err != nil || !store.ItemWaitsOnPerson(target) ||
				current.Key != store.ItemWaitKey(target.ID, target.Plan) {
				writeError(w, http.StatusConflict, "the item no longer waits for this")
				return
			}
		} else if current.State != store.PendingOpen && current.State != input.State {
			writeError(w, http.StatusConflict, "this request has already been handled")
			return
		}
	}
	// An unprocessed assistant message is retried or dismissed, never
	// "done": its item may only close together with the message it stands
	// for (DEV-254).
	if current.Source == store.PendingSourceAssistantInbox {
		switch input.State {
		case store.PendingDismissed:
			if err := s.dismissInboxItem(ctx, user, current); err != nil {
				writeResult(w, nil, err)
				return
			}
		case store.PendingOpen, store.PendingDone, store.PendingAbandoned:
			writeError(w, http.StatusConflict, "an unprocessed assistant message is retried or dismissed")
			return
		}
	}
	item, err := s.store.SetPendingItemState(ctx, user, current.ID, input.State)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "pending item not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if current.State == store.PendingOpen && item.State != store.PendingOpen {
		s.tellHelperItemClosed(ctx, current, item.State)
	}
	writeJSON(w, http.StatusOK, item)
}

// personCloseReasons is what a helper waiting on a question is told when the
// person closes it by hand instead of answering: it gets no answer, and why.
var personCloseReasons = map[string]string{
	store.PendingDone:      "The person marked this done: it was settled outside this conversation.",
	store.PendingAbandoned: "The person dropped this: they no longer want it done.",
	store.PendingDismissed: "The person says this is not theirs to decide.",
}

// tellHelperItemClosed sends a helper of the person's assistant, waiting on
// the question the person just closed, the no-answer reply with the reason,
// as the person's message; without it the helper would wait for an answer
// that never comes. The person's own chats get nothing: their next message
// is the answer there.
func (s *Server) tellHelperItemClosed(ctx context.Context, item store.PendingItem, state string) {
	reason := personCloseReasons[state]
	if reason == "" || item.Source != store.PendingSourceQuestion || item.SessionID == "" {
		return
	}
	helper, err := s.store.GetAgentSessionSummary(ctx, item.SessionID)
	if err != nil {
		return
	}
	if _, ok := s.assistant.HelperOf(ctx, helper); !ok {
		return
	}
	prompt, err := s.noAnswerPrompt(ctx, helper, []store.PendingItem{item}, reason)
	if err != nil {
		log.Printf("pending item %s: no-answer reply: %v", item.ID, err)
		return
	}
	// Through the helper's inbox, as its dispatcher's messages come: it
	// waits for the device instead of holding the person's click, and a
	// repeated close (same input id) delivers nothing twice.
	sender := helper.ParentSessionID
	if sender == "" {
		sender = helper.ID
	}
	admission, err := s.store.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID:         helper.ID,
		SenderSessionID:   sender,
		InputID:           uuid.NewSHA1(personCloseSpace, []byte(item.ID+":"+state)).String(),
		Prompt:            prompt,
		RequestedDelivery: store.DeliveryBoundary,
	}, store.SessionInboxRules{Now: time.Now().UTC(), DedupWindow: sessions.InboxDedupWindow})
	if err != nil {
		log.Printf("pending item %s: tell helper %s it was closed: %v", item.ID, helper.ID, err)
		return
	}
	if !admission.Duplicate {
		s.sessionService.WakeInbox()
	}
}

// personCloseSpace names the no-answer replies sent when the person closes an
// item, so a repeated close sends nothing twice.
var personCloseSpace = uuid.MustParse("5d3c2f9e-9a41-4f3e-b8f6-2a7c1d0e6b54")
