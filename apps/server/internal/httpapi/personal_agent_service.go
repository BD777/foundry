package httpapi

import (
	"context"
	"log"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The Personal Agent (docs/personal-agent.md) lives in personalagent and
// its flow packages (run, knowledge, assistant); httpapi resolves who asks,
// decodes and encodes: the REST routes (personal_agent*.go), its MCP tools
// (mcp_personal_agent.go) and the Feishu desk (personal_agent_feishu.go),
// over the ports in personal_agent_ports.go.

// presentSession is a session as people read it: with the role it acts
// in, personal_agent for the person's conversations with their assistant.
// Only what is shown carries it; everything else reads the stored role.
func (s *Server) presentSession(ctx context.Context, session store.AgentSession) store.AgentSession {
	return s.presentSessions(ctx, []store.AgentSession{session})[0]
}

// presentSessions presents each of sessions, with a fixed number of reads
// however many there are (DEV-422): their roles at once, and the source
// conversation a channel session's list row names (DEV-234) in one read.
func (s *Server) presentSessions(ctx context.Context, sessions []store.AgentSession) []store.AgentSession {
	roles := s.assistant.SessionRoles(ctx, sessions)
	var channelSessions []string
	for index := range sessions {
		sessions[index].Role = roles[index]
		if sessions[index].WorkspaceAccess == store.SessionWorkspaceAccessRead {
			channelSessions = append(channelSessions, sessions[index].ID)
		}
	}
	if len(channelSessions) == 0 {
		return sessions
	}
	channels, ok := s.store.(store.MessageChannelStore)
	if !ok {
		return sessions
	}
	origins, err := channels.MessageChannelSessionOrigins(ctx, channelSessions)
	if err != nil {
		log.Printf("read channel origins of %d sessions: %v", len(channelSessions), err)
		return sessions
	}
	for index := range sessions {
		if origin, found := origins[sessions[index].ID]; found && sessions[index].WorkspaceAccess == store.SessionWorkspaceAccessRead {
			sessions[index].ChannelOrigin = &origin
		}
	}
	return sessions
}

// requestLanguage is the first language the browser asks for, as a tag
// the assistant speaks ("en", "zh-CN"), or "" for any other.
func requestLanguage(r *http.Request) string {
	first, _, _ := strings.Cut(r.Header.Get("Accept-Language"), ",")
	first, _, _ = strings.Cut(strings.ToLower(strings.TrimSpace(first)), ";")
	switch {
	case strings.HasPrefix(first, "zh"):
		return "zh-CN"
	case strings.HasPrefix(first, "en"):
		return "en"
	}
	return ""
}
