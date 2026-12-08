package sqlitestore

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func openGuideStore(t *testing.T) *Store {
	t.Helper()
	db, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func guideEdit(expected int, summary string, apply func(*store.ModelGuide) error) store.ModelGuideEdit {
	return store.ModelGuideEdit{
		ExpectedRevision: expected, ChangeSummary: summary, Apply: apply,
		UpdatedBy: store.ModelGuideUpdater{UserID: "user_a", Name: "Alice", SessionID: "sess_a"},
	}
}

func TestModelGuideUpsertKeepsRevisionSnapshots(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)

	created, saved, err := db.EditModelGuide(ctx, "user_a", "deepseek-flash", guideEdit(0, "first", func(g *store.ModelGuide) error {
		g.DisplayName, g.Sections.Summary = "DeepSeek Flash", "Cheap and fast."
		g.Aliases = []store.ModelGuideAlias{{ProviderKind: "api", ProviderID: "tokenhub", Runtime: "codex", Model: "deepseek-v4.1-flash-1017"}}
		return nil
	}))
	if err != nil || !saved || created.Revision != 1 || created.UpdatedBy.SessionID != "sess_a" {
		t.Fatalf("created = %+v saved %v err %v", created, saved, err)
	}
	if _, saved, err = db.EditModelGuide(ctx, "user_a", "deepseek-flash", guideEdit(1, "same", func(g *store.ModelGuide) error {
		g.Sections.Summary = "Cheap and fast."
		return nil
	})); err != nil || saved {
		t.Fatalf("unchanged edit saved %v err %v", saved, err)
	}
	second, saved, err := db.EditModelGuide(ctx, "user_a", "deepseek-flash", guideEdit(1, "pitfall seen in sess_x", func(g *store.ModelGuide) error {
		g.Sections.Pitfalls = "- Stops at the first failing test."
		return nil
	}))
	if err != nil || !saved || second.Revision != 2 || second.Sections.Summary != "Cheap and fast." || len(second.Aliases) != 1 {
		t.Fatalf("second = %+v saved %v err %v", second, saved, err)
	}

	first, err := db.GetModelGuideRevision(ctx, "user_a", "deepseek-flash", 1)
	if err != nil || first.ChangeSummary != "first" || first.Snapshot.Sections.Pitfalls != "" || first.Snapshot.Revision != 1 {
		t.Fatalf("revision 1 = %+v, %v", first, err)
	}
	latest, err := db.GetModelGuideRevision(ctx, "user_a", "deepseek-flash", 2)
	if err != nil || latest.Snapshot.Sections.Pitfalls == "" || len(latest.Snapshot.Aliases) != 1 {
		t.Fatalf("revision 2 = %+v, %v", latest, err)
	}
	history, err := db.ListModelGuideRevisions(ctx, "user_a", "deepseek-flash")
	if err != nil || len(history) != 2 || history[0].Revision != 2 || history[0].ChangeSummary != "pitfall seen in sess_x" || history[0].UpdatedBy.Name != "Alice" {
		t.Fatalf("history = %+v, %v", history, err)
	}
	if _, err := db.GetModelGuideRevision(ctx, "user_a", "deepseek-flash", 3); !errors.Is(err, store.ErrModelGuideRevisionNotFound) {
		t.Fatalf("missing revision = %v", err)
	}
	if _, err := db.GetModelGuide(ctx, "user_b", "deepseek-flash"); !errors.Is(err, store.ErrModelGuideNotFound) {
		t.Fatalf("another owner = %v", err)
	}
}

