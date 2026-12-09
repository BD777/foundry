package gateway

import (
	"net/http"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

// A session may say, in two optional request headers, what a write is for
// and which other writes it belongs with. They only word the person's
// confirmation card: they never change what is sent, and Foundry removes
// them before the request goes anywhere.
const (
	// WriteSummaryHeader is one plain sentence on what the write does, e.g.
	// "Blinklet Pro monthly: update the review note".
	WriteSummaryHeader = "X-Foundry-Write-Summary"
	// WriteGroupHeader is a short key shared by the writes made for one
	// purpose; the person may allow them together.
	WriteGroupHeader = "X-Foundry-Write-Group"

	writeSummaryLimit = 140
	writeGroupLimit   = 60
)

// takeWriteLabels reads and removes the write headers. Values are UTF-8 or
// percent-encoded UTF-8 (a header carries only ASCII reliably).
func takeWriteLabels(r *http.Request) (summary, group string) {
	summary = cleanWriteLabel(r.Header.Get(WriteSummaryHeader), writeSummaryLimit)
	group = cleanWriteLabel(r.Header.Get(WriteGroupHeader), writeGroupLimit)
	r.Header.Del(WriteSummaryHeader)
	r.Header.Del(WriteGroupHeader)
	return summary, group
}

func cleanWriteLabel(value string, limit int) string {
	value = strings.TrimSpace(value)
	if decoded, err := url.PathUnescape(value); err == nil && utf8.ValidString(decoded) {
		value = decoded
	}
	if !utf8.ValidString(value) {
		return ""
	}
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, value)
	value = strings.Join(strings.Fields(value), " ")
	if utf8.RuneCountInString(value) > limit {
		value = string([]rune(value)[:limit-1]) + "…"
	}
	return value
}
