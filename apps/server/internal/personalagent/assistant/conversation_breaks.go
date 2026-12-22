package assistant

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/rollover"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A conversation with the assistant goes on in a new native session after a
// quiet spell, when its context grew large, or when the assistant or the
// person start one (DEV-336). The history stays readable; the new session
// gets the end of the earlier part as a file in the assistant's folder.

// ConversationState is what the rollover rule weighs of the conversation's
// earlier session.
func (s *Service) ConversationState(ctx context.Context, session store.AgentSession) rollover.Session {
	state := rollover.Session{
		Running:  store.IsActiveSessionStatus(session.Status),
		Replaced: session.Status == "failed" || session.Status == "canceled",
	}
	for _, at := range []string{session.LastActivityAt, session.CompletedAt, session.StartedAt} {
		if parsed, err := time.Parse(time.RFC3339Nano, at); err == nil {
			state.LastActive = parsed
			break
		}
	}
	if children, err := s.store.CountActiveAgentChildren(ctx, session.ID); err == nil && children > 0 {
		state.OpenWork = true
	}
	if !state.OpenWork {
		if items, err := s.store.ListPendingItems(ctx, session.CreatedByUserID, []string{store.PendingOpen}, "", 500); err == nil {
			for _, item := range items {
				if item.SessionID == session.ID {
					state.OpenWork = true
					break
				}
			}
		}
	}
	if size, err := s.store.AgentSessionContextSize(ctx, session.ID); err == nil {
		state.ContextTokens, state.ContextWindow = size.Tokens, size.Window
	}
	if pending, err := s.store.PendingConversationBreak(ctx, session.ID); err == nil {
		state.Handoff = pending.Reason
	}
	return state
}

// RequestNewConversation asks that the conversation of the session go on in
// a new session with its next message: the assistant's own call
// (rollover.Assistant, with its handoff note) or the person's.
func (s *Service) RequestNewConversation(ctx context.Context, agent store.PersonalAgent, sessionID, reason, note string) (store.ConversationBreak, error) {
	note = strings.TrimSpace(note)
	if len([]rune(note)) > maxHandoffNoteRunes {
		return store.ConversationBreak{}, &personalagent.Refusal{Status: http.StatusBadRequest,
			Err: fmt.Errorf("note: at most %d characters; keep what the next part needs and leave the rest to read_context", maxHandoffNoteRunes)}
	}
	return s.store.RequestConversationBreak(ctx, store.ConversationBreak{SessionID: sessionID, AssistantID: agent.ID, Reason: reason, Note: note})
}

// maxHandoffNoteRunes bounds the assistant's handoff note.
const maxHandoffNoteRunes = 4000

// errNoHomeConversation: the person asked for a new conversation before
// there was one.
var errNoHomeConversation = &personalagent.Refusal{Status: http.StatusConflict, Err: errors.New("no conversation yet: the next message starts one")}

// PersonNewConversation is the person's "new topic" on the home: the next
// message they send there starts a new session.
func (s *Service) PersonNewConversation(ctx context.Context, agent store.PersonalAgent) (store.ConversationBreak, error) {
	previousID, err := s.store.PersonalAgentInboxSession(ctx, agent.ID, HomeInboxChannel)
	if errors.Is(err, store.ErrNotFound) {
		return store.ConversationBreak{}, errNoHomeConversation
	}
	if err != nil {
		return store.ConversationBreak{}, err
	}
	return s.RequestNewConversation(ctx, agent, previousID, rollover.Person, "")
}

// HomeInboxChannel is the inbox channel of the person's messages on the
// assistant's home.
const HomeInboxChannel = "web"

// ConversationBreaks are the assistant's breaks, newest first.
func (s *Service) ConversationBreaks(ctx context.Context, agent store.PersonalAgent) ([]store.ConversationBreak, error) {
	return s.store.ListConversationBreaks(ctx, agent.ID, 200)
}