func TestModelGuideValidationAndAliasConflicts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	named := func(name string) func(*store.ModelGuide) error {
		return func(g *store.ModelGuide) error { g.DisplayName = name; return nil }
	}
	if _, _, err := db.EditModelGuide(ctx, "user_a", "Bad Id", guideEdit(0, "x", named("x"))); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("bad id = %v", err)
	}
	if _, _, err := db.EditModelGuide(ctx, "user_a", "long", guideEdit(0, "x", func(g *store.ModelGuide) error {
		g.DisplayName, g.Sections.Avoid = "Long", strings.Repeat("- one\n", 9)
		return nil
	})); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("nine bullets = %v", err)
	}
	if _, err := db.GetModelGuide(ctx, "user_a", "long"); !errors.Is(err, store.ErrModelGuideNotFound) {
		t.Fatalf("rejected guide was saved: %v", err)
	}

	alias := store.ModelGuideAlias{ProviderKind: "api", ProviderID: "relay", Model: "Flash"}
	if _, _, err := db.EditModelGuide(ctx, "user_a", "one", guideEdit(0, "x", func(g *store.ModelGuide) error {
		g.DisplayName, g.Aliases = "One", []store.ModelGuideAlias{alias}
		return nil
	})); err != nil {
		t.Fatal(err)
	}
	clash := alias
	clash.Model = "flash"
	_, _, err := db.EditModelGuide(ctx, "user_a", "two", guideEdit(0, "x", func(g *store.ModelGuide) error {
		g.DisplayName, g.Aliases = "Two", []store.ModelGuideAlias{clash}
		return nil
	}))
	if !errors.Is(err, store.ErrModelGuideAliasTaken) || !strings.Contains(err.Error(), "one") {
		t.Fatalf("alias clash = %v", err)
	}
	if _, err := db.GetModelGuide(ctx, "user_a", "two"); !errors.Is(err, store.ErrModelGuideNotFound) {
		t.Fatalf("clashing guide was saved: %v", err)
	}
	if _, _, err := db.EditModelGuide(ctx, "user_b", "two", guideEdit(0, "x", func(g *store.ModelGuide) error {
		g.DisplayName, g.Aliases = "Two", []store.ModelGuideAlias{clash}
		return nil
	})); err != nil {
		t.Fatalf("another owner may use the alias: %v", err)
	}
}

func TestModelGuideResolveByAliasAndSuggestedID(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	for id, aliases := range map[string][]store.ModelGuideAlias{
		"flash": {{Model: "deepseek-flash"}, {ProviderKind: "api", ProviderID: "relay", Runtime: "codex", Model: "DeepSeek/Flash"}},
		"other": {{ProviderKind: "api", ProviderID: "relay", Model: "deepseek-flash"}},
	} {
		aliases := aliases
		if _, _, err := db.EditModelGuide(ctx, "user_a", id, guideEdit(0, "x", func(g *store.ModelGuide) error {
			g.DisplayName, g.Aliases = id, aliases
			return nil
		})); err != nil {
			t.Fatal(err)
		}
	}
	guide, alias, found, err := db.ResolveModelGuide(ctx, "user_a", store.ModelGuideAlias{
		ProviderKind: "api", ProviderID: "relay", Runtime: "codex", Model: "deepseek-flash"})
	if err != nil || !found || guide.ID != "other" || alias.ProviderID != "relay" {
		t.Fatalf("most specific alias = %+v %+v %v %v", guide.ID, alias, found, err)
	}
	guide, _, found, err = db.ResolveModelGuide(ctx, "user_a", store.ModelGuideAlias{ProviderKind: "subscription", ProviderID: "x", Model: "DEEPSEEK-FLASH"})
	if err != nil || !found || guide.ID != "flash" {
		t.Fatalf("wildcard alias, any case = %v %v %v", guide.ID, found, err)
	}
	guide, _, found, err = db.ResolveModelGuide(ctx, "user_a", store.ModelGuideAlias{Model: "deepseek/flash"})
	if err != nil || !found || guide.ID != "flash" {
		t.Fatalf("unconstrained target = %v %v %v", guide.ID, found, err)
	}
	if _, _, found, err = db.ResolveModelGuide(ctx, "user_b", store.ModelGuideAlias{Model: "deepseek-flash"}); err != nil || found {
		t.Fatalf("another owner found = %v, %v", found, err)
	}
	for model, want := range map[string]string{
		"deepseek-v4.1-flash-1017": "deepseek-v4.1-flash-1017",
		"DeepSeek/Flash Preview":   "flash-preview",
		"  claude-opus-4_1 ":       "claude-opus-4-1",
	} {
		if got := store.SuggestedModelGuideID(model); got != want || !store.ValidModelGuideID(got) {
			t.Fatalf("SuggestedModelGuideID(%q) = %q, want %q", model, got, want)
		}
	}
}

