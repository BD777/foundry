package httpapi

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// An item that waits on the person (store.ItemWaitsOnPerson) is a request in
// their Needs you, as the session keeping the item wrote it with update_list.
// Foundry reads only the plan's structured fields, never its words: an item
// begins waiting, its entry opens (with its notice and a needs_you_opened
// event); it stops waiting or closes, the entry closes; the person answers,
// the answer goes where the item's signals go and the item's timeline records
// their words. Whether to ask, and what the answer means, is the Agent's.

// itemWaitDelay lets an item change commit before its waits are read again.
const itemWaitDelay = time.Second

// itemWaitSweepInterval is how often every person's item waits are
// reconciled in the background. Each item change reconciles its person's
// waits itemWaitDelay later; the sweep repairs a change whose reconcile was
// lost (the Server stopped within itemWaitDelay of it, or the reconcile
// failed), so no read of Needs you writes (DEV-399, CHAT-11).
const itemWaitSweepInterval = 5 * time.Minute

// itemWaitAnswerSpace names the inbox ids of answers to item waits.
var itemWaitAnswerSpace = uuid.MustParse("5d2f9a61-0c4b-4e7a-b3f8-61a9c2e47d05")

// errItemWaitGone refuses an answer to an item that no longer waits for it.
var errItemWaitGone = errors.New("the item no longer waits on the person for this")

// errItemAttentionGone refuses a reply to an attention entry whose item closed
// or that was already handled.
var errItemAttentionGone = errors.New("the item no longer needs this attention")

// errItemConversationUnsupported refuses an answer no session can take now
// because the assistant's computer cannot start the item's own conversation.
var errItemConversationUnsupported = &statusError{http.StatusConflict, errors.New("no conversation follows this item, and the assistant's computer cannot start one: its Worker cannot run read-only sessions (on Linux, bubblewrap is missing or user namespaces are disabled). Install bubblewrap there (sudo apt install -y bubblewrap) or update its Worker, then reply again")}

var errItemWaitSelection = errors.New("the answer does not match the choices for this item wait")

// itemWaitWatch gathers the assistants whose items changed, so each is
// reconciled once after itemWaitDelay, with the items that closed meanwhile.
type itemWaitWatch struct {
	mu      sync.Mutex
	pending map[string]map[string]bool
	actions sync.Mutex
}

// itemChangedForWaits notes an item change. The store calls it inside the
// change's transaction, so it only takes note; the reconcile runs after.
func (s *Server) itemChangedForWaits(change store.PersonalAgentItemChange) {
	w := &s.itemWaits
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.pending == nil {
		w.pending = map[string]map[string]bool{}
	}
	closed, scheduled := w.pending[change.AssistantID]
	if !scheduled {
		closed = map[string]bool{}
		w.pending[change.AssistantID] = closed
	}
	if change.Closed {
		closed[change.ItemID] = true
	}
	if scheduled {
		return
	}
	assistantID := change.AssistantID
	time.AfterFunc(itemWaitDelay, func() {
		w.mu.Lock()
		closedItems := slices.Sorted(maps.Keys(w.pending[assistantID]))
		delete(w.pending, assistantID)
		w.mu.Unlock()
		ctx := context.Background()
		agent, err := s.store.GetAssistant(ctx, assistantID)
		if err != nil {
			log.Printf("item waits of assistant %s: %v", assistantID, err)
			return
		}
		s.settleClosedItemCards(ctx, assistantID, closedItems)
		s.reconcileItemWaits(ctx, agent.UserID)
	})
}

// sweepItemWaits reconciles the item waits of every person with an assistant.
func (s *Server) sweepItemWaits(ctx context.Context) {
	agents, err := s.store.ListPersonalAgents(ctx)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("item waits sweep: list assistants: %v", err)
		}
		return
	}
	users := map[string]bool{}
	for _, agent := range agents {
		users[agent.UserID] = true
	}
	for _, userID := range slices.Sorted(maps.Keys(users)) {
		if ctx.Err() != nil {
			return
		}
		s.reconcileItemWaits(ctx, userID)
	}
}

