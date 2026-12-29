package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/feishu"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	paitem "github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/personnotice"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A pending item that waits for the person is also a notice to them through
// the sinks the assistant's settings name (DEV-294, slice 4). The notice is
// how the person hears of it; the item stays the record. An item earns a
// notice when the person must decide or answer it: a question in a
// conversation, a question the assistant handed over, the assistant's own
// question, or a connector write to allow or refuse. Other items (failures,
// reminders, account sign-ins) stay on the Web page.

// approvalNoticeOptions are the choices an approval notice offers, by index:
// index 0 approves and index 1 refuses. The reply aliases are in personnotice.
var approvalNoticeOptions = []string{"同意", "拒绝"}

// attentionNoticeOptions are the choices an item's attention notice offers:
// pressing one is the person's reply in those words, as the item page's
// "ask the assistant to go on" is.
var attentionNoticeOptions = []string{"让助理继续"}

// personNoticeKind is the notice kind an item earns, the kind the settings
// name ("question", "approval", "hand_over", "ask"); false when it earns none.
func personNoticeKind(item store.PendingItem) (string, bool) {
	switch {
	case item.Source == store.PendingSourceItemAttention:
		// An item still in attention after its follower was told (DEV-422).
		// Off until the person approves its card: it earns a notice only
		// once "attention" is a kind a sink may take (personNotifyKinds).
		return noticeKindAttention, slices.Contains(personNotifyKinds, noticeKindAttention)
	case item.Source == store.PendingSourceTurnFailed && item.FailureProvider == "antigravity" && item.FailureCategory == store.PendingFailureQuotaExhausted:
		return "ask", true
	case item.Source == store.PendingSourceAssistantQuestion, item.Source == store.PendingSourceItemWait:
		return "ask", true
	case item.Source == store.PendingSourceConnectorWrite && item.ConnectorWrite != nil:
	case item.Source == store.PendingSourceQuestion && item.Title != "" && (item.MessageID != "" || item.HandedAt != ""):
	default:
		return "", false
	}
	if item.HandedAt != "" {
		return "hand_over", true
	}
	if itemIsApproval(item) {
		return "approval", true
	}
	return "question", true
}

// itemIsApproval reports whether the person's answer decides the item only
// as an approve or a refusal: a connector write, or a question that asks for
// approval. Anything else the person writes about it is more information.
func itemIsApproval(item store.PendingItem) bool {
	return item.Source == store.PendingSourceConnectorWrite || item.Approval
}

// noticeWords is what a notice says of its item: the question, the note the
// assistant gave with a hand-over, or the summary of a connector write.
func noticeWords(item store.PendingItem, kind string) (title, text string) {
	title, text = item.Title, item.Excerpt
	if kind == "hand_over" && strings.TrimSpace(item.Note) != "" {
		text = item.Note
	}
	if item.ConnectorWrite != nil {
		title = "需要你批准一次写入：" + item.Title
		text = strings.TrimSpace(item.ConnectorWrite.Operation + "\n\n" + item.Excerpt)
		if purpose := item.ConnectorWrite.Purpose; purpose != "" {
			// The session's own sentence says what this write is, so several
			// cards of one group read differently.
			title = "需要你批准：" + purpose
			text = strings.TrimSpace(item.Title + " · " + item.ConnectorWrite.Operation + "\n\n" + item.Excerpt)
		}
	}
	if item.Source == store.PendingSourceItemWait {
		text = strings.TrimSpace("事项：" + item.Context + "\n\n" + item.Excerpt)
	}
	if item.Source == store.PendingSourceItemAttention {
		text = item.Excerpt
	}
	return title, text
}

// recordPendingItem is the store's RecordPendingItem, and it notifies the
// person when the item opens for them. Items that earn no notice are ignored
// by the notice check, so every site that records an item may use it.
func (s *Server) recordPendingItem(ctx context.Context, item store.PendingItem) (store.PendingItem, bool, error) {
	stored, changed, err := s.store.RecordPendingItem(ctx, item)
	if err == nil && changed {
		s.noticeAboutItem(ctx, stored)
	}
	return stored, changed, err
}