func TestModelObservationsAppendOnlyAndPaged(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	if _, err := db.AppendModelObservation(ctx, "user_a", store.ModelObservation{GuideID: "missing", Body: "x"}); !errors.Is(err, store.ErrModelGuideNotFound) {
		t.Fatalf("observation on a missing guide = %v", err)
	}
	if _, _, err := db.EditModelGuide(ctx, "user_a", "flash", guideEdit(0, "x", func(g *store.ModelGuide) error { g.DisplayName = "Flash"; return nil })); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{"first", "second", "third"} {
		if _, err := db.AppendModelObservation(ctx, "user_a", store.ModelObservation{
			GuideID: "flash", Body: body, SessionIDs: []string{"sess_1", " "}, AuthorSessionID: "sess_a"}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Millisecond)
	}
	if _, err := db.AppendModelObservation(ctx, "user_a", store.ModelObservation{GuideID: "flash", Body: " "}); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("empty observation = %v", err)
	}
	page, total, err := db.ListModelObservations(ctx, store.ModelObservationFilter{OwnerUserID: "user_a", GuideID: "flash", Limit: 2})
	if err != nil || total != 3 || len(page) != 2 || page[0].Body != "third" || len(page[0].SessionIDs) != 1 || page[0].AuthorSessionID != "sess_a" {
		t.Fatalf("page = %+v total %d err %v", page, total, err)
	}
	if _, total, _ = db.ListModelObservations(ctx, store.ModelObservationFilter{OwnerUserID: "user_b", GuideID: "flash"}); total != 0 {
		t.Fatalf("another owner's total = %d", total)
	}
}

func TestModelUsageSumsWorkerRequestsOfAliases(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	now := time.Now().UTC()
	record := func(id, session, parent, entry, profile, model string, at time.Time, output, generation, request int64, estimated bool) {
		t.Helper()
		if err := db.RecordUsage(ctx, store.UsageRecord{Requests: []store.UsageRequest{{
			RequestID: id, SessionID: session, InputID: "in_" + id, UserID: "user_a", ParentSessionID: parent,
			Entry: entry, At: formatTime(at), Runtime: "codex", ProfileID: profile, Model: model,
			OutputTokens: output, GenerationMs: generation, RequestMs: request, TimingEstimated: estimated,
		}}}); err != nil {
			t.Fatal(err)
		}
	}
	record("r1", "sess_w1", "sess_p", store.UsageEntryChatChild, "relay", "Flash", now.Add(-time.Hour), 100, 1000, 2000, false)
	record("r2", "sess_w1", "sess_p", store.UsageEntryChatChild, "relay", "flash", now.Add(-time.Hour), 300, 1000, 4000, false)
	record("r3", "sess_w2", "", store.UsageEntryIssue, "relay", "flash", now.Add(-time.Hour), 50, 500, 0, true)
	record("r4", "sess_chat", "", store.UsageEntryChat, "relay", "flash", now.Add(-time.Hour), 10, 0, 0, false)
	record("r5", "sess_old", "sess_p", store.UsageEntryChatChild, "relay", "flash", now.Add(-40*24*time.Hour), 10, 10, 10, false)
	record("r6", "sess_w3", "sess_p", store.UsageEntryChatChild, "elsewhere", "flash", now.Add(-time.Hour), 10, 10, 10, false)

	usage, err := db.ModelUsage(ctx, now.AddDate(0, 0, -30), "user_a", []store.ModelUsageTarget{{ProfileID: "relay", Runtime: "codex", Model: "flash"}})
	if err != nil {
		t.Fatal(err)
	}
	if usage.WorkerSessions != 2 || usage.Requests != 4 || usage.TimedRequests != 2 || usage.RequestMs != 6000 ||
		usage.ThroughputTokens != 400 || usage.GenerationMs != 2000 {
		t.Fatalf("usage = %+v", usage)
	}
	anyProvider, err := db.ModelUsage(ctx, now.AddDate(0, 0, -30), "user_a", []store.ModelUsageTarget{{Model: "flash"}})
	if err != nil || anyProvider.WorkerSessions != 3 {
		t.Fatalf("usage without a provider = %+v, %v", anyProvider, err)
	}
}

