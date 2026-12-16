package feishu

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The test notice carries one button whose press calls back with the probe
// op and its id, under the assistant's marker; its words pass Feishu's
// content audit as they are. Once pressed it shows when Foundry got the press,
// and no button.
func TestNoticeProbeCardHasItsButton(t *testing.T) {
	t.Parallel()
	card := BuildNoticeProbeCard("probe_1", "zh")
	tree := noticeTestCard(t, card)
	if tree["schema"] != "2.0" {
		t.Fatalf("schema = %v, want 2.0", tree["schema"])
	}
	for _, want := range []string{
		`"content":"测试通知"`, "[测试] Foundry 通知联调", `"content":"按钮能用"`,
		`"type":"callback"`, `"foundry":"personal_agent"`, `"op":"notice_probe"`, `"probeId":"probe_1"`,
	} {
		if !strings.Contains(card, want) {
			t.Fatalf("probe card lacks %s:\n%s", want, card)
		}
	}
	if AuditSafeText(card) != card || auditSafeContent(card) != card {
		t.Fatalf("the probe card is rewritten for the content audit:\n%s", card)
	}
	if english := BuildNoticeProbeCard("probe_1", "en"); !strings.Contains(english, `"content":"Buttons work"`) || !strings.Contains(english, "Test notice") {
		t.Fatalf("english probe card = %s", english)
	}

	at := time.Date(2026, 12, 16, 8, 30, 0, 0, time.UTC)
	received := BuildNoticeProbeReceivedCard("zh", at)
	for _, want := range []string{
		"✅ 按钮回调已打通，Foundry 已收到 · ", "local_datetime millisecond='1797409800000' format_type='date_num'", `"template":"green"`,
	} {
		if !strings.Contains(received, want) {
			t.Fatalf("received card lacks %s:\n%s", want, received)
		}
	}
	if strings.Contains(received, "notice_probe") || strings.Contains(received, `"tag":"button"`) {
		t.Fatalf("the received card still has its button:\n%s", received)
	}
	if auditSafeContent(received) != received {
		t.Fatalf("the received card is rewritten for the content audit:\n%s", received)
	}
}

// recordedChanges keeps what the store announced to the person's browsers.
type recordedChanges struct {
	mu      sync.Mutex
	changes map[string][]store.AccountData
}

func (r *recordedChanges) AccountDataChanged(userID, _ string, data ...store.AccountData) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.changes == nil {
		r.changes = map[string][]store.AccountData{}
	}
	r.changes[userID] = append(r.changes[userID], data...)
}
func (r *recordedChanges) AssistantItemsSeen(string, ...string) {}
func (r *recordedChanges) SessionWorkChanged(string, string)    {}

// take returns and forgets how often notifyInstances was announced to userID.
func (r *recordedChanges) take(userID string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	count := 0
	for _, data := range r.changes[userID] {
		if data == store.AccountDataNotifyInstances {
			count++
		}
	}
	delete(r.changes, userID)
	return count
}

// The test notice goes out as a button card and a test notice, and the
// person's settings hear of it. A press by the paired person proves the
// callbacks: it is recorded, the card says so in place, the settings hear of
// it, and no notice or item is touched. A press by anyone else settles nothing
// on the card, though it still proves the subscription.
func TestNoticeProbePressRecordsAndUpdatesTheCard(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	changes := &recordedChanges{}
	f.db.ObserveLiveChanges(changes)
	desk := &fakeNoticeDesk{outcome: NoticeAnswered}
	open := openNotice("question", "收起来", "保留")
	open.State, open.ProviderMessageID = store.NoticeSent, "card_notice"
	f.notice(t, desk, open)

	messageID, err := f.manager.SendNoticeProbe(ctx, f.person.ID, "asst_person", "probe_1")
	if err != nil || messageID == "" {
		t.Fatalf("send = %q, %v; want the card's id", messageID, err)
	}
	sent := f.bot.sentCards()
	if len(sent) != 1 || sent[0].to != "oc_dm" || !strings.Contains(sent[0].card, `"op":"notice_probe"`) {
		t.Fatalf("sent = %+v, want the probe card in the direct chat", sent)
	}
	health := f.manager.CardCallbacks(ctx, f.person.ID, "asst_person")
	if len(health) != 1 || health[0].Status != CardCallbacksNotReceiving || health[0].LastProbeAt == "" || health[0].LastButtonCardAt == "" {
		t.Fatalf("after the test notice: %+v, want a button card and a test notice", health)
	}
	if changes.take(f.person.ID) == 0 {
		t.Fatal("the test notice was not announced to the person's settings")
	}

	probe := map[string]string{"foundry": cardActionMarker, "op": cardActionNoticeProbe, "probeId": "probe_1"}
	f.pressNotice("ev_stranger", "ou_stranger", "oc_dm", messageID, probe, nil)
	time.Sleep(50 * time.Millisecond)
	if patches := f.bot.takePatches(); len(patches) != 0 {
		t.Fatalf("a press by someone else updated the card: %+v", patches)
	}
	changes.take(f.person.ID)

	f.pressNotice("ev_probe", "ou_person", "oc_dm", messageID, probe, nil)
	patches := waitForPatches(t, f.bot, 1)
	if patches[0].to != messageID || !strings.Contains(patches[0].card, "按钮回调已打通，Foundry 已收到") || strings.Contains(patches[0].card, "notice_probe") {
		t.Fatalf("the card became %+v, want the received line and no button", patches[0])
	}
	if desk.pressCount() != 0 {
		t.Fatalf("the probe press reached the notice desk: %+v", desk.presses)
	}
	if posted := f.bot.sentCards(); len(posted) != 0 {
		t.Fatalf("the probe press posted cards: %+v", posted)
	}
	health = f.manager.CardCallbacks(ctx, f.person.ID, "asst_person")
	if len(health) != 1 || health[0].Status != CardCallbacksWorking || health[0].LastCallbackAt == "" {
		t.Fatalf("after the press: %+v, want working", health)
	}
	if changes.take(f.person.ID) == 0 {
		t.Fatal("the press was not announced to the person's settings")
	}
}