// handPendingItem is the store's HandPendingItem; a hand-over to the person
// notifies them of the item.
func (s *Server) handPendingItem(ctx context.Context, userID, id, handler, note, reason, outcome, inputID string) (store.PendingItem, error) {
	item, err := s.store.HandPendingItem(ctx, userID, id, handler, note, reason, outcome, inputID)
	if err == nil && handler == store.PendingHandlerPerson {
		s.noticeAboutItem(ctx, item)
	}
	return item, err
}

// noticeAboutItem queues the person's notice about an item that now waits for
// them, through the first notice sink whose kinds include the item's kind. An
// item has at most one notice: once it has one, a notice that failed or was
// answered is not repeated, and a reopened item is a new item with its own.
func (s *Server) noticeAboutItem(ctx context.Context, item store.PendingItem) {
	s.queueItemNotice(ctx, item, s.noticeBotReaches)
}

// noticeBotLookup reports whether the Foundry bot can carry the notices of an
// assistant to the person (feishu HasNoticeChat).
type noticeBotLookup func(ctx context.Context, userID, assistantID string) bool

// noticeBotReaches is the production noticeBotLookup.
func (s *Server) noticeBotReaches(ctx context.Context, userID, assistantID string) bool {
	return s.feishu.HasNoticeChat(ctx, userID, assistantID)
}

// Why an open request earns a notice but gets none. They are facts for the
// person (the Web words each), never read by an Agent.
const (
	noticeSkipNoSinks             = "no_sinks"
	noticeSkipKindNotTaken        = "kind_not_taken"
	noticeSkipNotCardSink         = "not_card_sink"
	noticeSkipBotNotPaired        = "bot_not_paired"
	noticeSkipNoOrigin            = "no_origin"
	noticeSkipAssistantUnreadable = "assistant_unreadable"
)

// noticeDecision is the one rule for an item's notice, used to queue it and to
// show the person why there is none. earns is false for an item that never
// gets a notice (not open, not theirs to handle, or of a kind that needs no
// answer). Otherwise route is where it goes, or skip says why it cannot go.
// Notices go only as the Foundry bot's interactive cards: a connector sink,
// which would post plain text, is no destination.
func (s *Server) noticeDecision(ctx context.Context, item store.PendingItem, bot noticeBotLookup) (route personnotice.Route, earns bool, skip string) {
	kind, ok := personNoticeKind(item)
	// A private chat sends no notice anywhere (store.AgentSession.Private).
	if _, private := s.privateSessions.Owner(item.SessionID); private {
		return personnotice.Route{}, false, ""
	}
	if !ok || item.State != store.PendingOpen || store.PendingHandledBy(item) != store.PendingHandlerPerson {
		return personnotice.Route{}, false, ""
	}
	ownerID, sinks, skip := s.noticeSinksOf(ctx, item)
	if skip != "" {
		return personnotice.Route{}, true, skip
	}
	origin := strings.TrimRight(strings.TrimSpace(s.options.AllowedOrigin), "/")
	if origin == "" {
		return personnotice.Route{}, true, noticeSkipNoOrigin
	}
	skip = noticeSkipKindNotTaken
	for _, sink := range sinks {
		if !slices.Contains(sink.Kinds, kind) {
			continue
		}
		if sink.ConnectorInstanceID != feishu.NoticeSinkID {
			skip = noticeSkipNotCardSink
			continue
		}
		if !bot(ctx, item.UserID, ownerID) {
			skip = noticeSkipBotNotPaired
			continue
		}
		return noticeRoute(item, kind, ownerID, origin), true, ""
	}
	return personnotice.Route{}, true, skip
}

// noticeRoute is the notice an item gets through the Foundry bot's card sink:
// its words, choices, note box and the link its card opens.
func noticeRoute(item store.PendingItem, kind, ownerID, origin string) personnotice.Route {
	title, text := noticeWords(item, kind)
	route := personnotice.Route{
		AssistantID: ownerID, SinkID: feishu.NoticeSinkID, Kind: kind, AllowFreeText: noticeTakesText(item),
		Title: title, Text: text, Link: origin + "/pending?item=" + url.QueryEscape(item.ID),
	}
	if itemIsApproval(item) {
		route.Options = approvalNoticeOptions
	}
	if item.Source == store.PendingSourceItemAttention {
		// The card opens the item itself, and offers what the item page
		// offers: asking the assistant to go on, unless only a computer
		// coming back helps.
		route.Link = origin + "/items/" + url.PathEscape(item.WaitItemID)
		if item.Rule != paitem.ReasonDeviceOffline {
			route.Options = attentionNoticeOptions
		}
	}
	return route
}

