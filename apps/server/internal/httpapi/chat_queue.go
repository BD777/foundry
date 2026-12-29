package httpapi

import (
	"cmp"
	"context"
	"errors"
	"log"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/runtimes"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Chat queues: messages a person sends while a chat's session is still
// answering wait on the server, in an order the person controls, and the
// server sends each as the chat's next input once the session is idle. A
// browser only shows and edits the queue, so it keeps going with every tab
// closed, and every tab shows the same one.

// hasChatQueue reports whether a person talks with the session through a
// chat queue: a chat they started, or a session another session started
// (a handoff, a child), which they can open and talk to the same way. A
// session with a role and a background helper (naming, digest,
// verification) has none.
func hasChatQueue(session store.AgentSession) bool {
	if session.Role != "" {
		return false
	}
	switch session.Source {
	case "", "chat", "agent":
		return true
	}
	return false
}

// chatQueueConflict is a refused queue change with the queue as it is now.
type chatQueueConflict struct {
	Error string          `json:"error"`
	Code  string          `json:"code"`
	Queue store.ChatQueue `json:"queue"`
}

// chatQueueChat resolves the chat a queue route names: a Foundry chat
// session (by its thread id) or a device's native chat. Changing the queue
// takes control of the chat: the session's starter or a maintainer; a
// native chat belongs to the workspace's members (the route rule).
func (s *Server) chatQueueChat(w http.ResponseWriter, r *http.Request, change bool) (string, string, bool) {
	chatID := strings.TrimSpace(r.PathValue("id"))
	session, err := s.store.GetAgentSessionSummary(r.Context(), chatID)
	if err == nil {
		if !hasChatQueue(session) {
			writeError(w, http.StatusNotFound, "not a chat")
			return "", "", false
		}
		if change && !s.canControlSession(r.Context(), actorFromContext(r.Context()), session) {
			writeForbidden(w, "you cannot change the queue of this chat")
			return "", "", false
		}
		if change && s.privateSessions.Purging(session.ID) {
			writeError(w, http.StatusConflict, errSessionPurging.Error())
			return "", "", false
		}
		return session.WorkspaceID, session.ID, true
	}
	if !errors.Is(err, store.ErrNotFound) {
		writeResult(w, nil, err)
		return "", "", false
	}
	chat, err := s.store.GetChat(r.Context(), chatID)
	if err != nil {
		writeResult(w, nil, err)
		return "", "", false
	}
	return chat.WorkspaceID, chat.ID, true
}

// writeChatQueueResult answers a queue change: the queue after it, or the
// refusal with the queue as it is.
func (s *Server) writeChatQueueResult(w http.ResponseWriter, r *http.Request, workspaceID, chatID string, queue store.ChatQueue, err error, status int) {
	if err == nil {
		s.chats.queueChanged(queue)
		writeJSON(w, status, queue)
		return
	}
	code := ""
	switch {
	case errors.Is(err, store.ErrChatQueueItemSent), errors.Is(err, store.ErrSessionInputExists):
		code, err = "already_sent", store.ErrChatQueueItemSent
	case errors.Is(err, store.ErrChatQueueItemSending), errors.Is(err, store.ErrChatQueueBusy):
		code, err = "sending", store.ErrChatQueueItemSending
	case errors.Is(err, store.ErrChatQueueConflict), errors.Is(err, store.ErrChatQueuePaused):
		code = "changed"
	case errors.Is(err, store.ErrInvalidChatQueueMessage):
		writeError(w, http.StatusBadRequest, err.Error())
		return
	default:
		writeResult(w, nil, err)
		return
	}
	current, readErr := s.store.ChatQueue(r.Context(), workspaceID, chatID)
	if readErr != nil {
		writeResult(w, nil, readErr)
		return
	}
	writeJSON(w, http.StatusConflict, chatQueueConflict{Error: err.Error(), Code: code, Queue: current})
}

func (s *Server) handleGetChatQueue(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, false)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	queue, err := s.store.ChatQueue(r.Context(), workspaceID, chatID)
	writeResult(w, queue, err)
}