// CurrentPart is the part of the assistant's conversation that goes on
// from sessionID: the session itself, or the latest part a chain of breaks
// led to. Any other session is its own current part.
func (s *Service) CurrentPart(ctx context.Context, sessionID string) string {
	current := sessionID
	for range maxBreakChain {
		if current == "" {
			return current
		}
		b, err := s.store.ConversationBreakAfter(ctx, current)
		if err != nil || b.NextSessionID == "" || b.NextSessionID == current {
			return current
		}
		current = b.NextSessionID
	}
	return current
}

// maxBreakChain bounds the breaks CurrentPart follows.
const maxBreakChain = 1000

// recordBreak records that the conversation of previous went on in next.
func (s *Service) recordBreak(ctx context.Context, agent store.PersonalAgent, previous store.AgentSession, next string, reason string, decision rollover.Decision, state rollover.Session) {
	_, err := s.store.RecordConversationBreak(ctx, store.ConversationBreak{
		SessionID: previous.ID, AssistantID: agent.ID, Reason: reason, NextSessionID: next,
		IdleSeconds: int64(decision.Idle / time.Second), ContextTokens: state.ContextTokens,
	})
	if err != nil {
		log.Printf("assistant %s: record the conversation break after %s: %v", agent.ID, previous.ID, err)
	}
}

// previousConversation is PreviousConversationPath's content for a run of
// the session: how the part before it ended; empty for a session no break
// started.
func (s *Service) previousConversation(ctx context.Context, session store.AgentSession, location *time.Location) string {
	b, err := s.store.ConversationBreakBefore(ctx, session.ID)
	if err != nil {
		return ""
	}
	tail, err := s.store.AgentSessionConversationTail(ctx, b.SessionID)
	if err != nil {
		tail = ""
	}
	return PreviousConversationFile(b, tail, location)
}

// PreviousConversationFile renders how the conversation's earlier part
// ended: why it ended, the assistant's handoff note, and its last exchanges.
func PreviousConversationFile(b store.ConversationBreak, tail string, location *time.Location) string {
	var out strings.Builder
	out.WriteString("# How the earlier part of this conversation ended\n\n")
	out.WriteString("Foundry carries this forward when a conversation goes on in a fresh context. Your rules, confirmed facts,\n")
	out.WriteString("the person's list and your tasks carry over as before; this is the end of what was said.\n\n")
	fmt.Fprintf(&out, "- Earlier part: session %s (read_context on it has everything said there).\n", b.SessionID)
	if at, err := time.Parse(time.RFC3339Nano, b.At); err == nil {
		if location == nil {
			location = time.UTC
		}
		fmt.Fprintf(&out, "- This part started: %s.\n", at.In(location).Format("2006-01-02 15:04 MST"))
	}
	fmt.Fprintf(&out, "- Why: %s.\n", breakReasonText(b))
	if b.Note != "" {
		out.WriteString("\n## Your handoff note\n\n")
		out.WriteString(strings.TrimSpace(b.Note))
		out.WriteString("\n")
	}
	out.WriteString("\n## The last exchanges (oldest first; tool calls and their output left out)\n\n")
	if strings.TrimSpace(tail) == "" {
		out.WriteString("(none recorded)\n")
	} else {
		out.WriteString(strings.TrimSpace(tail))
		out.WriteString("\n")
	}
	return out.String()
}

func breakReasonText(b store.ConversationBreak) string {
	switch b.Reason {
	case rollover.Idle:
		return fmt.Sprintf("the conversation was quiet for %s", (time.Duration(b.IdleSeconds) * time.Second).Round(time.Minute))
	case rollover.ContextFull:
		return fmt.Sprintf("the earlier context had grown to %d tokens", b.ContextTokens)
	case rollover.Assistant:
		return "you started a new conversation (assistant_settings new_context)"
	case rollover.Person:
		return "the person started a new topic"
	case rollover.ModelChanged:
		return "you now run on another account, model or effort"
	case rollover.Restarted:
		return "the earlier part ended without completing (stopped or failed)"
	}
	return b.Reason
}