// queueItemNotice is noticeAboutItem with the bot lookup given. A skipped
// notice is logged with its reason only, never the item's content.
func (s *Server) queueItemNotice(ctx context.Context, item store.PendingItem, bot noticeBotLookup) {
	route, earns, skip := s.noticeDecision(ctx, item, bot)
	if !earns {
		return
	}
	if skip != "" {
		log.Printf("person notice for item %s skipped: %s", item.ID, skip)
		return
	}
	earlier, err := s.store.PersonNoticesOfItem(ctx, item.ID)
	if err != nil {
		log.Printf("person notices of item %s: %v", item.ID, err)
		return
	}
	if len(earlier) > 0 {
		return
	}
	if _, _, err := s.personNotices.EnqueueNotice(ctx, item, route); err != nil {
		log.Printf("person notice for item %s: %v", item.ID, err)
	}
}

// noticeOpenItems queues the notice of each of the person's open requests that
// has none yet: those recorded while no sink could carry it (before the
// setting was saved, or before a fix). An item that already has a notice is
// left as it is, so running it again sends nothing twice.
func (s *Server) noticeOpenItems(ctx context.Context, userID string, bot noticeBotLookup) {
	items, err := s.store.ListVisiblePendingItems(ctx, userID, []string{store.PendingOpen}, "", 500)
	if err != nil {
		log.Printf("person notices of open items of %s: %v", userID, err)
		return
	}
	for _, item := range items {
		s.queueItemNotice(ctx, item, bot)
	}
}

// noticeOpenItemsOfEveryone runs noticeOpenItems once for every person with an
// open request of a kind that earns a notice, when the server starts.
func (s *Server) noticeOpenItemsOfEveryone(ctx context.Context) {
	users := map[string]bool{}
	for _, source := range []string{store.PendingSourceQuestion, store.PendingSourceAssistantQuestion, store.PendingSourceConnectorWrite} {
		items, err := s.store.ListOpenPendingItemsBySource(ctx, source)
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("person notices at start: list open %s items: %v", source, err)
			}
			return
		}
		for _, item := range items {
			users[item.UserID] = true
		}
	}
	for userID := range users {
		if ctx.Err() != nil {
			return
		}
		s.noticeOpenItems(ctx, userID, s.cachedNoticeBot())
	}
}

// pendingNoticeView is what the person sees of an open request's notice: the
// state of the notice it has, or why it has none.
type pendingNoticeView struct {
	State   string `json:"state,omitempty"`
	Skipped string `json:"skipped,omitempty"`
}

// noticeViewOf is an item's pendingNoticeView, nil for an item that never
// gets a notice, or one that earns a notice not queued yet.
func (s *Server) noticeViewOf(ctx context.Context, item store.PendingItem, bot noticeBotLookup) (*pendingNoticeView, error) {
	_, earns, skip := s.noticeDecision(ctx, item, bot)
	if !earns {
		return nil, nil
	}
	notices, err := s.store.PersonNoticesOfItem(ctx, item.ID)
	if err != nil {
		return nil, err
	}
	if len(notices) > 0 {
		return &pendingNoticeView{State: notices[len(notices)-1].State}, nil
	}
	if skip != "" {
		return &pendingNoticeView{Skipped: skip}, nil
	}
	return nil, nil
}

