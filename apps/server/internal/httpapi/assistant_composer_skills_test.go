package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestAssistantComposerSkills(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	if err := f.server.store.SetWorkspaceKind(ctx, agent.WorkspaceID, store.WorkspaceKindPersonalAgent); err != nil {
		t.Fatal(err)
	}
	promote := func(name string) store.PromotedSkill {
		t.Helper()
		body, _ := comparisonArchive(t, map[string]string{"SKILL.md": "---\nname: " + name + "\n---\n"})
		skill, _, err := f.server.store.AddPromotedSkillRevision(ctx,
			store.PromoteSkillInput{DeviceID: "dev_alice", Root: "/skills", DirName: name}, name, "Fixture skill", body, 1)
		if err != nil {
			t.Fatal(err)
		}
		return skill
	}
	projectSkill, inherited, unused := promote("release-check"), promote("report-default"), promote("library-only")
	if err := f.server.store.SetWorkspaceSkills(ctx, store.SetWorkspaceSkillsInput{WorkspaceID: "ws_alice", SkillIDs: []string{projectSkill.ID}}); err != nil {
		t.Fatal(err)
	}
	if err := f.server.store.SetUserDefaultSkills(ctx, f.aliceID, []string{inherited.ID}); err != nil {
		t.Fatal(err)
	}

	path := "/api/assistants/" + agent.ID + "/composer-skills"
	get := func(suffix string) store.AssistantComposerSkills {
		t.Helper()
		reply := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path+suffix, ""))
		expectStatus(t, reply, http.StatusOK, "skill catalog")
		var result store.AssistantComposerSkills
		if err := json.Unmarshal(reply.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	main := get("")
	if main.WorkspaceID != agent.WorkspaceID || !slices.ContainsFunc(main.Native, func(skill workspaceSkillSummary) bool {
		return skill.Name == "assistant-projects"
	}) {
		t.Fatalf("unexpected native skills: %+v", main)
	}
	for _, skill := range main.Native {
		if skill.ID == projectSkill.ID || skill.ID == inherited.ID || skill.ID == unused.ID {
			t.Fatalf("unexpected native entry: %+v", skill)
		}
	}
	index := slices.IndexFunc(main.Projects, func(project store.AssistantComposerProject) bool { return project.ID == "ws_alice" })
	if index < 0 {
		t.Fatalf("workspace missing: %+v", main.Projects)
	}
	project := main.Projects[index]
	want, err := resolveWorkspaceSkills(ctx, f.server.store, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]string, 0, len(project.Skills))
	for _, skill := range project.Skills {
		got = append(got, skill.ID)
	}
	slices.Sort(got)
	wantIDs := make([]string, 0, len(want.Refs))
	for _, skill := range want.Refs {
		wantIDs = append(wantIDs, skill.SkillID)
	}
	slices.Sort(wantIDs)
	if !slices.Equal(got, wantIDs) || !slices.Contains(got, projectSkill.ID) || !slices.Contains(got, inherited.ID) {
		t.Fatalf("catalog %v differs from workspace resolution %v", got, wantIDs)
	}

	item, err := f.server.store.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant,
		store.PersonalAgentListItem{AssistantID: agent.ID, UserID: f.aliceID, Text: "Check release", HomeWorkspaceID: "ws_alice"})
	if err != nil {
		t.Fatal(err)
	}
	inItem := get("?itemId=" + item.ID)
	if !slices.ContainsFunc(inItem.Projects, func(project store.AssistantComposerProject) bool {
		return project.ID == "ws_alice" && slices.ContainsFunc(project.Skills, func(skill workspaceSkillSummary) bool {
			return skill.ID == projectSkill.ID
		})
	}) {
		t.Fatalf("item home skill missing: %+v", inItem.Projects)
	}
	for _, project := range inItem.Projects {
		if project.ID != "ws_alice" && len(project.Skills) > 0 {
			t.Fatalf("out-of-scope item skills: %+v", project)
		}
	}
	request := f.as(f.alice, http.MethodGet, path, "")
	first := doAuthCall(t, f.handler, request)
	etag := first.Header().Get("ETag")
	if etag == "" || !strings.Contains(first.Header().Get("Server-Timing"), "desc=hit") {
		t.Fatalf("expected a warm scoped catalog, headers: %v", first.Header())
	}
	conditional := func() authCall {
		req := f.as(f.alice, http.MethodGet, path, "")
		req.headers = map[string]string{"If-None-Match": etag}
		return req
	}
	expectStatus(t, doAuthCall(t, f.handler, conditional()), http.StatusNotModified, "checked persisted catalog")

	if err := f.server.store.SetWorkspaceSkills(ctx, store.SetWorkspaceSkillsInput{WorkspaceID: "ws_alice", SkillIDs: []string{unused.ID}}); err != nil {
		t.Fatal(err)
	}
	f.server.projectionsChanged("ws_alice", fieldWorkspaceSkillBindings)
	changed := doAuthCall(t, f.handler, conditional())
	expectStatus(t, changed, http.StatusOK, "stale ETag after skill update")
	if !strings.Contains(changed.Body.String(), unused.ID) || !strings.Contains(changed.Header().Get("Server-Timing"), "desc=miss") {
		t.Fatalf("skill mutation failed to invalidate the catalog: %v %s", changed.Header(), changed.Body)
	}

	if err := f.server.store.SetWorkspaceMember(ctx, "ws_alice", f.aliceID, store.WorkspaceRoleViewer, f.aliceID); err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(get("").Projects, func(project store.AssistantComposerProject) bool { return project.ID == "ws_alice" }) {
		t.Fatal("revoked workspace membership leaked to the cached catalog")
	}
	if err := f.server.store.SetWorkspaceMember(ctx, "ws_alice", f.aliceID, store.WorkspaceRoleOwner, f.aliceID); err != nil {
		t.Fatal(err)
	}
	get("") // Warm the fully authorized scope before revoking the Assistant's grant.
	pkg, err := f.server.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	if err != nil {
		t.Fatal(err)
	}
	pkg.Workspaces.Exclude = append(pkg.Workspaces.Exclude, "ws_alice")
	if _, err := f.server.store.SavePermissionPackage(ctx, pkg); err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(get("").Projects, func(project store.AssistantComposerProject) bool { return project.ID == "ws_alice" }) {
		t.Fatal("excluded workspace leaked to the catalog")
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, path, "")), http.StatusNotFound, "another person's Assistant")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path+"?itemId=missing", "")), http.StatusNotFound, "unknown item")
}

func TestAssistantComposerCatalogCoalescesAndInvalidatesFill(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var cache composerCatalogCache
	key := composerCatalogKey{user: "alice", assistant: "assistant"}
	version := cache.version()
	entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var calls atomic.Int32
	build := func(context.Context) (store.AssistantComposerSkills, error) {
		if calls.Add(1) == 1 {
			close(entered)
		}
		<-release
		return store.AssistantComposerSkills{WorkspaceID: "home"}, nil
	}
	go func() {
		_, err := cache.fill(ctx, key, "scope", version, build)
		finished <- err
	}()
	<-entered
	waiter, cancel := context.WithCancel(ctx)
	cancel()
	_, err := cache.fill(waiter, key, "scope", version, build)
	if !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Errorf("canceled waiter must share the fill, got %v and %d builds", err, calls.Load())
	}
	cache.invalidate()
	close(release)
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	if _, ok := cache.get(key, "scope", cache.version()); ok {
		t.Fatal("invalidated fill repopulated the catalog")
	}
}
