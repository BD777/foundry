package httpapi

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const (
	// sessionViewList is the view of a session list read (?view=list): what a
	// list draws. Full opening prompts stay with the session's own read.
	sessionViewList = "list"
	// sessionListPromptRunes is how much of a prompt a list row carries.
	sessionListPromptRunes = 2000
)

// requestedSessionView reads ?view= of a session list: "" (the full rows) or
// sessionViewList.
func requestedSessionView(r *http.Request) (string, error) {
	view := strings.TrimSpace(r.URL.Query().Get("view"))
	if view != "" && view != sessionViewList {
		return "", fmt.Errorf("view must be %q", sessionViewList)
	}
	return view, nil
}

// sessionListView shapes list rows for view: the one place that decides what
// a list view leaves out. In the list view a prompt that repeats its input's
// is dropped (withoutRepeatedPrompts) and each prompt keeps its first
// sessionListPromptRunes characters; promptTruncated says a cut was made, and
// the full text is read from the session itself. Archived rows (the archive
// view, archivedOnly) draw no prompt at all, so they carry none.
func sessionListView(sessions []store.AgentSession, view string, archivedOnly bool) []store.AgentSession {
	if view != sessionViewList {
		return sessions
	}
	if archivedOnly {
		return limitSessionPrompts(sessions, 0)
	}
	return limitSessionPrompts(withoutRepeatedPrompts(sessions), sessionListPromptRunes)
}

// limitSessionPrompts cuts every session's prompt and input prompt to
// maxRunes characters, on a character boundary. With 0 they are dropped.
func limitSessionPrompts(sessions []store.AgentSession, maxRunes int) []store.AgentSession {
	for index := range sessions {
		session := &sessions[index]
		session.Prompt, session.PromptTruncated = promptPreview(session.Prompt, maxRunes)
		session.Input.Prompt, session.Input.PromptTruncated = promptPreview(session.Input.Prompt, maxRunes)
	}
	return sessions
}

// promptPreview is the first maxRunes characters of text, and whether text
// was longer.
func promptPreview(text string, maxRunes int) (string, bool) {
	// A text of at most maxRunes bytes has at most maxRunes characters.
	if len(text) <= maxRunes {
		return text, false
	}
	count := 0
	for offset := range text {
		if count == maxRunes {
			return text[:offset], true
		}
		count++
	}
	return text, false
}

// withoutRepeatedPrompts drops a summary's opening prompt where its input
// repeats it: clients read the input's.
func withoutRepeatedPrompts(sessions []store.AgentSession) []store.AgentSession {
	for index := range sessions {
		if sessions[index].Prompt == sessions[index].Input.Prompt {
			sessions[index].Prompt = ""
		}
	}
	return sessions
}