// noticeSinksOf is the sink list a notice of the item goes through, and the
// assistant whose settings name them: the item's own assistant when it has
// sinks, else the person's default assistant. An item no assistant raised (a
// question in the person's own chat) goes through the default assistant's.
// skip says why there are none.
func (s *Server) noticeSinksOf(ctx context.Context, item store.PendingItem) (ownerID string, sinks []store.PersonalAgentNotifySink, skip string) {
	if item.AssistantID != "" {
		agent, err := s.store.GetAssistant(ctx, item.AssistantID)
		if err != nil || agent.UserID != item.UserID {
			return "", nil, noticeSkipAssistantUnreadable
		}
		if len(agent.Settings.Notify.Sinks) > 0 {
			return agent.ID, agent.Settings.Notify.Sinks, ""
		}
	}
	fallback, err := s.store.DefaultAssistant(ctx, item.UserID)
	if errors.Is(err, store.ErrNotFound) {
		return "", nil, noticeSkipNoSinks
	}
	if err != nil {
		return "", nil, noticeSkipAssistantUnreadable
	}
	if len(fallback.Settings.Notify.Sinks) == 0 {
		return "", nil, noticeSkipNoSinks
	}
	return fallback.ID, fallback.Settings.Notify.Sinks, ""
}

// messageChannelNoticeReply settles the person's reply to a notice and reports
// whether it did (DEV-294). It settles only a reply that quotes a notice the
// channel's connector sent, from the person's own account, in the notice's
// chat, while the notice still waits for an answer. Anything else, and a reply
// that cannot be settled, is not consumed: it goes to the assistant's inbox as
// it did before.
func (s *Server) messageChannelNoticeReply(ctx context.Context, channel store.MessageChannelRecord, envelope store.MessageEnvelope) bool {
	if len(envelope.Attributes) == 0 {
		return false
	}
	account, err := s.messageChannelAccount(ctx, channel.UserID, channel.Source.AccountID)
	if err != nil {
		return false
	}
	_, data, err := s.messageChannelInstance(ctx, channel.UserID, account)
	if err != nil {
		return false
	}
	serverHeld := data.Descriptor.ServerHeld
	if serverHeld == nil || serverHeld.Notify == nil || serverHeld.Notify.ReplyTo == "" {
		return false
	}
	replyTo := envelope.Attributes[strings.TrimPrefix(serverHeld.Notify.ReplyTo, "attributes.")]
	if replyTo == "" {
		return false
	}
	notice, found, err := s.store.PersonNoticeByMessage(ctx, noticeSinkID(account.AppID), replyTo)
	if err != nil {
		log.Printf("person notice of reply %s: %v", envelope.MessageID, err)
		return false
	}
	if !found || !noticeAnswersFrom(notice, channel.UserID, envelope) {
		return false
	}
	if settled, _ := s.settleNoticeReply(ctx, notice, envelope.Text, envelope.MessageID); settled == noticeNotSettled {
		return false
	}
	if err := s.messageChannelAck(ctx, channel, true, []string{envelope.MessageID}); err != nil {
		log.Printf("acknowledge the reply to notice %s: %v", notice.ID, err)
	}
	return true
}

// noticeAnswersFrom reports whether a message is the person's own reply in the
// chat a notice was sent to. Another sender, another chat, or another person's
// notice is not an answer.
func noticeAnswersFrom(notice store.PersonNotice, userID string, envelope store.MessageEnvelope) bool {
	return notice.State == store.NoticeSent && notice.UserID == userID &&
		envelope.Sender.IsSelf && !envelope.Sender.IsOwnWrite &&
		envelope.Conversation.ID != "" && envelope.Conversation.ID == notice.Target
}

// noticeSettlement says how a reply or a press was taken for a notice.
type noticeSettlement int

const (
	// noticeNotSettled: the reply is not an answer; it goes on to the assistant's inbox.
	noticeNotSettled noticeSettlement = iota
	// noticeAnswered: the notice is answered, by this reply or an earlier one.
	noticeAnswered
	// noticeNoted: the reply is more information on an approval; the notice stays open.
	noticeNoted
)

