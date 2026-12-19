package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A private chat (store.AgentSession.Private) is its person's alone: only
// the person who started it, its own session token (for itself) and the
// device that runs it ever see it. Every route that takes a session id
// answers anyone else not found (sessionWorkspace, canReadSession), lists
// leave it out for them (hidePrivateSessions), its live messages go only to
// its person's streams (sessions.PrivateSessions.Route), and what tells,
// summarizes, names or notifies anyone else never observes it
// (sessions.PrivateObserver).

// privateHiddenFrom reports whether a private session is hidden from actor.
func privateHiddenFrom(actor Actor, session store.AgentSession) bool {
	if !session.Private {
		return false
	}
	switch actor.Kind {
	case ActorAccount:
		return actor.AccountID() == "" || actor.AccountID() != session.CreatedByUserID
	case ActorAgent:
		return actor.CommandLease() != "" || actor.Identity.SessionID != session.ID
	case ActorDaemon:
		return !actor.ActsAsDevice(session.DeviceID)
	default:
		return true
	}
}

// privateSessionHidden is privateHiddenFrom for a session known only by id
// (an attachment, a frame, a chat id): false for any session that is not
// private.
func (s *Server) privateSessionHidden(actor Actor, sessionID string) bool {
	owner, private := s.privateSessions.Owner(sessionID)
	if !private {
		return false
	}
	switch actor.Kind {
	case ActorAccount:
		return actor.AccountID() == "" || actor.AccountID() != owner
	case ActorAgent:
		return actor.CommandLease() != "" || actor.Identity.SessionID != sessionID
	default:
		return actor.Kind != ActorDaemon
	}
}

// hidePrivateSessions keeps only the private sessions of viewer (the
// signed-in person a list is for, privateViewer; "" keeps none): a list
// never shows a session token any private chat, not even its own.
func hidePrivateSessions(viewer string, list []store.AgentSession) []store.AgentSession {
	hidden := func(session store.AgentSession) bool {
		return session.Private && (viewer == "" || session.CreatedByUserID != viewer)
	}
	if !slices.ContainsFunc(list, hidden) {
		return list
	}
	kept := make([]store.AgentSession, 0, len(list))
	for _, session := range list {
		if !hidden(session) {
			kept = append(kept, session)
		}
	}
	return kept
}

// privateChatHiddenFor is hidePrivateSessions for a chat known by id.
func (s *Server) privateChatHiddenFor(viewer, chatID string) bool {
	owner, private := s.privateSessions.Owner(chatID)
	return private && (viewer == "" || owner != viewer)
}

// privateViewer is the person whose private chats a list for actor keeps:
// the signed-in person, never a session token or device.
func privateViewer(actor Actor) string {
	if actor.Kind != ActorAccount {
		return ""
	}
	return actor.AccountID()
}

// privateActor is the actor's private session, when it is one's own token.
func (s *Server) privateActor(actor Actor) bool {
	if !actor.Agent() {
		return false
	}
	_, private := s.privateSessions.Owner(actor.Identity.SessionID)
	return private
}

// privateWorkspaceRefusal refuses a private chat in a personal assistant's
// workspace (its home, now or before): a chat there is taken for a
// conversation with the assistant, which its other sessions message.
func (s *Server) privateWorkspaceRefusal(ctx context.Context, workspaceID string) error {
	workspace, err := s.store.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return err
	}
	_, err = s.store.AssistantForHomeConversation(ctx, workspaceID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	if workspace.Kind == store.WorkspaceKindPersonalAgent || err == nil {
		return &statusError{http.StatusBadRequest, errors.New("a private chat is not started in an assistant's workspace")}
	}
	return nil
}

// privateSessionLoadRetries are the waits between attempts to read the
// private chats at start.
var privateSessionLoadRetries = []time.Duration{200 * time.Millisecond, time.Second, 3 * time.Second}

// loadPrivateSessions fills the registry from the store at start, trying
// again after each of retries. Its error is fatal to the start: the
// registry is what keeps a private chat's files, frames and live messages
// from everyone else, so a Server that could not fill it does not serve (a
// supervised start leaves the previous Server serving).
func (s *Server) loadPrivateSessions(ctx context.Context, retries []time.Duration) error {
	err := s.readPrivateSessions(ctx)
	for _, wait := range retries {
		if err == nil {
			return nil
		}
		log.Printf("load private sessions (retrying in %s): %v", wait, err)
		time.Sleep(wait)
		err = s.readPrivateSessions(ctx)
	}
	return err
}

func (s *Server) readPrivateSessions(ctx context.Context) error {
	owners, err := s.store.PrivateSessionOwners(ctx)
	if err != nil {
		return err
	}
	files := map[string][]string{}
	for id := range owners {
		session, err := s.store.GetAgentSession(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return fmt.Errorf("read private session %s: %w", id, err)
		}
		paths := sessions.AttachmentPaths(session.Input.Attachments)
		for _, event := range session.Events {
			if event.Message != nil {
				paths = append(paths, sessions.AttachmentPaths(event.Message.Attachments)...)
			}
		}
		files[id] = paths
	}
	s.privateSessions.Load(owners)
	for id, paths := range files {
		s.privateSessions.AddFiles(id, paths...)
	}
	return nil
}

// privateFileSession is the private session a file under a workspace's
// attachments belongs to: a frame under frames/<session>/, or a file its
// person attached to it. False for any other file. The path is compared
// cleaned, separators as "/" and without case, as the device may resolve
// it: "frames/../frames/<session>/x" or "a/./b" names the same file.
func (s *Server) privateFileSession(workspace store.WorkspaceProjection, path string) (string, bool) {
	if id, found := s.privateSessions.FileSession(path); found {
		return id, true
	}
	if workspace.LocalPath == "" {
		return "", false
	}
	clean := store.CleanDevicePath(path)
	frames := store.CleanDevicePath(store.JoinDevicePath(attachmentsFolder(workspace.LocalPath), "frames")) + "/"
	if len(clean) <= len(frames) || !strings.EqualFold(clean[:len(frames)], frames) {
		return "", false
	}
	id, _, _ := strings.Cut(clean[len(frames):], "/")
	if _, private := s.privateSessions.Owner(id); private {
		return id, true
	}
	if lower := strings.ToLower(id); lower != id {
		if _, private := s.privateSessions.Owner(lower); private {
			return lower, true
		}
	}
	return id, false
}

// The session observers a private chat keeps: its own queue, work runs,
// leases and work list (sessions.PrivateObserver). Every other observer
// (titles, digests, the assistant, pending items, alerts, Feishu, parents)
// never sees it.
func (workRunReactions) ObservesPrivateSessions()       {}
func (workSourceReactions) ObservesPrivateSessions()    {}
func (chatQueueReactions) ObservesPrivateSessions()     {}
func (resourceLeaseReactions) ObservesPrivateSessions() {}

var _ sessions.PrivateObserver = chatQueueReactions{}
