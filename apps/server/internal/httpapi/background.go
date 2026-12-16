package httpapi

import (
	"context"
	"log"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/usagestats"
)

// backgroundJob is work the server runs by itself for as long as it serves.
// Each job is one goroutine, so its work never overlaps itself.
type backgroundJob struct {
	name string
	run  func(ctx context.Context)
}

// backgroundJobs is every job the server starts by itself. The ones that
// reach a third-party service are integrationStarters, which consult the
// integrations switch themselves.
func (s *Server) backgroundJobs() []backgroundJob {
	jobs := []backgroundJob{
		{"stale-sessions", s.ReconcileStaleSessions},
		{"feishu-gateway-maintenance", s.feishuGateway.Run},
		{"resource-leases", s.runResourceLeases},
		{"preview-route-check", s.runPreviewRouteCheck},
		{"session-event-compaction", s.runSessionEventCompaction},
		{"usage-request-retention", func(ctx context.Context) {
			recorder := s.hub.usageStats
			if recorder == nil {
				return
			}
			everyAfter(ctx, usagestats.RetentionSweepInterval, nil, func(ctx context.Context) {
				if _, err := recorder.DeleteExpiredRequests(ctx); err != nil && ctx.Err() == nil {
					log.Printf("usage request retention: %v", err)
				}
			})
		}},
		{"usage-history-backfill", func(ctx context.Context) {
			if s.hub.usageStats == nil {
				return
			}
			if err := s.hub.usageStats.Backfill(ctx, usagestats.BackfillOptions{}); err != nil && ctx.Err() == nil {
				log.Printf("usage history backfill: %v", err)
			}
		}},
		{"session-inbox", func(ctx context.Context) {
			everyAfter(ctx, sessions.InboxPumpInterval, s.sessionService.InboxKicks(), s.sessionService.PumpInbox)
		}},
		{"session-alerts", func(ctx context.Context) {
			everyAfter(ctx, sessionAlertPumpInterval, nil, func(ctx context.Context) {
				s.sessionAlerts.Pump(ctx, time.Now().UTC())
			})
		}},
		{"item-signals", func(ctx context.Context) {
			everyAfter(ctx, itemSignalPumpInterval, nil, s.assistant.PumpItemSignals)
		}},
		// The one item escalator (DEV-422): its changes, rechecks and sweep.
		{"item-watch", s.assistant.WatchItems},
		{"session-retries", func(ctx context.Context) {
			everyAfter(ctx, sessionRetryPumpInterval, nil, func(ctx context.Context) {
				s.sessionRetries.Pump(ctx, time.Now().UTC())
			})
		}},
		{"pending-turn-failures", func(ctx context.Context) {
			everyFromNow(ctx, pendingFailureSweepInterval, nil, func(ctx context.Context) {
				s.maintainPendingTurnFailures(ctx)
				s.closeQuestionsOfGoneSessions(ctx)
			})
		}},
		{"pending-needs-you", s.runNeedsYouMaintenance},
		{"item-waits", func(ctx context.Context) {
			everyAfter(ctx, itemWaitSweepInterval, nil, s.sweepItemWaits)
		}},
		{"chat-queue-steers", func(ctx context.Context) {
			everyFromNow(ctx, chatSteerPumpInterval, nil, s.pumpChatSteers)
		}},
		// Once at start: open requests recorded while no sink could carry them.
		{"person-notice-backfill", s.noticeOpenItemsOfEveryone},
		{"person-notices", func(ctx context.Context) {
			everyFromNow(ctx, personNoticePumpInterval, nil, s.pumpPersonNotices)
		}},
		// Not an integration: moves run with FOUNDRY_INTEGRATIONS=off too.
		{"workspace-migrations", s.runWorkspaceMigrations},
		{"device-removals", func(ctx context.Context) {
			everyAfter(ctx, deviceRemovalPurgeInterval, s.deviceRemovals.kicks(), s.purgeRemovedDevices)
		}},
	}
	if s.messageChannels != nil {
		jobs = append(jobs, backgroundJob{"message-channel-dispatch", func(ctx context.Context) {
			everyFromNow(ctx, 2*time.Second, nil, s.messageChannels.Dispatch)
		}}, backgroundJob{"message-channel-workspaces", func(ctx context.Context) {
			everyFromNow(ctx, time.Minute, nil, s.ensureMessageChannelWorkspaces)
		}}, backgroundJob{"message-channel-prune", func(ctx context.Context) {
			everyFromNow(ctx, time.Hour, nil, s.pruneMessageChannels)
		}})
	}
	for _, job := range s.assistant.Jobs() {
		if job.OnKick != nil {
			jobs = append(jobs, backgroundJob{job.Name, func(ctx context.Context) {
				if job.AtStart {
					job.Run(ctx)
				}
				everyWithKick(ctx, job.Interval, job.Kick, job.Run, job.OnKick)
			}})
			continue
		}
		every := everyAfter
		if job.AtStart {
			every = everyFromNow
		}
		jobs = append(jobs, backgroundJob{job.Name, func(ctx context.Context) { every(ctx, job.Interval, job.Kick, job.Run) }})
	}
	for _, starter := range s.integrationStarters() {
		jobs = append(jobs, backgroundJob{starter.name, starter.start})
	}
	return jobs
}