// settleNoticeReply answers the notice's item with the reply, through the
// answer path the web uses for the item's kind. It is the one settlement for a
// reply in the notice's chat and for a press on the notice's card. sourceID
// names the reply or press. A reply to an approval that is not one of its
// options is information, not a decision: it goes to the approval's conversation
// and the item stays open. A problem is why the answer's path refused it, for
// the card to show.
func (s *Server) settleNoticeReply(ctx context.Context, notice store.PersonNotice, reply, sourceID string) (noticeSettlement, *feishu.NoticeProblem) {
	reply = strings.TrimSpace(reply)
	if reply == "" {
		return noticeNotSettled, nil
	}
	item, err := s.store.GetPendingItem(ctx, notice.UserID, notice.ItemID)
	if err != nil {
		log.Printf("notice %s item: %v", notice.ID, err)
		return noticeNotSettled, nil
	}
	if item.State != store.PendingOpen {
		// Answered or withdrawn elsewhere: the notice is over, and the reply
		// is no longer an answer.
		if _, err := s.store.SupersedePersonNotices(ctx, item.ID, time.Now().UTC()); err != nil {
			log.Printf("supersede notice %s: %v", notice.ID, err)
		}
		return noticeNotSettled, nil
	}
	index, named := personnotice.MatchOption(notice, reply)
	if !named {
		if !notice.AllowFreeText {
			return noticeNotSettled, nil
		}
		if itemIsApproval(item) {
			if err := s.addDecisionNote(ctx, item, sourceID, reply); err != nil {
				log.Printf("decision note for notice %s: %v", notice.ID, err)
				return noticeNotSettled, nil
			}
			return noticeNoted, nil
		}
	}
	if form, _ := noticeForm(item); form != nil {
		// A reply answers a form of one question, as a choice or in words.
		if len(form.Questions) != 1 {
			return noticeNotSettled, nil
		}
		settled, problem, err := s.settleNoticeForm(ctx, notice, item, *form, replyAnswers(form.Questions[0], reply))
		if err != nil {
			return noticeNotSettled, nil
		}
		return settled, problem
	}
	answer := reply
	if named {
		answer = notice.Options[index].Label
		if itemIsApproval(item) && item.Source == store.PendingSourceQuestion && index < len(item.Options) {
			// An approval question answers with its own option, Approve or Deny.
			answer = item.Options[index]
		}
	}
	answer = truncateRunes(answer, store.PendingAnswerLimit)
	return s.answerNoticeOnce(ctx, notice, item, answer, func() error {
		return s.settleItemByReply(ctx, item, index, named, answer)
	})
}

// answerNoticeOnce records answer as the notice's and then settles its item.
// The notice is taken before the item is answered, so only the first reply or
// press settles it, and the item's supersede cannot race it; a settlement that
// fails gives the notice back, with the refusal's reason when its path refused
// it as it would the Web's answer.
func (s *Server) answerNoticeOnce(ctx context.Context, notice store.PersonNotice, item store.PendingItem, answer string, settle func() error) (noticeSettlement, *feishu.NoticeProblem) {
	answer = truncateRunes(answer, store.PendingAnswerLimit)
	won, err := s.store.AnswerPersonNotice(ctx, notice.ID, store.PendingAnsweredByPerson, answer, time.Now().UTC())
	if err != nil {
		log.Printf("answer notice %s: %v", notice.ID, err)
		return noticeNotSettled, nil
	}
	if !won {
		// Another reply answered it first: this one is a repeat, not an answer.
		return noticeAnswered, nil
	}
	if err := settle(); err != nil {
		log.Printf("settle item %s from notice %s: %v", item.ID, notice.ID, err)
		if _, err := s.store.ReopenPersonNotice(ctx, notice.ID, time.Now().UTC()); err != nil {
			log.Printf("reopen notice %s: %v", notice.ID, err)
		}
		return noticeNotSettled, noticeRefusal(err)
	}
	return noticeAnswered, nil
}

// noticeRefusal is the problem a card shows for a settlement its path refused
// (a 4xx the Web shows too), nil for any other failure.
func noticeRefusal(err error) *feishu.NoticeProblem {
	if status := errorStatus(err); status < 400 || status >= 500 {
		return nil
	}
	return &feishu.NoticeProblem{Reason: feishu.NoticeProblemRefused, Detail: err.Error()}
}