func (s *Server) handleEnqueueChatMessage(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, true)
	if !ok {
		return
	}
	if s.refusePersonChannelInput(w, r, chatID, "") {
		return
	}
	var input store.EnqueueChatMessageInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	if _, ok := store.ChatQueueDelivery(input.Delivery); !ok {
		writeError(w, http.StatusBadRequest, "delivery must be boundary, interrupt or turn_end")
		return
	}
	idempotent, handled := s.beginIdempotentRequest(w, r, "chat-queue/enqueue:"+chatID, input, http.StatusCreated)
	if handled {
		return
	}
	defer idempotent.release()
	if handled, err := s.answerAntigravityTurn(r.Context(), workspaceID, chatID, input.Text, len(input.Attachments)); handled || err != nil {
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		queue, err := s.store.ChatQueue(r.Context(), workspaceID, chatID)
		if err == nil {
			idempotent.record(r.Context(), queue)
		}
		s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusCreated)
		return
	}
	queue, err := s.store.EnqueueChatMessage(r.Context(), workspaceID, chatID, actorFromContext(r.Context()).AccountID(), input)
	if err == nil && input.Steer {
		// Into the running turn at its next step boundary, so it does not cut
		// the Agent's reasoning short; with nothing running it stays queued
		// and goes out as the next turn's input.
		if steered, steerErr := s.steerChatQueueItem(r.Context(), workspaceID, chatID, newestChatQueueItem(queue), store.DeliveryBoundary); steerErr == nil {
			queue = steered
		} else if current, readErr := s.store.ChatQueue(r.Context(), workspaceID, chatID); readErr == nil {
			queue = current
		}
	}
	if err == nil {
		idempotent.record(r.Context(), queue)
	}
	s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusCreated)
	if err == nil {
		s.kickChatQueue(workspaceID, chatID)
		s.kickAnsweredTurn(workspaceID, chatID)
		if delivery, _ := store.ChatQueueDelivery(input.Delivery); delivery != "" {
			ref := store.ChatQueueRef{WorkspaceID: workspaceID, ChatID: chatID}
			s.chatSteers.arm(ref)
			s.kickChatSteers(ref, chatSteerChanged, false)
		}
	}
}

// An Antigravity permission answer belongs to the waiting ACP request.
// Unlike a normal chat input it cannot be replayed into the next turn.
func (s *Server) answerAntigravityTurn(ctx context.Context, workspaceID, chatID, text string, attachments int) (bool, error) {
	if !strings.HasPrefix(strings.TrimSpace(text), sessions.QuestionReplyOpen) {
		return false, nil
	}
	session, found, _, err := s.store.ChatQueueSession(ctx, workspaceID, chatID)
	if err != nil || !found || session.Provider != "antigravity" {
		return false, err
	}
	if attachments != 0 {
		return true, &statusError{http.StatusBadRequest, errors.New("a permission answer cannot include attachments")}
	}
	_, err = s.sessionService.Send(ctx, session.ID, store.SendAgentSessionInput{Prompt: text, Delivery: store.DeliveryInterrupt}, nil)
	return true, err
}

func (s *Server) handleEditChatQueueItem(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, true)
	if !ok {
		return
	}
	if s.refusePersonChannelInput(w, r, chatID, "") {
		return
	}
	var input store.EditChatQueueItemInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	if input.ExpectedRevision == nil {
		writeError(w, http.StatusBadRequest, "expectedRevision is required")
		return
	}
	if input.Delivery != nil {
		if _, ok := store.ChatQueueDelivery(*input.Delivery); !ok {
			writeError(w, http.StatusBadRequest, "delivery must be boundary, interrupt or turn_end")
			return
		}
	}
	queue, err := s.store.EditChatQueueItem(r.Context(), workspaceID, chatID, r.PathValue("itemId"), input)
	s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusOK)
	if err == nil && input.Delivery != nil {
		// A message to enter the running turn now, or at its next step.
		ref := store.ChatQueueRef{WorkspaceID: workspaceID, ChatID: chatID}
		s.chatSteers.arm(ref)
		s.kickChatSteers(ref, chatSteerChanged, false)
	}
}