func TestModelGuideCASAndFreeFormTaskNotes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	create := guideEdit(0, "create", func(g *store.ModelGuide) error {
		g.DisplayName = "Flash"
		g.TaskNotes = map[string][]string{"  Review  PASS  ": {"Check the diff."}}
		return nil
	})
	if _, _, err := db.EditModelGuide(ctx, "user_a", "flash", create); err != nil {
		t.Fatal(err)
	}
	type result struct {
		guide store.ModelGuide
		saved bool
		err   error
	}
	results := make(chan result, 2)
	start := make(chan struct{})
	for _, summary := range []string{"First editor", "Second editor"} {
		go func() {
			<-start
			guide, saved, err := db.EditModelGuide(ctx, "user_a", "flash", guideEdit(1, summary, func(g *store.ModelGuide) error {
				g.Sections.Summary = summary
				return nil
			}))
			results <- result{guide, saved, err}
		}()
	}
	close(start)
	first, second := <-results, <-results
	if second.saved {
		first, second = second, first
	}
	if !first.saved || first.err != nil || second.saved || !errors.Is(second.err, store.ErrModelGuideConflict) ||
		first.guide.Revision != 2 || second.guide.Revision != 2 || first.guide.Sections.Summary != second.guide.Sections.Summary {
		t.Fatalf("concurrent edits = %+v %+v", first, second)
	}
	guide, err := db.GetModelGuide(ctx, "user_a", "flash")
	if err != nil || len(guide.TaskNotes["review-pass"]) != 1 {
		t.Fatalf("normalized task notes: %+v %v", guide, err)
	}
	_, _, err = db.EditModelGuide(ctx, "user_a", "flash", guideEdit(2, "duplicate", func(g *store.ModelGuide) error {
		g.TaskNotes["Review Pass"] = []string{"A duplicate label."}
		return nil
	}))
	if !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("duplicate task note edit: %v", err)
	}
}