// settleItemByReply gives the item the person's answer through the path its
// kind uses on the web: an assistant's question into its conversation, a
// connector write allowed or refused, and any other question as its answer
// envelope in the asking chat.
func (s *Server) settleItemByReply(ctx context.Context, item store.PendingItem, index int, named bool, answer string) error {
	switch {
	case item.Source == store.PendingSourceAssistantQuestion:
		_, err := s.answerAssistantQuestion(ctx, item, answer, nil, nil)
		return err
	case item.Source == store.PendingSourceItemWait:
		_, err := s.answerItemWait(ctx, item, store.PendingItemAnswerInput{Text: answer})
		return err
	case item.Source == store.PendingSourceItemAttention:
		_, err := s.answerItemAttention(ctx, item, store.PendingItemAnswerInput{Text: answer})
		return err
	case item.Source == store.PendingSourceConnectorWrite && item.ConnectorWrite != nil:
		agent, err := s.store.GetAssistant(ctx, item.AssistantID)
		if err != nil {
			return err
		}
		if _, err := s.assistant.DecideProposal(ctx, agent, item.ConnectorWrite.ProposalID, index == 0, store.PersonalAgentViaReply); err != nil {
			return err
		}
		_, err = s.store.ResolvePendingItem(ctx, item.UserID, item.ID, store.PendingDone, store.PendingOutcomePersonAnswered,
			store.PendingAnswer{Text: answer, By: store.PendingAnsweredByPerson})
		return err
	default:
		return s.answerQuestionInChat(ctx, item, answer)
	}
}

// answerQuestionInChat answers a question the way the web's answer does: the
// answer envelope for that question, steered into the chat's running turn, or
// queued as the chat's next message when nothing runs. The item is closed by
// the chat's events, as it is for the web's answer.
func (s *Server) answerQuestionInChat(ctx context.Context, item store.PendingItem, answer string) error {
	if item.MessageID == "" {
		return errors.New("the question has no message to answer")
	}
	return s.sendQuestionReplyInChat(ctx, item, agentQuestionReplyAt(item.MessageID, item.QuestionIndex(), item.Title, answer))
}

// sendQuestionReplyInChat steers a question's reply envelope into its chat's
// running turn, or queues it as the chat's next message, as the chat's
// composer sends it.
func (s *Server) sendQuestionReplyInChat(ctx context.Context, item store.PendingItem, text string) error {
	if _, channelChat := s.messageChannelSessionOf(ctx, item.SessionID); channelChat {
		return errors.New("the chat takes input only from its channel")
	}
	if handled, err := s.answerAntigravityTurn(ctx, item.WorkspaceID, item.SessionID, text, 0); handled || err != nil {
		return err
	}
	queue, err := s.store.EnqueueChatMessage(ctx, item.WorkspaceID, item.SessionID, item.UserID, store.EnqueueChatMessageInput{
		Text: text, Steer: true,
	})
	if err != nil {
		return err
	}
	// As the chat's own steer: a refused steer leaves the message queued.
	_, _ = s.steerChatQueueItem(ctx, item.WorkspaceID, item.SessionID, newestChatQueueItem(queue), store.DeliveryBoundary)
	ref := store.ChatQueueRef{WorkspaceID: item.WorkspaceID, ChatID: item.SessionID}
	s.kickChatQueue(item.WorkspaceID, item.SessionID)
	s.chatSteers.arm(ref)
	s.kickChatSteers(ref, chatSteerChanged, false)
	return nil
}

// addDecisionNote gives an approval's conversation the person's reply as more
// information. It is not an answer: the item stays open, and the notice stays
// sent so the person can still decide by answering it. The inbox id follows
// the reply's message, so a repeated delivery adds nothing.
func (s *Server) addDecisionNote(ctx context.Context, item store.PendingItem, messageID, reply string) error {
	admission, err := s.store.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID:         item.SessionID,
		SenderSessionID:   item.SessionID,
		InputID:           uuid.NewSHA1(assistantQuestionSpace, []byte("decision-note:"+messageID)).String(),
		Prompt:            fmt.Sprintf("[Foundry] the person sent more information about %q; they have not decided it, so it stays open.\nTheir message:\n%s", item.Title, reply),
		RequestedDelivery: store.DeliveryBoundary,
		InputSource:       personalagent.RelaySource(store.NoticeKindDecisionNote, item.ID, item.Title, reply),
	}, store.SessionInboxRules{Now: time.Now().UTC(), DedupWindow: sessions.InboxDedupWindow})
	if err != nil {
		return fmt.Errorf("deliver the decision note to session %s: %w", item.SessionID, err)
	}
	if !admission.Duplicate {
		s.sessionService.WakeInbox()
	}
	return nil
}