func (s *Server) handleDeleteChatQueueItem(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, true)
	if !ok {
		return
	}
	queue, err := s.store.DeleteChatQueueItem(r.Context(), workspaceID, chatID, r.PathValue("itemId"))
	s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusOK)
	if err == nil {
		// A failed message no longer holds the queue.
		s.kickChatQueue(workspaceID, chatID)
	}
}

func (s *Server) handleReorderChatQueue(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, true)
	if !ok {
		return
	}
	var input store.ReorderChatQueueInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	if input.ExpectedRevision == nil {
		writeError(w, http.StatusBadRequest, "expectedRevision is required")
		return
	}
	queue, err := s.store.ReorderChatQueue(r.Context(), workspaceID, chatID, input)
	s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusOK)
	if err == nil {
		s.kickChatQueue(workspaceID, chatID)
	}
}

func (s *Server) handleRetryChatQueueItem(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, true)
	if !ok {
		return
	}
	if s.refusePersonChannelInput(w, r, chatID, "") {
		return
	}
	queue, err := s.store.RetryChatQueueItem(r.Context(), workspaceID, chatID, r.PathValue("itemId"))
	s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusOK)
	if err == nil {
		s.kickChatQueue(workspaceID, chatID)
		s.kickAnsweredTurn(workspaceID, chatID)
	}
}

// handleSteerChatQueueItem moves a queued message into an active native turn.
func (s *Server) handleSteerChatQueueItem(w http.ResponseWriter, r *http.Request) {
	workspaceID, chatID, ok := s.chatQueueChat(w, r, true)
	if !ok {
		return
	}
	if s.refusePersonChannelInput(w, r, chatID, "") {
		return
	}
	// An optional body asks when the message enters the turn: {"delivery":
	// "boundary"} waits for its next completed step (DEV-057); none steers
	// as the runtime does for a person.
	var options struct {
		Delivery string `json:"delivery"`
	}
	if r.ContentLength > 0 && !decodeJSONRequest(w, r, &options) {
		return
	}
	if options.Delivery != "" && options.Delivery != store.DeliveryInterrupt && options.Delivery != store.DeliveryBoundary {
		writeError(w, http.StatusBadRequest, "delivery must be interrupt or boundary")
		return
	}
	queue, err := s.steerChatQueueItem(r.Context(), workspaceID, chatID, r.PathValue("itemId"), options.Delivery)
	var refused *chatSteerRefusal
	if errors.As(err, &refused) {
		writeError(w, refused.status, refused.message)
		return
	}
	s.writeChatQueueResult(w, r, workspaceID, chatID, queue, err, http.StatusOK)
}

// newestChatQueueItem is the id of the message last added to queue.
func newestChatQueueItem(queue store.ChatQueue) string {
	newest := store.ChatQueueItem{}
	for _, item := range queue.Items {
		if item.Position > newest.Position {
			newest = item
		}
	}
	return newest.ID
}

// chatSteerRefusal is why a queued message could not enter the running
// turn; the message waits in the queue (or, unconfirmed, for the person).
type chatSteerRefusal struct {
	status  int
	message string
}

func (e *chatSteerRefusal) Error() string { return e.message }

// errRuntimeNotSteerable: only Claude and Codex take a message mid-turn.
var errRuntimeNotSteerable = &chatSteerRefusal{http.StatusConflict, "this runtime cannot be steered; send the message when the turn ends"}

// errSwitchWaitsForTurn: a turn runs on one account, so a message for
// another starts the next turn there (DEV-430).
var errSwitchWaitsForTurn = &chatSteerRefusal{http.StatusConflict, "this message switches the chat to another account, so it is sent when the turn ends"}

