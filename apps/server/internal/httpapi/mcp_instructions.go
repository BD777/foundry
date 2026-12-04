package httpapi

import (
	"context"
	"net/http"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

const mcpInstructionsMaxChars = 512

// mcpInstructions is the MCP initialize result's instructions. It states the
// server's purpose and hard boundaries; the foundry skill holds how and when
// to use the tools. Only facts no tool or variable carries are added: who
// else uses the caller's device system account.
func (s *Server) mcpInstructions(ctx context.Context, actor Actor) string {
	return s.mcpInstructionsForRequest(ctx, nil, actor)
}

func (s *Server) mcpInstructionsForRequest(ctx context.Context, r *http.Request, actor Actor) string {
	instructions := "Foundry runs Claude Code, Codex and Antigravity sessions on people's devices and exposes MCP tools for sessions, workspaces, devices and connected accounts. The foundry skill contains usage guidance. Connected accounts reach services through Foundry; login/logout/profile-switch commands are disabled, and missing access is re-authorized in Foundry Connectors."
	if s.mcpCompactSurface(ctx, r, actor) {
		instructions += " More tools: foundry_tools(op=search/call)."
	}
	if names := s.sharedSystemAccountNames(ctx, actor); len(names) > 0 {
		instructions = appendSharedSystemAccount(instructions, names)
	}
	return instructions
}

func appendSharedSystemAccount(instructions string, names []string) string {
	remaining := mcpInstructionsMaxChars - utf8.RuneCountInString(instructions) - 1
	if shared := textcut.Excerpt(sharedSystemAccountInstruction(names), remaining); shared != "" {
		instructions += "\n" + shared
	}
	return instructions
}

// sharedSystemAccountInstruction names the other people on the device's
// system account, so an agent never assumes what is there is private.
func sharedSystemAccountInstruction(names []string) string {
	return "This device's system account is shared with " + joinNames(names) + "; its files and Claude/Codex sign-ins are not private."
}

// sharedSystemAccountNames are the other people whose devices use the
// system account of the caller's session's device; none for a caller that
// is not a session.
func (s *Server) sharedSystemAccountNames(ctx context.Context, actor Actor) []string {
	if !actor.Agent() {
		return nil
	}
	session, err := s.store.GetAgentSessionRecord(ctx, actor.Identity.SessionID)
	if err != nil || session.DeviceID == "" {
		return nil
	}
	return s.sharedAccountDevices(ctx)[session.DeviceID]
}