// StartBackground starts every background job. stop ends them and returns
// once each has returned, so nothing still uses the store after it.
func (s *Server) StartBackground(ctx context.Context) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	if err := s.restoreModelAdmission(ctx); err != nil {
		log.Printf("model admission: restore active attempts: %v", err)
	}
	if err := s.restoreAdmissionHealth(ctx); err != nil {
		log.Printf("model admission: restore account health: %v", err)
	}
	if err := s.restoreMemberHealth(ctx, time.Now().UTC()); err != nil {
		log.Printf("member health: restore rate-limit breakers: %v", err)
	}
	var running sync.WaitGroup
	running.Add(1)
	go func() {
		defer running.Done()
		s.settleAllClosedItemCards(ctx)
	}()
	for _, job := range s.backgroundJobs() {
		running.Add(1)
		go func() {
			defer running.Done()
			job.run(ctx)
		}()
	}
	return func() {
		cancel()
		running.Wait()
	}
}

// everyFromNow runs work at once and then every interval, or sooner when
// kick fires, until ctx ends.
func everyFromNow(ctx context.Context, interval time.Duration, kick <-chan struct{}, work func(context.Context)) {
	work(ctx)
	everyAfter(ctx, interval, kick, work)
}

// everyAfter runs work every interval, or sooner when kick fires, until ctx
// ends; the first run is an interval (or a kick) away.
func everyAfter(ctx context.Context, interval time.Duration, kick <-chan struct{}, work func(context.Context)) {
	everyWithKick(ctx, interval, kick, work, work)
}

func everyWithKick(ctx context.Context, interval time.Duration, kick <-chan struct{}, work, onKick func(context.Context)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			work(ctx)
		case <-kick:
			onKick(ctx)
		}
	}
}

// workGroup runs and counts the goroutines the server starts beside requests
// and device connections, so shutdown can wait for them before the store
// closes. Unlike a sync.WaitGroup it may be waited on while work is still
// being started, and once stopped it starts nothing more.
type workGroup struct {
	// ctx ends when the group stops; work that waits or retries watches it.
	ctx    context.Context
	cancel context.CancelFunc
	// parent, when set, runs the group's work and stops it with its own.
	parent *workGroup

	mu      sync.Mutex
	stopped bool
	running int
	// idle is closed while nothing runs.
	idle chan struct{}
}

func newWorkGroup(parent *workGroup) *workGroup {
	base := context.Background()
	if parent != nil {
		base = parent.ctx
	}
	ctx, cancel := context.WithCancel(base)
	idle := make(chan struct{})
	close(idle)
	return &workGroup{ctx: ctx, cancel: cancel, parent: parent, idle: idle}
}

// Go runs work in a goroutine of its own and reports whether it started:
// once the group or its parent stopped, nothing starts.
func (g *workGroup) Go(work func()) bool {
	g.mu.Lock()
	if g.stopped {
		g.mu.Unlock()
		return false
	}
	if g.running == 0 {
		g.idle = make(chan struct{})
	}
	g.running++
	g.mu.Unlock()
	run := func() {
		defer g.finish()
		work()
	}
	if g.parent == nil {
		go run()
		return true
	}
	if g.parent.Go(run) {
		return true
	}
	g.finish()
	return false
}

func (g *workGroup) finish() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.running--
	if g.running == 0 {
		close(g.idle)
	}
}

// Wait returns once nothing the group started is running.
func (g *workGroup) Wait() {
	g.mu.Lock()
	idle := g.idle
	g.mu.Unlock()
	<-idle
}

// Stop starts nothing more, ends the group's context and waits, until ctx
// ends, for the work still running.
func (g *workGroup) Stop(ctx context.Context) error {
	g.mu.Lock()
	g.stopped = true
	idle := g.idle
	g.mu.Unlock()
	g.cancel()
	select {
	case <-idle:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
