package httpapi

import (
	"context"
	"log"
	"slices"
	"sync"
	"time"
)

// projectFileWriteDelay gathers the workspace changes one rewrite of the
// assistants' project files answers. A device reconnecting reports each of
// its workspaces in turn, and a restart reconnects every device.
const projectFileWriteDelay = 2 * time.Second

// projectFileWrites coalesces rewrites of assistants' project files (DEV-395).
// Each rewrite recomputes the assistant's prompt input across all its
// workspaces, so one per changed workspace and assistant was a storm: 221 in
// the minute after a restart, and 40% of the Server's CPU in steady state.
// Changes mark their workspace; one pass at a time, after the delay, writes
// each affected assistant once. A change during a pass gets the next pass.
type projectFileWrites struct {
	mu      sync.Mutex
	pending map[string]bool
	running bool

	delay time.Duration
	// write rewrites the project files of the assistants whose people read
	// any of the workspaces.
	write func(ctx context.Context, workspaceIDs []string)
	// spawn runs the pass off the caller's path; false when the server
	// stops and runs nothing more.
	spawn func(func()) bool
}

func (w *projectFileWrites) mark(ctx context.Context, workspaceID string) {
	w.mu.Lock()
	if w.pending == nil {
		w.pending = map[string]bool{}
	}
	w.pending[workspaceID] = true
	if w.running {
		w.mu.Unlock()
		return
	}
	w.running = true
	w.mu.Unlock()
	if !w.spawn(func() { w.drain(ctx) }) {
		w.mu.Lock()
		w.running = false
		w.mu.Unlock()
	}
}

func (w *projectFileWrites) drain(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			w.mu.Lock()
			w.running = false
			w.mu.Unlock()
			return
		case <-time.After(w.delay):
		}
		w.mu.Lock()
		workspaces := make([]string, 0, len(w.pending))
		for id := range w.pending {
			workspaces = append(workspaces, id)
		}
		w.pending = nil
		if len(workspaces) == 0 {
			w.running = false
			w.mu.Unlock()
			return
		}
		w.mu.Unlock()
		slices.Sort(workspaces)
		passCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		w.write(passCtx, workspaces)
		cancel()
	}
}

// queueAssistantProjectFiles rewrites each affected assistant's project
// summary files after a digest changed, off the caller's path, together with
// the other changes of the moment (projectFileWrites).
func (s *Server) queueAssistantProjectFiles(workspaceID string) {
	if s.assistant == nil || s.hub == nil {
		return
	}
	s.projectFiles.once.Do(func() {
		s.projectFiles.writes = &projectFileWrites{
			delay: projectFileWriteDelay,
			write: s.refreshAssistantProjectFiles,
			spawn: s.hub.work.Go,
		}
	})
	s.projectFiles.writes.mark(s.hub.work.ctx, workspaceID)
}

// refreshAssistantProjectFiles writes the project files of every assistant
// whose person can read one of the workspaces, once each. Each writer
// removes files of projects its assistant no longer covers (archived or
// outside its package).
func (s *Server) refreshAssistantProjectFiles(ctx context.Context, workspaceIDs []string) {
	written := map[string]bool{}
	for _, workspaceID := range workspaceIDs {
		readers, err := (digestSources{s}).Readers(ctx, workspaceID)
		if err != nil {
			continue
		}
		for _, reader := range readers {
			agents, err := s.store.ListAssistants(ctx, reader.UserID)
			if err != nil {
				continue
			}
			for _, agent := range agents {
				if written[agent.ID] {
					continue
				}
				written[agent.ID] = true
				if err := s.assistant.WriteProjectFiles(ctx, agent); err != nil {
					log.Printf("assistant %s: write project files after %d workspaces changed: %v", agent.ID, len(workspaceIDs), err)
				}
			}
		}
	}
}