// startsNextTurn reports whether a queued message can only start a turn of
// its own: it chose another account or runtime than the running turn's. An
// answer still enters the turn that asked; the composer keeps the choice
// for the person's next message.
func (s *Server) startsNextTurn(item store.ChatQueueItem, session store.AgentSession) bool {
	return item.RunSettings.NamesAnotherAccount(session) && !s.chatSteers.waitsOnQuestion(session.ID) &&
		!strings.HasPrefix(strings.TrimSpace(item.Text), sessions.QuestionReplyOpen)
}

// steerChatQueueItem moves a queued message into the chat's active turn and
// settles it: sent, queued again, or (the device did not answer) maybe sent.
// delivery, when set, is when it enters the turn (store.DeliveryBoundary).
func (s *Server) steerChatQueueItem(ctx context.Context, workspaceID, chatID, itemID, delivery string) (store.ChatQueue, error) {
	session, found, active, err := s.store.ChatQueueSession(ctx, workspaceID, chatID)
	if err != nil {
		return store.ChatQueue{}, err
	}
	if !found || !active {
		return store.ChatQueue{}, &chatSteerRefusal{http.StatusConflict, "nothing is running in this chat to steer into"}
	}
	if !runtimes.Caps(session.Provider).SupportsDelivery(delivery) {
		return store.ChatQueue{}, errRuntimeNotSteerable
	}
	waiting, err := s.store.ChatQueue(ctx, workspaceID, chatID)
	if err != nil {
		return store.ChatQueue{}, err
	}
	for _, item := range waiting.Items {
		if item.ID == itemID && s.startsNextTurn(item, session) {
			s.waitForTurnEnd(ctx, store.ChatQueueRef{WorkspaceID: workspaceID, ChatID: chatID}, itemID)
			return store.ChatQueue{}, errSwitchWaitsForTurn
		}
	}
	item, queue, err := s.store.ClaimChatQueueItem(ctx, workspaceID, chatID, itemID, false)
	if err != nil {
		return queue, err
	}
	s.chats.queueChanged(queue)
	// A turn that ended meanwhile found this message claimed and sent
	// nothing: once it is settled, the next message may go.
	defer s.kickChatQueue(workspaceID, chatID)
	// The claim is settled whatever becomes of the person's request.
	settleCtx := context.WithoutCancel(ctx)
	// Already in a session's transcript (a steer its device applied after
	// its answer came too late): sent, not steered a second time.
	choices := item.RunSettings.ChoicesIn(session)
	if recordedBy, recorded, err := s.store.ChatQueueInputSession(settleCtx, item.ID); err == nil && recorded {
		s.sessionService.KeepTurnChoices(settleCtx, recordedBy, choices)
		return s.store.SettleChatQueueItem(settleCtx, item.ID, store.ChatQueueStateSent, recordedBy, "")
	}
	_, steerErr := s.sessionService.Send(ctx, session.ID, store.SendAgentSessionInput{
		Prompt: item.Text, Attachments: item.Attachments, Annotations: item.Annotations, InputID: item.ID, Delivery: delivery,
		TurnChoices: choices,
	}, nil)
	if steerErr == nil {
		return s.store.SettleChatQueueItem(settleCtx, item.ID, store.ChatQueueStateSent, session.ID, "")
	}
	var settled store.ChatQueue
	var unanswered *deviceNoAnswerError
	if errors.As(steerErr, &unanswered) {
		// The device was handed the steer and its answer did not come. Its
		// transcript may already show the message (the event came, the
		// answer is late): then it was steered.
		if recordedBy, recorded, err := s.store.ChatQueueInputSession(settleCtx, item.ID); err == nil && recorded {
			s.sessionService.KeepTurnChoices(settleCtx, recordedBy, choices)
			return s.store.SettleChatQueueItem(settleCtx, item.ID, store.ChatQueueStateSent, recordedBy, "")
		}
		// Otherwise it may still apply it. Queued again, the message would
		// also go out as the next turn; it waits for the person instead,
		// marked maybe sent. A worker that knows the steer's id applies it
		// only once, and its transcript event settles the message
		// (onSteerRecorded); an older one leaves the decision to the person.
		settled, err = s.store.SettleChatQueueItemUnconfirmed(settleCtx, item.ID, unanswered.summary())
		// The event may have landed between the check and the settle.
		if recordedBy, recorded, recordErr := s.store.ChatQueueInputSession(settleCtx, item.ID); err == nil && recordErr == nil && recorded {
			if _, confirmed, confirmedNow, confirmErr := s.store.SettleRecordedChatQueueItem(settleCtx, item.ID, recordedBy); confirmErr == nil && confirmedNow {
				s.sessionService.KeepTurnChoices(settleCtx, recordedBy, choices)
				settled = confirmed
			}
		}
	} else {
		// Refused: the message waits in its place again.
		settled, err = s.store.SettleChatQueueItem(settleCtx, item.ID, store.ChatQueueStateQueued, "", "")
	}
	if err == nil {
		s.chats.queueChanged(settled)
	} else {
		log.Printf("settle steered message %s: %v", item.ID, err)
	}
	return store.ChatQueue{}, &chatSteerRefusal{cmp.Or(errorStatus(steerErr), http.StatusConflict), steerErr.Error()}
}