func TestModelGuideTaskStatsExactInputAndAliasDeduplication(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	const owner = "user_a"
	for id, aliases := range map[string][]store.ModelGuideAlias{
		"flash": {{Model: "flash"}, {Model: "Flash", ProviderID: "relay", Runtime: "codex"}, {Model: "flash-alt"}},
		"other": {{Model: "current"}},
	} {
		if _, _, err := db.EditModelGuide(ctx, owner, id, guideEdit(0, "stats fixture", func(g *store.ModelGuide) error {
			g.DisplayName, g.Aliases = id, aliases
			return nil
		})); err != nil {
			t.Fatal(err)
		}
	}
	seedSession := func(id, task, model string) {
		t.Helper()
		session := store.AgentSession{ID: id, CreatedByUserID: owner, Provider: "claude", ProfileID: "current", Model: model,
			Input: store.SessionInput{ID: "input", TaskType: task}, Status: "completed", StartedAt: "2026-12-08T04:00:00Z"}
		payload, err := json.Marshal(session)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.conn().ExecContext(ctx, `INSERT INTO agent_sessions
   (id, workspace_id, agent_id, device_id, provider, status, payload_json, created_at, updated_at)
   VALUES (?, 'ws', 'agent', 'device', ?, ?, ?, ?, ?)`, id, session.Provider, session.Status, payload, session.StartedAt, session.StartedAt); err != nil {
			t.Fatal(err)
		}
	}
	seedSession("observed", "review", "current")
	seedSession("untagged", "", "current")
	seedSession("unmetered", "review", "flash-alt")
	usage := func(session, input string) {
		t.Helper()
		if err := db.RecordUsage(ctx, store.UsageRecord{Turn: &store.UsageTurn{
			UserID: owner, SessionID: session, InputID: input, Runtime: "codex", ProfileID: "relay", Model: "flash",
			DurationMs: 100, OutputTokens: 20, UsageReported: true, Entry: store.UsageEntryChatChild,
			StartedAt: "2026-12-08T04:00:00Z", EndedAt: "2026-12-08T04:00:00.100Z", Outcome: store.UsageOutcomeFailed,
		}}); err != nil {
			t.Fatal(err)
		}
	}
	usage("observed", "old")
	usage("observed", "input")
	usage("observed", "input")
	usage("untagged", "input")
	failure := store.AgentSessionEvent{ID: "429", SessionID: "observed", At: "2026-12-08T04:00:00Z", Level: "error", Detail: "API Error: 429 Too Many Requests",
		Metadata: &store.AgentSessionEventMetadata{WorkerFailure: &store.WorkerFailure{InputID: "input", Code: "model_rate_limit", Version: 1}}}
	for _, id := range []string{"429", "429-duplicate"} {
		failure.ID = id
		payload, err := json.Marshal(failure)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.conn().ExecContext(ctx, `INSERT INTO agent_session_events (id,session_id,level,payload_json,created_at) VALUES (?,?,?,?,?)`,
			id, failure.SessionID, failure.Level, payload, failure.At); err != nil {
			t.Fatal(err)
		}
	}
	stats, err := db.ModelGuideTaskStats(ctx, owner, "flash")
	if err != nil || len(stats) != 2 {
		t.Fatalf("stats = %+v, %v", stats, err)
	}
	if stats[0] != (store.ModelGuideTaskStats{Runtime: "claude", TaskType: "review", Sessions: 1, Attempts: 1, Completed: 1}) {
		t.Fatalf("unmetered stats = %+v", stats[0])
	}
	if stats[1] != (store.ModelGuideTaskStats{Runtime: "codex", TaskType: "review", Sessions: 1, Attempts: 1, Failed: 1, TimedAttempts: 1, MeteredAttempts: 1, DurationMs: 100, Tokens: 20, Observed429S: 1}) {
		t.Fatalf("observed stats = %+v", stats[1])
	}
	other, err := db.ModelGuideTaskStats(ctx, owner, "other")
	if err != nil || len(other) != 0 {
		t.Fatalf("current model was substituted for metered model: %+v %v", other, err)
	}
	if err := db.recordSessionModelInput(ctx, "observed", store.SessionInput{
		ID: "old", TaskType: "implementation", At: "2026-12-08T03:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}
	historical, err := db.ModelGuideTaskStats(ctx, owner, "flash")
	if err != nil || len(historical) != 3 {
		t.Fatalf("historical stats = %+v, %v", historical, err)
	}
	for _, group := range historical {
		if group.TaskType == "implementation" {
			if group.Runtime != "codex" || group.Attempts != 1 || group.Tokens != 20 || group.Observed429S != 0 {
				t.Fatalf("historical input group = %+v", group)
			}
			return
		}
	}
	t.Fatal("historical input lost its task type")
}

func TestModelGuideCapsAndLegacyObservation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	_, _, err := db.EditModelGuide(ctx, "user_a", "flash", guideEdit(0, "guide", func(g *store.ModelGuide) error {
		g.DisplayName, g.Sections.Summary = "Flash", strings.Repeat("快", store.MaxModelGuideSummary)
		return nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = db.EditModelGuide(ctx, "user_a", "flash", guideEdit(1, "oversize", func(g *store.ModelGuide) error {
		g.Sections.Summary += "快"
		return nil
	}))
	if !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("oversize summary = %v", err)
	}
	taskLabel := strings.Repeat("查", store.MaxModelTaskTypeLength)
	if label, err := store.NormalizeModelTaskType("  " + taskLabel + "  "); err != nil || label != taskLabel {
		t.Fatalf("task type at character cap: %q %v", label, err)
	}
	if _, err := store.NormalizeModelTaskType(taskLabel + "看"); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("oversize task type = %v", err)
	}
	if _, err := store.NormalizeModelTaskNotes(map[string][]string{"review": {"1", "2", "3"}}); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("oversize task notes = %v", err)
	}
	if _, err := db.AppendModelObservation(ctx, "user_a", store.ModelObservation{
		GuideID: "flash", Body: strings.Repeat("快", store.MaxModelObservationBody+1),
	}); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("oversize observation = %v", err)
	}
	if _, err := db.AppendModelObservation(ctx, "user_a", store.ModelObservation{
		GuideID: "flash", Body: "Too many references.", SessionIDs: []string{"1", "2", "3", "4", "5", "6"},
	}); !errors.Is(err, store.ErrModelGuideInvalid) {
		t.Fatalf("oversize evidence = %v", err)
	}
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO model_observations (id,owner_user_id,guide_id,body,created_at)
		VALUES ('legacy','user_a','flash',?,'2026-12-08T04:00:00Z')`, strings.Repeat("旧", 1200)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(ctx, `CREATE TABLE model_task_vocabulary (
		owner_user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, task_types_json TEXT NOT NULL
	)`); err != nil {
		t.Fatal(err)
	}
	if err := db.setupModelGuides(ctx); err != nil {
		t.Fatal(err)
	}
	var vocabularyTables int
	if err := db.reader().QueryRowContext(ctx, `SELECT count(*) FROM sqlite_schema
		WHERE type = 'table' AND name = 'model_task_vocabulary'`).Scan(&vocabularyTables); err != nil || vocabularyTables != 0 {
		t.Fatalf("obsolete vocabulary table count = %d, %v", vocabularyTables, err)
	}
	page, total, err := db.ListModelObservations(ctx, store.ModelObservationFilter{OwnerUserID: "user_a", GuideID: "flash"})
	if err != nil || total != 1 || len(page) != 1 || page[0].Body != strings.Repeat("旧", 1200) || page[0].TaskType != "" {
		t.Fatalf("legacy observation total=%d count=%d err=%v", total, len(page), err)
	}
}

func TestModelGuideTaskStatsRecordsRetryAndSwitch(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	const owner = "user_a"
	if _, _, err := db.EditModelGuide(ctx, owner, "flash", guideEdit(0, "attempt fixture", func(g *store.ModelGuide) error {
		g.DisplayName, g.Aliases = "Flash", []store.ModelGuideAlias{{Model: "flash"}}
		return nil
	})); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	session := store.AgentSession{ID: "attempts", CreatedByUserID: owner, Provider: "codex", ProfileID: "relay",
		Model: "flash", Input: store.SessionInput{ID: "first", TaskType: "review", At: formatTime(now)},
		DispatchID: "first", Status: "queued"}
	if err := db.saveAgentSession(ctx, session, now, now); err != nil {
		t.Fatal(err)
	}
	if err := db.recordSessionModelInput(ctx, session.ID, session.Input); err != nil {
		t.Fatal(err)
	}
	reserve := func(at time.Time) {
		t.Helper()
		q := modeladmission.Query{Attempt: modeladmission.SessionAttempt(session), Now: at, TaskType: session.Input.TaskType,
			Binding: modeladmission.Binding{Key: store.ModelProviderSettingsKey{OwnerUserID: owner, ProfileID: "relay"},
				ProfileID: "relay", Runtime: "codex", Model: "flash"}}
		if ok, err := db.ReserveModelAdmission(ctx, q, false); err != nil || !ok {
			t.Fatalf("reserve attempt: %v, %v", ok, err)
		}
	}
	reserve(now)
	session.DispatchID = "retry"
	if err := db.saveAgentSession(ctx, session, now, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	reserve(now.Add(time.Second))
	session.Status = "completed"
	if err := db.saveAgentSession(ctx, session, now, now.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	session.Input = store.SessionInput{ID: "switched", TaskType: "review", At: formatTime(now.Add(3 * time.Second))}
	session.DispatchID, session.Status, session.Model = session.Input.ID, "queued", "other-model"
	if err := db.saveAgentSession(ctx, session, now, now.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := db.recordSessionModelInput(ctx, session.ID, session.Input); err != nil {
		t.Fatal(err)
	}
	stats, err := db.ModelGuideTaskStats(ctx, owner, "flash")
	if err != nil || len(stats) != 1 || stats[0].Attempts != 2 || stats[0].Sessions != 1 ||
		stats[0].Failed != 1 || stats[0].Completed != 1 || stats[0].SwitchedAway != 1 || stats[0].TimedAttempts != 2 {
		t.Fatalf("retried and switched stats = %+v (%v)", stats, err)
	}
}

func TestModelGuideResolveLinksRequestedAndReportedModel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	const owner = "user_a"
	limen := store.ModelGuideAlias{ProviderKind: "environment", ProviderID: "limen_default", Runtime: "claude"}
	for id, model := range map[string]string{"haiku-guide": "haiku", "opus-guide": "claude-opus-5-5"} {
		alias := limen
		alias.Model = model
		if _, _, err := db.EditModelGuide(ctx, owner, id, guideEdit(0, "identity fixture", func(g *store.ModelGuide) error {
			g.DisplayName, g.Aliases = id, []store.ModelGuideAlias{alias}
			return nil
		})); err != nil {
			t.Fatal(err)
		}
	}
	recordUsage := func(requested, reported string) {
		t.Helper()
		if err := db.RecordUsage(ctx, store.UsageRecord{Turn: &store.UsageTurn{
			UserID: owner, SessionID: "usage-" + requested, InputID: "input", Runtime: "claude", ProfileID: "limen_default",
			RequestedModel: requested, Model: reported, DurationMs: 100, OutputTokens: 20, UsageReported: true,
			Entry: store.UsageEntryChatChild, StartedAt: "2026-12-08T04:00:00Z", EndedAt: "2026-12-08T04:00:00.100Z",
			Outcome: store.UsageOutcomeFailed,
		}}); err != nil {
			t.Fatal(err)
		}
	}
	recordUsage("haiku", "claude-haiku-5-5")
	recordUsage("opus", "claude-opus-5-5")

	resolve := func(model string) string {
		t.Helper()
		target := limen
		target.Model = model
		guide, _, found, err := db.ResolveModelGuide(ctx, owner, target)
		if err != nil {
			t.Fatal(err)
		}
		if !found {
			return ""
		}
		return guide.ID
	}
	// Input bound to the requested alias, guide lists the reported id.
	if got := resolve("opus"); got != "opus-guide" {
		t.Fatalf("requested alias opus -> %q, want opus-guide", got)
	}
	// Input bound to the reported id, guide lists the requested alias.
	if got := resolve("claude-haiku-5-5"); got != "haiku-guide" {
		t.Fatalf("reported id claude-haiku-5-5 -> %q, want haiku-guide", got)
	}
	if got := resolve("claude-sonnet-5-5"); got != "" {
		t.Fatalf("unlinked model matched %q", got)
	}
	if got := resolve("haiku"); got != "haiku-guide" {
		t.Fatalf("exact alias haiku -> %q, want haiku-guide", got)
	}
}

func TestModelGuideTaskStatsFollowsReportedModelIdentity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	const owner = "user_a"
	alias := store.ModelGuideAlias{ProviderKind: "environment", ProviderID: "limen_default", Runtime: "claude", Model: "haiku"}
	if _, _, err := db.EditModelGuide(ctx, owner, "haiku-guide", guideEdit(0, "stats identity fixture", func(g *store.ModelGuide) error {
		g.DisplayName, g.Aliases = "haiku-guide", []store.ModelGuideAlias{alias}
		return nil
	})); err != nil {
		t.Fatal(err)
	}
	session := store.AgentSession{ID: "alias-run", CreatedByUserID: owner, Provider: "claude", ProfileID: "limen_default", Model: "haiku",
		Input: store.SessionInput{ID: "input", TaskType: "review-label"}, Status: "completed", StartedAt: "2026-12-08T04:00:00Z"}
	payload, err := json.Marshal(session)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO agent_sessions
   (id, workspace_id, agent_id, device_id, provider, status, payload_json, created_at, updated_at)
   VALUES (?, 'ws', 'agent', 'device', ?, ?, ?, ?, ?)`, session.ID, session.Provider, session.Status, payload, session.StartedAt, session.StartedAt); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordUsage(ctx, store.UsageRecord{Turn: &store.UsageTurn{
		UserID: owner, SessionID: session.ID, InputID: "input", Runtime: "claude", ProfileID: "limen_default",
		RequestedModel: "haiku", Model: "claude-haiku-5-5", DurationMs: 100, OutputTokens: 20, UsageReported: true,
		Entry: store.UsageEntryChatChild, StartedAt: "2026-12-08T04:00:00Z", EndedAt: "2026-12-08T04:00:00.100Z",
		Outcome: store.UsageOutcomeFailed,
	}}); err != nil {
		t.Fatal(err)
	}
	stats, err := db.ModelGuideTaskStats(ctx, owner, "haiku-guide")
	if err != nil {
		t.Fatal(err)
	}
	if len(stats) != 1 || stats[0].TaskType != "review-label" || stats[0].Sessions != 1 {
		t.Fatalf("reported-id turn stats for alias guide = %+v", stats)
	}
	other, err := db.ModelGuideTaskStats(ctx, owner, "missing-guide")
	if err != nil || len(other) != 0 {
		t.Fatalf("turn counted for a guide that does not name it: %+v %v", other, err)
	}
}