// reconcileItemWaits makes the person's item_wait entries match their items:
// one open entry per item that waits on them, unless the person already
// answered that same request; an entry whose item stopped waiting closes.
func (s *Server) reconcileItemWaits(ctx context.Context, userID string) {
	wanted := map[string]store.PersonalAgentListItem{}
	filter := store.PersonalAgentItemFilter{UserID: userID, View: store.PersonalAgentItemViewOpen, Limit: store.PersonalAgentItemPageMax}
	for {
		page, err := s.store.ListPersonalAgentItemPage(ctx, "", filter)
		if err != nil {
			log.Printf("item waits of %s: list open items: %v", userID, err)
			return
		}
		for _, item := range page.Items {
			if store.ItemWaitsOnPerson(item) {
				wanted[store.ItemWaitKey(item.ID, item.Plan)] = item
			}
		}
		if page.NextOffset == 0 {
			break
		}
		filter.Offset = page.NextOffset
	}
	entries, err := s.store.ListItemWaits(ctx, userID)
	if err != nil {
		log.Printf("item waits of %s: list entries: %v", userID, err)
		return
	}
	open, answered := map[string]bool{}, map[string]bool{}
	for _, entry := range entries {
		if entry.Source != store.PendingSourceItemWait {
			continue
		}
		switch {
		case entry.State == store.PendingOpen:
			if _, still := wanted[entry.Key]; !still {
				s.closeItemWait(ctx, entry.Key, "item_no_longer_waits")
				continue
			}
			open[entry.Key] = true
		case store.ItemWaitWasHandled(entry):
			answered[entry.Key] = true
		}
	}
	for key, item := range wanted {
		if open[key] || answered[key] {
			continue
		}
		s.openItemWait(ctx, key, item)
	}
}

// openItemWait records the item's wait as an entry for the person, with its
// notice, and the needs_you_opened event on the item.
func (s *Server) openItemWait(ctx context.Context, key string, item store.PersonalAgentListItem) {
	workspaceID := item.HomeWorkspaceID
	if workspaceID == "" {
		agent, err := s.store.GetAssistant(ctx, item.AssistantID)
		if err != nil {
			log.Printf("item wait of %s: read its assistant: %v", item.ID, err)
			return
		}
		workspaceID = agent.WorkspaceID
	}
	waitingFor := strings.TrimSpace(item.Plan.WaitingFor)
	entry, changed, err := s.recordPendingItem(ctx, store.PendingItem{
		UserID: item.UserID, AssistantID: item.AssistantID, WorkspaceID: workspaceID, WaitItemID: item.ID,
		Source: store.PendingSourceItemWait, Key: key, EventID: key + "@" + item.UpdatedAt,
		Title: pendingTitle(waitingFor), Excerpt: waitingFor, WaitQuestion: item.Plan.WaitQuestion,
		Context: textcut.Excerpt(item.Text, pendingContextLimit), Handler: store.PendingHandlerPerson,
	})
	if err != nil {
		log.Printf("item wait of %s: record: %v", item.ID, err)
		return
	}
	if !changed {
		return
	}
	if err := s.store.RecordPersonalAgentItemNeedsYouEvent(ctx, store.PersonalAgentActorFoundry, item.AssistantID, item.ID,
		store.PersonalAgentItemEventNeedsYouOpened, store.PersonalAgentItemEventDetail{NeedsYouID: entry.ID, Title: textcut.Excerpt(waitingFor, store.PersonalAgentItemDecisionMaxLength)}); err != nil {
		log.Printf("item wait of %s: record its opening: %v", item.ID, err)
	}
}

// closeItemWait closes an open item_wait entry whose item no longer waits;
// its card shows that in place.
func (s *Server) closeItemWait(ctx context.Context, key, detail string) {
	if _, err := s.store.ResolvePendingItems(ctx, store.PendingResolution{
		Key: key, Sources: []string{store.PendingSourceItemWait}, State: store.PendingSuperseded,
		ResolutionReason: store.PendingResolutionAutoResolved, ResolutionDetail: detail,
	}); err != nil {
		log.Printf("item wait %s: close: %v", key, err)
	}
}

