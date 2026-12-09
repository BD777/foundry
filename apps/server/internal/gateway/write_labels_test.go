package gateway

import (
	"net/http"
	"strings"
	"testing"
)

func TestTakeWriteLabelsCleansAndRemovesTheHeaders(t *testing.T) {
	t.Parallel()
	request, _ := http.NewRequest(http.MethodPatch, "http://x/v1/subscriptions/1", nil)
	request.Header.Set(WriteSummaryHeader, "  Blinklet%20Pro%20%E6%9C%88%E4%BB%98:\n update\tthe note ")
	request.Header.Set(WriteGroupHeader, "review-notes")
	summary, group := takeWriteLabels(request)
	if summary != "Blinklet Pro 月付: update the note" || group != "review-notes" {
		t.Fatalf("labels = %q, %q", summary, group)
	}
	if request.Header.Get(WriteSummaryHeader) != "" || request.Header.Get(WriteGroupHeader) != "" {
		t.Fatalf("the headers stay on the request: %v", request.Header)
	}

	request.Header.Set(WriteSummaryHeader, strings.Repeat("字", 400))
	request.Header.Set(WriteGroupHeader, "\xff\xfe")
	summary, group = takeWriteLabels(request)
	if n := len([]rune(summary)); n != writeSummaryLimit || !strings.HasSuffix(summary, "…") || group != "" {
		t.Fatalf("a long summary has %d runes, group %q", n, group)
	}
}
