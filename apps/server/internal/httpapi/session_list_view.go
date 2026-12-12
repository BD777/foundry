package httpapi

import "github.com/foundry-dev/foundry/apps/server/internal/store"

// sessionListViewList is the `view=list` of GET /api/agent-sessions: rows a
// list draws, without the text of what was asked.
const sessionListViewList = "list"

// validSessionListView says whether view names a view of the session list; the
// empty view is the full rows every other reader (MCP tools, the CLI, devices)
// gets.
func validSessionListView(view string) bool {
	return view == "" || view == sessionListViewList
}

// sessionListView shapes the rows of a session list for the view asked. It is
// the one place that decides what a list view leaves out: the opening prompt
// and the latest input's prompt (the bulk of a list's bytes), with every
// other field as in the full row. Other views of the list extend it here.
func sessionListView(sessions []store.AgentSession, view string) []store.AgentSession {
	if view != sessionListViewList {
		return sessions
	}
	for index := range sessions {
		sessions[index].Prompt = ""
		sessions[index].Input.Prompt = ""
	}
	return sessions
}