// answerItemWait gives the person's answer to what an item waits for to the
// session that follows the item (ItemSignalTarget: its holder, else the
// assistant's latest conversation, else it waits on the item for the next
// one), records their words on the item's timeline, and closes the entry as
// answered by the person. An item that no longer waits for it is refused and
// its entry closed.
func (s *Server) answerItemWait(ctx context.Context, entry store.PendingItem, input store.PendingItemAnswerInput) (store.PendingItem, error) {
	s.itemWaits.actions.Lock()
	defer s.itemWaits.actions.Unlock()
	current, err := s.store.GetPendingItem(ctx, entry.UserID, entry.ID)
	if err != nil {
		return store.PendingItem{}, err
	}
	if current.State != store.PendingOpen {
		return store.PendingItem{}, fmt.Errorf("%w: it is already %s", errItemWaitGone, current.State)
	}
	entry = current
	item, err := s.store.GetPersonalAgentItem(ctx, entry.AssistantID, entry.WaitItemID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return store.PendingItem{}, err
	}
	if err != nil || !store.ItemWaitsOnPerson(item) || store.ItemWaitKey(item.ID, item.Plan) != entry.Key {
		s.closeItemWait(ctx, entry.Key, "item_no_longer_waits")
		return store.PendingItem{}, errItemWaitGone
	}
	answer, indexes, err := itemWaitAnswer(item.Plan.WaitQuestion, input)
	if err != nil {
		return store.PendingItem{}, err
	}
	display := store.AgentSessionQuestionAnswer{Question: item.Plan.WaitingFor, Answer: answer}
	if selection := input.Selection; selection != nil {
		display.Answer = strings.TrimSpace(selection.Custom)
		for _, index := range indexes {
			display.Options = append(display.Options, item.Plan.WaitQuestion.Choices[index].Label)
		}
	}
	return s.deliverItemAnswer(ctx, entry, item, personItemAnswer{
		prompt: personalagent.ItemAnswerFrame(item.ID, item.Plan.WaitingFor, answer, indexes, display.Options),
		source: personalagent.RelaySource(store.NoticeKindQuestionAnswer, entry.ID, item.Plan.WaitingFor, answer, display),
		words:  answer,
	})
}

// personItemAnswer is the person's answer to one of an item's Needs you entries:
// the input the session following the item reads, and their words.
type personItemAnswer struct {
	prompt string
	source *store.AgentSessionInputSource
	words  string
}

// deliverItemAnswer is the one way the person's answer to an item's entry
// (item_wait, item_attention) reaches the item: the session that follows it
// (ItemSignalTarget: its live holder, else the item's own live conversation)
// takes it as their words; with none (a failed, archived or home holder) it
// waits on the item and starts the item's own conversation on the current
// coordinator through the item's signals (SendWaitingItemSignals). The item's
// timeline records their words and the entry closes as answered by the person.
// A connected home computer that can never start that conversation refuses
// the answer and the entry stays open: kept on the item, the person's words
// would wait unseen until the computer is fixed.
func (s *Server) deliverItemAnswer(ctx context.Context, entry store.PendingItem, item store.PersonalAgentListItem, answer personItemAnswer) (store.PendingItem, error) {
	ref := store.PersonalAgentItemRef{AssistantID: item.AssistantID, ItemID: item.ID}
	target := s.assistant.ItemSignalTarget(ctx, ref)
	if target.SessionID == "" && target.NeedsItemConversation && s.assistant.ItemConversationsUnsupported(ctx, item.AssistantID) {
		return store.PendingItem{}, errItemConversationUnsupported
	}
	inbox := store.SessionInboxItem{
		SessionID: target.SessionID, SenderSessionID: target.SessionID,
		InputID:           uuid.NewSHA1(itemWaitAnswerSpace, []byte(entry.ID)).String(),
		Prompt:            answer.prompt,
		RequestedDelivery: store.DeliveryBoundary,
		InputSource:       answer.source,
	}
	if target.SessionID == "" {
		// No session follows the item now: the answer waits on it for the next
		// one, sent as by the session that kept it last (Foundry's own, for an
		// item no session ever kept).
		inbox.SenderSessionID = cmp.Or(item.HolderSessionID, item.SourceSessionID, store.PersonalAgentItemSignalSystemSender)
		if err := s.assistant.QueueItemSignal(ctx, target, inbox, ""); err != nil {
			return store.PendingItem{}, fmt.Errorf("queue the answer on item %s: %w", item.ID, err)
		}
		s.assistant.SendWaitingItemSignals(ctx, target)
	} else {
		admission, err := s.store.AdmitSessionInboxItem(ctx, inbox, store.SessionInboxRules{Now: time.Now().UTC(), DedupWindow: sessions.InboxDedupWindow})
		if err != nil {
			return store.PendingItem{}, fmt.Errorf("deliver the answer to session %s: %w", target.SessionID, err)
		}
		if !admission.Duplicate {
			s.sessionService.WakeInbox()
		}
	}
	if err := s.store.RecordPersonalAgentItemNeedsYouEvent(ctx, store.PersonalAgentActorPerson, item.AssistantID, item.ID,
		store.PersonalAgentItemEventNeedsYouAnswered, store.PersonalAgentItemEventDetail{NeedsYouID: entry.ID, Quote: textcut.Excerpt(strings.TrimSpace(answer.words), store.PersonalAgentItemDecisionMaxLength)}); err != nil {
		log.Printf("item %s: record the answer to %s: %v", item.ID, entry.ID, err)
	}
	return s.store.ResolvePendingItem(ctx, entry.UserID, entry.ID, store.PendingDone, store.PendingOutcomePersonAnswered,
		store.PendingAnswer{Text: answer.words, By: store.PendingAnsweredByPerson})
}