func seedGuideSession(t *testing.T, db *Store, owner, id, task, model string) {
	t.Helper()
	session := store.AgentSession{ID: id, CreatedByUserID: owner, Provider: "claude", ProfileID: "limen_default", Model: model,
		Input: store.SessionInput{ID: "input", TaskType: task}, Status: "completed", StartedAt: "2026-12-08T04:00:00Z"}
	payload, err := json.Marshal(session)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(context.Background(), `INSERT INTO agent_sessions
   (id, workspace_id, agent_id, device_id, provider, status, payload_json, created_at, updated_at)
   VALUES (?, 'ws', 'agent', 'device', ?, ?, ?, ?, ?)`, id, session.Provider, session.Status, payload, session.StartedAt, session.StartedAt); err != nil {
		t.Fatal(err)
	}
}

func recordGuideTurn(t *testing.T, db *Store, owner, session, requested, served string) {
	t.Helper()
	if err := db.RecordUsage(context.Background(), store.UsageRecord{Turn: &store.UsageTurn{
		UserID: owner, SessionID: session, InputID: "input", Runtime: "claude", ProfileID: "limen_default",
		RequestedModel: requested, Model: served, DurationMs: 100, OutputTokens: 20, UsageReported: true,
		Entry: store.UsageEntryChatChild, StartedAt: "2026-12-08T04:00:00Z", EndedAt: "2026-12-08T04:00:00.100Z",
		Outcome: store.UsageOutcomeCompleted,
	}}); err != nil {
		t.Fatal(err)
	}
}

