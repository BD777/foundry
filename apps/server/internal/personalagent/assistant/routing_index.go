package assistant

import (
	"cmp"
	"context"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

const (
	routingWorkspaceBytes = 2048
	routingItemBytes      = 2048
	routingItemLimit      = 8
)

// homeRoutingIndex replaces the existing managed index only in the private
// assistant workspace. Message-channel workspaces keep their project-only index.
func (s *Service) homeRoutingIndex(ctx context.Context, agent store.PersonalAgent, input prompt.Input, files []personalagent.WorkspaceFile) []personalagent.WorkspaceFile {
	index := s.readRoutingIndex(ctx, agent, input.Now, input.Workspaces, input.ProjectMentions, input.Devices)
	for i := range files {
		if files[i].Path == prompt.ProjectIndexPath {
			files[i].Content = index
			break
		}
	}
	return files
}

// Item timeline updates refresh the private copy through the same coalescing
// window as item files. Each new run also takes its own current snapshot.
func (s *Service) flushRoutingIndex(assistantID string) {
	p := &s.itemFiles
	p.mu.Lock()
	delete(p.routingPending, assistantID)
	p.mu.Unlock()

	s.projectFileWrites.Lock(assistantID)
	defer s.projectFileWrites.Unlock(assistantID)
	ctx, cancel := context.WithTimeout(context.Background(), itemFileWriteTimeout)
	defer cancel()
	if err := s.writeRoutingIndex(ctx, assistantID); err != nil {
		log.Printf("assistant %s: refresh routing index: %v", assistantID, err)
	}
}

func (s *Service) writeRoutingIndex(ctx context.Context, assistantID string) error {
	agent, err := s.store.GetAssistant(ctx, assistantID)
	if err != nil {
		return err
	}
	if !s.devices.Connected(agent.HomeDeviceID) {
		return nil
	}
	home, err := s.store.GetWorkspace(ctx, agent.WorkspaceID)
	if err != nil {
		return err
	}
	// Item changes don't justify rebuilding the project digests. Recheck
	// current membership before projecting even cached project facts.
	records, err := s.store.ListWorkspaceDigests(ctx, agent.UserID)
	if err != nil {
		return err
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return err
	}
	records = slices.DeleteFunc(records, func(record store.WorkspaceDigestRecord) bool {
		return roles[record.Digest.WorkspaceID] == ""
	})
	records, err = s.filterWorkspaceCandidates(ctx, agent, records)
	if err != nil {
		return err
	}
	workspaces := make([]store.WorkspaceDigest, 0, len(records))
	for _, record := range records {
		workspaces = append(workspaces, record.Digest)
	}
	mentions, err := s.projectMentions(ctx, workspaces)
	if err != nil {
		return err
	}
	devices, err := s.ComputersFor(ctx, agent)
	if err != nil {
		return err
	}
	return s.devices.WriteWorkspaceFile(ctx, home, prompt.ProjectIndexPath, s.readRoutingIndex(ctx, agent, time.Now(), workspaces, mentions, devices))
}

func (s *Service) readRoutingIndex(ctx context.Context, agent store.PersonalAgent, now time.Time, workspaces []store.WorkspaceDigest, mentions map[string][]workspacedigest.Mention, devices []store.DeviceDigest) string {
	page, err := s.store.ListPersonalAgentItemPage(ctx, agent.ID, store.PersonalAgentItemFilter{Limit: routingItemLimit})
	workspaces = slices.Clone(workspaces)
	for i := range workspaces {
		workspaces[i].DeviceOnline = s.devices.Connected(workspaces[i].DeviceID)
	}
	return routingIndex(now, workspaces, mentions, devices, page, err == nil)
}

func routingIndex(now time.Time, workspaces []store.WorkspaceDigest, mentions map[string][]workspacedigest.Mention, devices []store.DeviceDigest, page store.PersonalAgentItemPage, itemsAvailable bool) string {
	projects := make([]store.WorkspaceDigest, 0, len(workspaces))
	allowed := make(map[string]bool, len(workspaces))
	for _, w := range workspaces {
		if w.Archived || w.Unavailable {
			continue
		}
		projects = append(projects, w)
		allowed[w.WorkspaceID] = true
	}
	slices.SortFunc(projects, func(a, b store.WorkspaceDigest) int {
		return cmp.Or(cmp.Compare(b.PersonActiveAt, a.PersonActiveAt), cmp.Compare(a.Name, b.Name), cmp.Compare(a.WorkspaceID, b.WorkspaceID))
	})
	var out strings.Builder
	fmt.Fprintf(&out, "# Routing facts\nSnapshot: %s UTC. Project names in the mention index describe where they occur.\n\n## Workspaces\n", now.UTC().Format("2006-01-02 15:04:05"))
	sectionStart := out.Len()
	for _, w := range projects {
		state := "offline"
		if w.DeviceOnline {
			state = "online"
		}
		row := fmt.Sprintf("- %s (%s) · %s (%s) %s", indexText(w.Name, 45), w.WorkspaceID, indexText(w.DeviceLabel, 32), w.DeviceID, state)
		if w.PersonActiveAt != "" {
			row += " · last personal chat " + w.PersonActiveAt
		}
		if names := mentions[w.WorkspaceID]; len(names) > 0 {
			terms := make([]string, 0, min(3, len(names)))
			for _, name := range names[:min(3, len(names))] {
				terms = append(terms, indexText(name.Term, 32))
			}
			row += " · indexed mentions " + strings.Join(terms, ", ")
		}
		if out.Len()-sectionStart+len(row)+1 > routingWorkspaceBytes {
			out.WriteString("- More workspaces are available in the project tools.\n")
			break
		}
		out.WriteString(row + "\n")
	}
	if accounts := workspacedigest.AnyComputerAccounts(devices); len(accounts) > 0 {
		names := workspacedigest.NameList(accounts, workspacedigest.DisplayNames(accounts))
		fmt.Fprintf(&out, "\nAccounts usable from any computer: %s\n", textcut.Excerpt(names, 100))
	}
	out.WriteString("\n## Open items\n")
	if !itemsAvailable {
		out.WriteString("Item snapshot unavailable.\n")
		return out.String()
	}
	sectionStart = out.Len()
	for _, item := range page.Items {
		if item.HomeWorkspaceID != "" && !allowed[item.HomeWorkspaceID] {
			continue
		}
		row := fmt.Sprintf("- %s (%s, intent revision %d)", indexText(item.Text, 72), item.ID, item.IntentRevision)
		if item.HomeWorkspaceID != "" {
			row += " · home " + item.HomeWorkspaceID
		}
		if item.Plan != nil && item.Plan.WaitingFor != "" {
			row += " · waiting " + indexText(item.Plan.WaitingFor, 90)
		}
		helpers := page.Helpers[item.ID]
		for i, count := len(helpers)-1, 0; i >= 0 && count < 2; i-- {
			h := helpers[i]
			if h.SessionID != "" && allowed[h.WorkspaceID] {
				row += fmt.Sprintf(" · helper %s (%s, %s)", h.SessionID, h.WorkspaceID, h.Status)
				count++
			}
		}
		if out.Len()-sectionStart+len(row)+1 > routingItemBytes {
			out.WriteString("- More items are available in read_list.\n")
			return out.String()
		}
		out.WriteString(row + "\n")
	}
	if page.NextOffset != 0 {
		out.WriteString("- More items are available in read_list.\n")
	}
	return out.String()
}

func indexText(value string, limit int) string {
	return fmt.Sprintf("%q", textcut.Excerpt(strings.Join(strings.Fields(value), " "), limit))
}
