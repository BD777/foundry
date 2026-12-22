package httpapi

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const (
	homeReportsDefaultLimit = 50
	homeReportsMaxLimit     = 200
)

// GET /api/personal-agent/home-reports (and /api/assistants/{assistant}/…):
// the reports items made to the person that Foundry delivered to the
// Assistant home (PA-36), oldest first, each with the item it is signed with
// and the person's replies to it in the item's conversation.
func (s *Server) handleAssistantHomeReports(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	since := strings.TrimSpace(query.Get("since"))
	if since != "" {
		at, err := time.Parse(time.RFC3339, since)
		if err != nil {
			writeError(w, http.StatusBadRequest, "since must be an RFC 3339 time")
			return
		}
		since = at.UTC().Format(time.RFC3339Nano)
	}
	limit := homeReportsDefaultLimit
	if value := strings.TrimSpace(query.Get("limit")); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 1 || parsed > homeReportsMaxLimit {
			writeError(w, http.StatusBadRequest, "limit must be between 1 and 200")
			return
		}
		limit = parsed
	}
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	reports, err := s.assistant.HomeReports(ctx, agent, since, limit)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	// A reply is a message in the item's conversation that quotes the
	// report (its annotation names the report's event).
	replies := map[string][]store.PersonalAgentHomeReportReply{}
	read := map[string]bool{}
	for _, report := range reports {
		itemID := report.Event.ItemID
		if itemID == "" || read[itemID] {
			continue
		}
		read[itemID] = true
		entries, err := s.store.ListPersonalAgentConversationInbox(ctx, agent.ID, itemID, 200)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		for _, entry := range entries {
			for _, annotation := range entry.Annotations {
				replies[annotation.SourceEventID] = append(replies[annotation.SourceEventID],
					store.PersonalAgentHomeReportReply{InboxID: entry.ID, At: entry.CreatedAt})
			}
		}
	}
	out := store.PersonalAgentHomeReports{Reports: make([]store.PersonalAgentHomeReport, 0, len(reports))}
	for _, report := range reports {
		event, detail := report.Event, report.Event.Detail
		view := store.PersonalAgentHomeReport{ID: event.ID, ItemID: event.ItemID, ItemTitle: report.ItemTitle, At: event.At,
			Replies: replies[event.ID], Author: store.PersonalAgentHomeReportAuthorItem}
		if event.Actor == store.PersonalAgentActorFoundry {
			view.Author = store.PersonalAgentHomeReportAuthorFoundry
		}
		if detail != nil {
			view.Note, view.Refs, view.SessionID, view.InputID, view.Notice = detail.Note, detail.Refs, detail.SessionID, detail.InputID, detail.Notice
		}
		out.Reports = append(out.Reports, view)
	}
	writeResult(w, out, nil)
}
