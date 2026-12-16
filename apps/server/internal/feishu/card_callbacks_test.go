package feishu

import (
	"context"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestCardCallbackStatusOf(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	day := 24 * time.Hour
	for _, test := range []struct {
		name      string
		callbacks store.FeishuCardCallbacks
		want      CardCallbackStatus
	}{
		{"nothing sent, nothing pressed", store.FeishuCardCallbacks{}, CardCallbacksUnknown},
		{"button cards sent, never a press", store.FeishuCardCallbacks{LastButtonCardAt: now.Add(-time.Hour), UnansweredSince: now.Add(-20 * day)}, CardCallbacksNotReceiving},
		{"a press, nothing unanswered since", store.FeishuCardCallbacks{LastButtonCardAt: now.Add(-2 * day), LastCallbackAt: now.Add(-day)}, CardCallbacksWorking},
		{"a press, cards unanswered for a few days", store.FeishuCardCallbacks{LastButtonCardAt: now, UnansweredSince: now.Add(-3 * day), LastCallbackAt: now.Add(-4 * day)}, CardCallbacksWorking},
		{"a press, then cards unanswered past the limit", store.FeishuCardCallbacks{LastButtonCardAt: now, UnansweredSince: now.Add(-15 * day), LastCallbackAt: now.Add(-16 * day)}, CardCallbacksNotReceiving},
		{"a press without any card sent by this server", store.FeishuCardCallbacks{LastCallbackAt: now.Add(-day)}, CardCallbacksWorking},
	} {
		if got := CardCallbackStatusOf(test.callbacks, now); got != test.want {
			t.Errorf("%s: status = %s, want %s", test.name, got, test.want)
		}
	}
}

func TestConsoleAppURL(t *testing.T) {
	t.Parallel()
	for baseURL, want := range map[string]string{
		"":                           "https://open.feishu.cn/app/cli_x",
		"https://open.feishu.cn/":    "https://open.feishu.cn/app/cli_x",
		"https://open.larksuite.com": "https://open.larksuite.com/app/cli_x",
	} {
		if got := ConsoleAppURL(baseURL, "cli_x"); got != want {
			t.Errorf("ConsoleAppURL(%q) = %q, want %q", baseURL, got, want)
		}
	}
}

// A notice card with buttons marks the app as waiting for presses; any press
// that comes back on the app's connection, even one the bot refuses, shows the
// subscription works and clears the wait.
func TestCardCallbacksFollowButtonCardsAndPresses(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()

	health := f.manager.CardCallbacks(ctx, f.person.ID, "asst_person")
	if len(health) != 1 || health[0].AppID != "cli_x" || health[0].Status != CardCallbacksUnknown ||
		health[0].ConsoleURL != "https://open.feishu.cn/app/cli_x" || health[0].LastButtonCardAt != "" {
		t.Fatalf("before any card: %+v, want cli_x unknown with its console page", health)
	}

	notice := openNotice("question", "收起来", "保留")
	notice.UserID, notice.State = f.person.ID, store.NoticeSending
	if _, err := f.manager.SendNotice(ctx, notice); err != nil {
		t.Fatal(err)
	}
	health = f.manager.CardCallbacks(ctx, f.person.ID, "asst_person")
	if len(health) != 1 || health[0].Status != CardCallbacksNotReceiving || health[0].LastButtonCardAt == "" || health[0].LastCallbackAt != "" {
		t.Fatalf("after a button card: %+v, want not_receiving", health)
	}

	f.pressNotice("evt_stranger", "ou_stranger", "oc_dm", "om_card", map[string]string{"foundry": cardActionMarker, "op": cardActionNotice, "noticeId": "pn_1", "option": "0"}, nil)
	health = f.manager.CardCallbacks(ctx, f.person.ID, "asst_person")
	if len(health) != 1 || health[0].Status != CardCallbacksWorking || health[0].LastCallbackAt == "" {
		t.Fatalf("after a press: %+v, want working", health)
	}
	stored, err := f.db.FeishuCardCallbacks(ctx, "cli_x")
	if err != nil || !stored.UnansweredSince.IsZero() {
		t.Fatalf("stored = %+v, %v; want the wait cleared", stored, err)
	}

	// A closed notice's card has no buttons and leaves the wait alone.
	closed := notice
	closed.State = store.NoticeAnswered
	if _, err := f.manager.SendNotice(ctx, closed); err != nil {
		t.Fatal(err)
	}
	if stored, _ := f.db.FeishuCardCallbacks(ctx, "cli_x"); !stored.UnansweredSince.IsZero() {
		t.Fatalf("a card without buttons started a wait: %+v", stored)
	}
}