// feishuNoticeSink delivers a notice as a card through the built-in bot. The
// feishu package posts the card and knows nothing of the dispatcher, so this
// adapter classifies its failures: a person Feishu will not message and a card
// its content audit refused end the notice at once, with the refusal as its
// error; any other failure is transient, since the chat may come back, and a
// notice that cannot be sent ends after its attempts.
type feishuNoticeSink struct {
	ws *feishu.WSManager
}

func (k feishuNoticeSink) Send(ctx context.Context, notice store.PersonNotice) (personnotice.SendResult, error) {
	messageID, err := k.ws.SendNotice(ctx, notice)
	if errors.Is(err, feishu.ErrUserNotReachable) || errors.Is(err, feishu.ErrContentAudit) {
		return personnotice.SendResult{}, personnotice.Permanent(err)
	}
	if err != nil {
		return personnotice.SendResult{}, personnotice.Transient(err)
	}
	return personnotice.SendResult{ProviderMessageID: messageID}, nil
}

func (k feishuNoticeSink) Refresh(ctx context.Context, notice store.PersonNotice) error {
	if err := k.ws.RefreshNotice(ctx, notice); err != nil {
		return personnotice.Transient(err)
	}
	return nil
}

// feishuNoticeDesk is Foundry's side of the built-in bot's notice cards
// (feishu.NoticeDesk): what a card shows about its notice, and the settlement of
// a press on it.
type feishuNoticeDesk struct {
	s *Server
}

func (d feishuNoticeDesk) NoticeFacts(ctx context.Context, notice store.PersonNotice) (feishu.NoticeFacts, error) {
	var facts feishu.NoticeFacts
	if notice.AssistantID != "" {
		agent, err := d.s.store.GetAssistant(ctx, notice.AssistantID)
		if err != nil {
			return facts, fmt.Errorf("notice assistant: %w", err)
		}
		facts.Assistant = agent.Name
	}
	if notice.ItemID == "" {
		return facts, nil
	}
	item, err := d.s.store.GetPendingItem(ctx, notice.UserID, notice.ItemID)
	if err != nil {
		return facts, fmt.Errorf("notice item: %w", err)
	}
	if item.WorkspaceID != "" {
		workspace, err := d.s.store.GetWorkspace(ctx, item.WorkspaceID)
		if err != nil {
			log.Printf("notice %s project: %v", notice.ID, err)
		} else {
			facts.Project = workspace.Name
		}
	}
	facts.Context = item.Excerpt
	switch item.Source {
	case store.PendingSourceQuestion, store.PendingSourceAssistantQuestion:
		// The question is the card's title and form; around it, what led to it.
		facts.Context = item.Context
		if excerpt := strings.TrimSpace(item.Excerpt); facts.Context == "" && excerpt != strings.TrimSpace(item.Title) {
			facts.Context = excerpt
		}
	case store.PendingSourceItemWait:
		facts.Item, facts.Context = item.Context, ""
	}
	if notice.Kind == "hand_over" && strings.TrimSpace(item.Note) != "" {
		facts.Context = item.Note
	}
	if item.ConnectorWrite != nil {
		facts.Command = item.ConnectorWrite.Operation
	}
	if item.State != store.PendingOpen {
		facts.Answer = item.Answer
		return facts, nil
	}
	facts.Form, facts.Locked = noticeForm(item)
	if facts.Form != nil && item.Source == store.PendingSourceQuestion {
		if _, channelChat := d.s.messageChannelSessionOf(ctx, item.SessionID); channelChat {
			facts.Form, facts.Locked = nil, feishu.NoticeLockedChannel
		}
	}
	return facts, nil
}