// kickChatQueue sends the chat's next queued message, in the background,
// if its session is idle.
func (s *Server) kickChatQueue(workspaceID, chatID string) {
	if workspaceID == "" || chatID == "" {
		return
	}
	s.chatQueueKicks.Go(func() {
		s.dispatchChatQueue(context.Background(), workspaceID, chatID)
	})
}

// kickPendingChatQueues looks at every chat with queued messages, e.g. once
// a device connects again.
func (s *Server) kickPendingChatQueues(ctx context.Context) {
	refs, err := s.store.PendingChatQueues(ctx)
	if err != nil {
		log.Printf("list pending chat queues: %v", err)
		return
	}
	for _, ref := range refs {
		s.kickChatQueue(ref.WorkspaceID, ref.ChatID)
		s.kickAnsweredTurn(ref.WorkspaceID, ref.ChatID)
	}
}

// chatQueueReactions sends a chat's next queued message when its turn ends,
// however it ended, and settles a message a turn took in late.
type chatQueueReactions struct{ s *Server }

func (r chatQueueReactions) SessionChanged(_ context.Context, change sessions.Change, session store.AgentSession) {
	if change != sessions.Completed {
		return
	}
	r.s.chatSteers.ended(session.ID)
	if !hasChatQueue(session) {
		return
	}
	r.s.kickChatQueue(session.WorkspaceID, session.ID)
}

func (r chatQueueReactions) SessionEventRecorded(_ context.Context, event store.AgentSessionEvent) {
	r.s.onSteerRecorded(event)
	r.s.onChatToolEvent(event)
}

// onSteerRecorded settles a queued message whose steer its device applied
// after the server stopped waiting for the answer: the message was marked
// maybe sent (or queued again by a retry) and holds the queue. Its
// transcript event shows it arrived, so it is sent and the queue moves on.
func (s *Server) onSteerRecorded(event store.AgentSessionEvent) {
	itemID, named := store.SessionInputIDOfEvent(event.ID)
	if event.Label != store.EventLabelSteeredIntoTurn || !named {
		return
	}
	s.chatQueueKicks.Go(func() {
		ctx := context.Background()
		item, queue, settled, err := s.store.SettleRecordedChatQueueItem(ctx, itemID, event.SessionID)
		if err != nil {
			if !errors.Is(err, store.ErrNotFound) {
				log.Printf("settle steered message %s: %v", itemID, err)
			}
			return
		}
		if settled {
			if session, err := s.store.GetAgentSessionSummary(ctx, event.SessionID); err == nil {
				s.sessionService.KeepTurnChoices(ctx, session.ID, item.RunSettings.ChoicesIn(session))
			} else {
				log.Printf("session %s: keep the choices of a steered message: %v", event.SessionID, err)
			}
			s.chats.queueChanged(queue)
			s.kickChatQueue(queue.WorkspaceID, queue.ChatID)
		}
	})
}