// answerItemAttention gives the person's reply to an item's attention entry
// (DEV-422, item_attention) to the session that follows the item, as
// deliverItemAnswer does for an item_wait. An item that was deleted or closed
// takes no reply and its entry closes.
func (s *Server) answerItemAttention(ctx context.Context, entry store.PendingItem, input store.PendingItemAnswerInput) (store.PendingItem, error) {
	s.itemWaits.actions.Lock()
	defer s.itemWaits.actions.Unlock()
	current, err := s.store.GetPendingItem(ctx, entry.UserID, entry.ID)
	if err != nil {
		return store.PendingItem{}, err
	}
	if current.State != store.PendingOpen {
		return store.PendingItem{}, fmt.Errorf("%w: it is already %s", errItemAttentionGone, current.State)
	}
	entry = current
	item, err := s.store.GetPersonalAgentItem(ctx, entry.AssistantID, entry.WaitItemID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return store.PendingItem{}, err
	}
	if err != nil || item.Text == "" || item.Status != store.PersonalAgentItemOpen || item.ArchivedAt != "" {
		if _, err := s.store.ResolvePendingItems(ctx, store.PendingResolution{
			Key: entry.Key, Sources: []string{store.PendingSourceItemAttention}, State: store.PendingSuperseded,
			Outcome: store.PendingOutcomeAutoResolved, ResolutionReason: store.PendingResolutionAutoResolved, ResolutionDetail: "item_closed",
		}); err != nil {
			log.Printf("item attention %s: close: %v", entry.Key, err)
		}
		return store.PendingItem{}, errItemAttentionGone
	}
	words := strings.TrimSpace(input.Text)
	what := strings.TrimSpace(entry.Excerpt)
	return s.deliverItemAnswer(ctx, entry, item, personItemAnswer{
		prompt: personalagent.ItemAttentionReplyFrame(item.ID, entry.Rule, what, words),
		source: personalagent.RelaySource(store.NoticeKindQuestionAnswer, entry.ID, what, words,
			store.AgentSessionQuestionAnswer{Question: what, Answer: words}),
		words: words,
	})
}

func itemWaitAnswer(question *store.ItemWaitQuestion, input store.PendingItemAnswerInput) (string, []int, error) {
	if input.Selection == nil {
		if question != nil && !question.AllowsOther() {
			return "", nil, errItemWaitSelection
		}
		return strings.TrimSpace(input.Text), nil, nil
	}
	answer, indexes, err := itemWaitChoiceAnswer(question, *input.Selection)
	if err == nil && answer != strings.TrimSpace(input.Text) {
		err = errItemWaitSelection
	}
	return answer, indexes, err
}

func itemWaitChoiceAnswer(question *store.ItemWaitQuestion, selection store.ItemWaitSelection) (string, []int, error) {
	if question == nil || len(selection.Indexes) > len(question.Choices) {
		return "", nil, errItemWaitSelection
	}
	indexes := slices.Clone(selection.Indexes)
	slices.Sort(indexes)
	parts := make([]string, 0, len(indexes)+1)
	for i, index := range indexes {
		if index < 0 || index >= len(question.Choices) || (i > 0 && index == indexes[i-1]) {
			return "", nil, errItemWaitSelection
		}
		parts = append(parts, question.Choices[index].Label)
	}
	if custom := strings.TrimSpace(selection.Custom); custom != "" {
		if !question.AllowsOther() {
			return "", nil, errItemWaitSelection
		}
		parts = append(parts, custom)
	}
	if len(parts) == 0 || (!question.MultiSelect && len(parts) != 1) {
		return "", nil, errItemWaitSelection
	}
	return strings.Join(parts, ", "), indexes, nil
}
