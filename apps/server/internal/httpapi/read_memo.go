package httpapi

import (
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// withReadMemo gives a read-only request (GET, HEAD) a memo for its reads
// (store.ReadMemo): a list asks the same facts once per row. A stream
// stays open for hours and must see changes, so it gets none, nor does any
// request that writes; a device's GETs settle work as they read
// (handleDeviceWork), so none under /api/daemon/ gets one either.
func withReadMemo(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && !longLivedRequest(r) && !strings.HasPrefix(r.URL.Path, "/api/daemon/") {
			r = r.WithContext(store.WithReadMemo(r.Context()))
		}
		next.ServeHTTP(w, r)
	})
}

// longLivedRequest is a stream: a websocket, server-sent events, or a
// device's tunnel or migration stream.
func longLivedRequest(r *http.Request) bool {
	return r.Header.Get("Upgrade") != "" || strings.Contains(r.Header.Get("Accept"), "text/event-stream") ||
		r.URL.Path == "/api/events" || strings.HasPrefix(r.URL.Path, "/api/daemon/service-tunnels/") ||
		strings.HasPrefix(r.URL.Path, "/api/daemon/migration-streams/")
}