// RecoverChatQueues settles what a stopped server left mid-send, then sends
// what waits. Each message goes out once: one a session recorded is sent.
func (s *Server) RecoverChatQueues(ctx context.Context) {
	recovered, err := s.store.RecoverChatQueueDispatches(ctx)
	if err != nil {
		log.Printf("recover chat queues: %v", err)
	}
	for _, queue := range recovered {
		s.chats.queueChanged(queue)
	}
	s.kickPendingChatQueues(ctx)
}

// dispatchChatQueue sends the chat's next message once its session is idle.
// Dispatches of one workspace run one at a time (a native chat's queue moves
// to the session that adopts it); the claim itself is transactional.
func (s *Server) dispatchChatQueue(ctx context.Context, workspaceID, chatID string) {
	unlock := s.chatQueueLocks.Lock(workspaceID)
	defer unlock()
	// A queue changed between reading and claiming is read again.
	for attempt := 0; attempt < 3; attempt++ {
		if !s.dispatchNextChatQueueItem(ctx, workspaceID, chatID) {
			return
		}
	}
}

// nextChatQueueItem is the message to send next, if one waits: none while
// the first is being sent, or failed and the queue waits for the person.
func nextChatQueueItem(queue store.ChatQueue) (store.ChatQueueItem, bool) {
	if len(queue.Items) == 0 || queue.Items[0].State != store.ChatQueueStateQueued {
		return store.ChatQueueItem{}, false
	}
	// A message meant for the turn that ended goes first (DEV-082).
	for _, item := range queue.Items {
		if item.State == store.ChatQueueStateQueued && item.Delivery != "" {
			return item, true
		}
	}
	return queue.Items[0], true
}

// dispatchNextChatQueueItem reports whether the queue changed under it.
func (s *Server) dispatchNextChatQueueItem(ctx context.Context, workspaceID, chatID string) bool {
	queue, err := s.store.ChatQueue(ctx, workspaceID, chatID)
	if err != nil {
		return false
	}
	next, waits := nextChatQueueItem(queue)
	if !waits {
		return false
	}
	session, found, active, err := s.store.ChatQueueSession(ctx, workspaceID, chatID)
	if err != nil || active || (found && s.privateSessions.Purging(session.ID)) {
		return false
	}
	if !s.chatQueueDeviceConnected(ctx, workspaceID, session, found, next.RunSettings) {
		// Sent once the device is back.
		return false
	}
	item, claimed, err := s.store.ClaimChatQueueItem(ctx, workspaceID, chatID, next.ID, next.ID == queue.Items[0].ID)
	if errors.Is(err, store.ErrChatQueueConflict) {
		return true
	}
	if err != nil {
		return false
	}
	s.chats.queueChanged(claimed)
	sent, sendErr := s.sendChatQueueItem(ctx, workspaceID, chatID, session, found, item)
	state, sessionID, message := store.ChatQueueStateSent, sent.ID, ""
	if recordedBy, recorded, err := s.store.ChatQueueInputSession(ctx, item.ID); err == nil && recorded {
		// A session took it, even if its device then could not.
		sessionID = recordedBy
	} else if sendErr == nil {
		state, message = store.ChatQueueStateFailed, "the message was not recorded"
	} else if errors.Is(sendErr, store.ErrAgentSessionActive) || errors.Is(sendErr, sessions.ErrLocalDaemonNotConnected) {
		// The session got busy, or its device went away: wait for it.
		state = store.ChatQueueStateQueued
	} else {
		state, message = store.ChatQueueStateFailed, sendErr.Error()
	}
	settled, err := s.store.SettleChatQueueItem(ctx, item.ID, state, sessionID, message)
	if err != nil {
		log.Printf("settle queued message %s as %s: %v", item.ID, state, err)
		return false
	}
	s.chats.queueChanged(settled)
	return false
}