func TestModelGuideStatTaskTypesMatchTaskStats(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	const owner = "user_a"
	for _, id := range []string{"haiku", "sonnet"} {
		alias := store.ModelGuideAlias{ProviderKind: "environment", ProviderID: "limen_default", Runtime: "claude", Model: id}
		if _, _, err := db.EditModelGuide(ctx, owner, id, guideEdit(0, "labels fixture", func(g *store.ModelGuide) error {
			g.DisplayName, g.Aliases = id, []store.ModelGuideAlias{alias}
			return nil
		})); err != nil {
			t.Fatal(err)
		}
	}
	seedGuideSession(t, db, owner, "free-label", "acceptance-file-write", "haiku")
	seedGuideSession(t, db, owner, "other-guide", "review", "sonnet")
	seedGuideSession(t, db, owner, "untagged", "", "haiku")
	recordGuideTurn(t, db, owner, "free-label", "haiku", "claude-haiku-5-5")
	recordGuideTurn(t, db, owner, "other-guide", "sonnet", "claude-sonnet-5-5")
	recordGuideTurn(t, db, owner, "untagged", "haiku", "claude-haiku-5-5")
	labels, err := db.ModelGuideStatTaskTypes(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(labels["haiku"], []string{"acceptance-file-write"}) || !slices.Equal(labels["sonnet"], []string{"review"}) || len(labels) != 2 {
		t.Fatalf("task labels by guide = %+v", labels)
	}
	for guide, want := range labels {
		stats, err := db.ModelGuideTaskStats(ctx, owner, guide)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, group := range stats {
			got = append(got, group.TaskType)
		}
		if !slices.Equal(got, want) {
			t.Fatalf("guide %s: stats labels %v differ from list labels %v", guide, got, want)
		}
	}
}

func TestModelGuideTaskStatsKeepDispatchedAliasWhenServedByAnotherModel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	const owner = "user_a"
	for _, id := range []string{"haiku", "sonnet"} {
		alias := store.ModelGuideAlias{ProviderKind: "environment", ProviderID: "limen_default", Runtime: "claude", Model: id}
		if _, _, err := db.EditModelGuide(ctx, owner, id, guideEdit(0, "plan mode fixture", func(g *store.ModelGuide) error {
			g.DisplayName, g.Aliases = id, []store.ModelGuideAlias{alias}
			return nil
		})); err != nil {
			t.Fatal(err)
		}
	}
	// Claude Code serves a haiku dispatch in plan mode with Sonnet, so one
	// served id answers to two requested aliases.
	seedGuideSession(t, db, owner, "plan-mode", "review", "haiku")
	seedGuideSession(t, db, owner, "real-sonnet", "review", "sonnet")
	recordGuideTurn(t, db, owner, "plan-mode", "haiku", "claude-sonnet-5-5")
	recordGuideTurn(t, db, owner, "real-sonnet", "sonnet", "claude-sonnet-5-5")
	for guide, sessions := range map[string]int{"haiku": 1, "sonnet": 1} {
		stats, err := db.ModelGuideTaskStats(ctx, owner, guide)
		if err != nil {
			t.Fatal(err)
		}
		if len(stats) != 1 || stats[0].Sessions != sessions || stats[0].Attempts != 1 {
			t.Fatalf("guide %s stats = %+v, want its own single attempt", guide, stats)
		}
	}
}

