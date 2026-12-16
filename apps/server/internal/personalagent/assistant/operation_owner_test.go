package assistant

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestOwnerWaitLeaseBacksOff(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		reason   string
		attempts int
		want     time.Duration
	}{
		{"existing_owner_conflict", 1, 10 * time.Second},
		{"existing_owner_conflict", 2, 20 * time.Second},
		{"existing_owner_busy", 3, 40 * time.Second},
		{"existing_owner_busy", 4, 60 * time.Second},
		{"existing_owner_busy", 40, 60 * time.Second},
		{"device_offline", 9, 10 * time.Second},
	} {
		if got := waitLease(c.reason, c.attempts); got != c.want {
			t.Errorf("waitLease(%s, %d) = %s, want %s", c.reason, c.attempts, got, c.want)
		}
	}
	for reason, want := range map[string]bool{"existing_owner_busy": true, "device_offline": true, "dependency_pending": false, "assistant_paused": false} {
		if stallNoticed(reason) != want {
			t.Errorf("stallNoticed(%s) = %v", reason, !want)
		}
	}
}

func TestRetryStepKeyStaysWithinBounds(t *testing.T) {
	t.Parallel()
	if got := retryStepKey("revise-doc", 124); got != "revise-doc~r124" {
		t.Fatalf("retryStepKey = %q", got)
	}
	long := strings.Repeat("步", 33) // 99 bytes
	got := retryStepKey(long, 7)
	if len(got) > 100 || !utf8.ValidString(got) || !strings.HasSuffix(got, "~r7") {
		t.Fatalf("retryStepKey(long) = %q (%d bytes)", got, len(got))
	}
}

func TestOperationNoticeNamesTheStepAndTheWay(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 7, 12, 0, 0, time.UTC)
	op := store.PersonalAgentOperation{ID: "paop_1", ItemID: "pai_1", StepKey: "revise-doc", Status: "waiting", Reason: "existing_owner_conflict",
		ConflictSessionID: "sess_old", Attempts: 6, WaitingSince: formatPATime(now.Add(-3 * time.Minute))}
	stalled := operationNoticeText("zh", op, now)
	for _, want := range []string{"revise-doc", "pai_1", "paop_1", "3 分钟", "6 次", "existing_owner_conflict", "sess_old", "send_message"} {
		if !strings.Contains(stalled, want) {
			t.Errorf("stall notice lacks %q: %s", want, stalled)
		}
	}
	op.Status = "failed"
	failed := operationNoticeText("en", op, now)
	for _, want := range []string{"revise-doc", "failed before any session took it", "sess_old", "new stepKey"} {
		if !strings.Contains(failed, want) {
			t.Errorf("failure notice lacks %q: %s", want, failed)
		}
	}
}