// chatQueueDeviceConnected reports whether the device the message would run
// on is connected. A message that names no agent continues on the session's.
func (s *Server) chatQueueDeviceConnected(ctx context.Context, workspaceID string, session store.AgentSession, found bool, settings store.ChatQueueRunSettings) bool {
	if found && settings.AgentID == "" && settings.ProfileID == "" && settings.Provider == "" {
		return s.hub.HasConnection(session.DeviceID)
	}
	input := store.CreateAgentSessionInput{WorkspaceID: workspaceID, AgentID: settings.AgentID, ProfileID: settings.ProfileID, Provider: settings.Provider}
	if err := s.sessionService.PickDevice(ctx, &input, false); err != nil {
		// Any other refusal fails the message when it is sent.
		return errorStatus(err) != http.StatusConflict
	}
	return true
}

// sendChatQueueItem sends a message the way the composer sends one: the
// chat's next input, or the first input of a session that adopts a native
// chat. The message's id becomes the input's id.
func (s *Server) sendChatQueueItem(ctx context.Context, workspaceID, chatID string, session store.AgentSession, found bool, item store.ChatQueueItem) (store.AgentSession, error) {
	settings := item.RunSettings
	note := strings.TrimSpace(settings.ProfileTransitionNote)
	if found && (settings.AgentID == "" || settings.AgentID == session.AgentID) &&
		(settings.ProfileID == "" || settings.ProfileID == session.ProfileID) {
		// Written for a switch an earlier message already made.
		note = ""
	}
	if found {
		return s.sessionService.Send(ctx, session.ID, store.SendAgentSessionInput{
			AgentID: settings.AgentID, Provider: settings.Provider, ProfileID: settings.ProfileID, Model: settings.Model,
			AntigravityEffort: settings.AntigravityEffort, AntigravityPermissionMode: settings.AntigravityPermissionMode, ClaudeEffort: settings.ClaudeEffort, ClaudePermissionMode: settings.ClaudePermissionMode,
			CodexReasoningEffort: settings.CodexReasoningEffort, CodexSandboxMode: settings.CodexSandboxMode,
			CodexApprovalPolicy: settings.CodexApprovalPolicy, CodexSpeed: settings.CodexSpeed,
			Prompt: item.Text, Attachments: item.Attachments, Annotations: item.Annotations, ProfileTransitionNote: note,
			RequireIdle: true, InputID: item.ID,
		}, nil)
	}
	return s.sessionService.Start(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: item.CreatedBy, WorkspaceID: workspaceID, ChatID: chatID, Source: store.SessionSourceChat,
		AgentID: settings.AgentID, Provider: settings.Provider, ProfileID: settings.ProfileID, Model: settings.Model,
		AntigravityEffort: settings.AntigravityEffort, AntigravityPermissionMode: settings.AntigravityPermissionMode, ClaudeEffort: settings.ClaudeEffort, ClaudePermissionMode: settings.ClaudePermissionMode,
		CodexReasoningEffort: settings.CodexReasoningEffort, CodexSandboxMode: settings.CodexSandboxMode,
		CodexApprovalPolicy: settings.CodexApprovalPolicy, CodexSpeed: settings.CodexSpeed,
		Prompt: item.Text, Attachments: item.Attachments, Annotations: item.Annotations, ProfileTransitionNote: note, InputID: item.ID,
	})
}

// dropChatQueueItemsBy removes what an account queued once it may no longer
// send in the workspace.
func (s *Server) dropChatQueueItemsBy(ctx context.Context, workspaceID, userID string) {
	refs, err := s.store.DeleteChatQueueItemsBy(ctx, workspaceID, userID)
	if err != nil {
		log.Printf("drop queued messages of %s in %s: %v", userID, workspaceID, err)
		return
	}
	for _, ref := range refs {
		s.chats.announceQueue(ctx, ref.WorkspaceID, ref.ChatID)
		s.kickChatQueue(ref.WorkspaceID, ref.ChatID)
	}
}