func TestModelGuideTaskLabelsDoNotScanEverySession(t *testing.T) {
	t.Parallel()
	db := openGuideStore(t)
	query := modelGuideAttemptSources + ` ) SELECT task_type FROM tagged`
	rows, err := db.conn().QueryContext(context.Background(), "EXPLAIN QUERY PLAN "+query, "[]", "user_a", "user_a")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if !strings.Contains(strings.Join(plan, "\n"), "idx_agent_sessions_task_type") {
		t.Fatalf("tagged sessions are found by scanning every session: %v", plan)
	}
}

func TestUsageRequestsPlanUsesOwnerModelIndex(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := openGuideStore(t)
	// The guide facts scan of one owner's requests for a model since a time.
	const query = `SELECT COUNT(*) FROM usage_requests WHERE at >= ? AND user_id = ? AND (lower(model) = lower(?) AND (? = '' OR profile_id = ?) AND (? = '' OR runtime = ?))`
	rows, err := db.conn().QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, formatTime(time.Now().UTC().AddDate(0, 0, -30)), "user_a", "flash", "", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(plan, func(detail string) bool {
		return strings.Contains(detail, "idx_usage_requests_user_model_at")
	}) {
		t.Fatalf("guide usage scans the table instead of the owner-model index: %v", plan)
	}
}