// AnswerNotice settles a press on a sent notice. A notice that is not sent (still
// being sent, or already answered or superseded) is not settled again; the card
// shows the notice as it is.
func (d feishuNoticeDesk) AnswerNotice(ctx context.Context, press feishu.NoticePress) (feishu.NoticeAnswer, error) {
	notice, err := d.noticeOfPress(ctx, press)
	if err != nil {
		return feishu.NoticeAnswer{}, err
	}
	outcome := feishu.NoticeUnsettled
	if notice.State == store.NoticeSent && press.Form {
		problem, err := d.answerForm(ctx, notice, press, &outcome)
		if err != nil {
			return feishu.NoticeAnswer{}, err
		}
		latest, err := d.noticeOfPress(ctx, press)
		if err != nil {
			return feishu.NoticeAnswer{}, err
		}
		return feishu.NoticeAnswer{Notice: latest, Outcome: outcome, Problem: problem}, nil
	}
	var problem *feishu.NoticeProblem
	if notice.State == store.NoticeSent {
		reply := strings.TrimSpace(press.Text)
		if press.Option != "" {
			index, err := strconv.Atoi(press.Option)
			if err != nil || index < 0 || index >= len(notice.Options) {
				return feishu.NoticeAnswer{}, fmt.Errorf("notice %s has no option %q", notice.ID, press.Option)
			}
			reply = notice.Options[index].Label
		}
		var settled noticeSettlement
		settled, problem = d.s.settleNoticeReply(ctx, notice, reply, press.PressID)
		switch settled {
		case noticeAnswered:
			outcome = feishu.NoticeAnswered
		case noticeNoted:
			outcome = feishu.NoticeNoted
		}
	}
	latest, err := d.noticeOfPress(ctx, press)
	if err != nil {
		return feishu.NoticeAnswer{}, err
	}
	return feishu.NoticeAnswer{Notice: latest, Outcome: outcome, Problem: problem}, nil
}

// answerForm settles a press on the card's form through settleNoticeForm. An
// item answered or withdrawn elsewhere ends the notice, so the card shows that.
func (d feishuNoticeDesk) answerForm(ctx context.Context, notice store.PersonNotice, press feishu.NoticePress, outcome *feishu.NoticeOutcome) (*feishu.NoticeProblem, error) {
	item, err := d.s.store.GetPendingItem(ctx, notice.UserID, notice.ItemID)
	if err != nil {
		return nil, fmt.Errorf("notice %s item: %w", notice.ID, err)
	}
	if item.State != store.PendingOpen {
		if _, err := d.s.store.SupersedePersonNotices(ctx, item.ID, time.Now().UTC()); err != nil {
			log.Printf("supersede notice %s: %v", notice.ID, err)
		}
		return nil, nil
	}
	form, _ := noticeForm(item)
	if form == nil {
		return nil, fmt.Errorf("item %s of notice %s takes no form", item.ID, notice.ID)
	}
	settled, problem, err := d.s.settleNoticeForm(ctx, notice, item, *form, pressAnswers(press))
	if err != nil {
		return nil, fmt.Errorf("notice %s: %w", notice.ID, err)
	}
	if settled == noticeAnswered {
		*outcome = feishu.NoticeAnswered
	}
	return problem, nil
}

// noticeOfPress reads the notice whose card the press came from, and refuses
// a press that does not match the notice's person and assistant.
func (d feishuNoticeDesk) noticeOfPress(ctx context.Context, press feishu.NoticePress) (store.PersonNotice, error) {
	notice, found, err := d.s.store.PersonNoticeByMessage(ctx, feishu.NoticeSinkID, press.CardMessageID)
	if err != nil {
		return store.PersonNotice{}, fmt.Errorf("read the notice of card %s: %w", press.CardMessageID, err)
	}
	if !found || notice.ID != press.NoticeID || notice.UserID != press.UserID || notice.AssistantID != press.AssistantID {
		return store.PersonNotice{}, fmt.Errorf("card %s is not a notice of this person", press.CardMessageID)
	}
	return notice, nil
}

func truncateRunes(text string, limit int) string {
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit])
	}
	return text
}

// cachedNoticeBot is the production noticeBotLookup, answering each person and
// assistant once: a list reads it for many items.
func (s *Server) cachedNoticeBot() noticeBotLookup {
	seen := map[string]bool{}
	return func(ctx context.Context, userID, assistantID string) bool {
		key := userID + "\x00" + assistantID
		reaches, ok := seen[key]
		if !ok {
			reaches = s.noticeBotReaches(ctx, userID, assistantID)
			seen[key] = reaches
		}
		return reaches
	}
}
