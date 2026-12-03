package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A file request the device cannot serve names the device and the reason,
// never "context deadline exceeded".
func TestDeviceRequestErrorsNameTheDevice(t *testing.T) {
	t.Parallel()
	workspace := store.WorkspaceProjection{ID: "ws", DeviceLabel: "linux-dev"}
	for _, tc := range []struct {
		err    error
		status int
		says   string
	}{
		{fmt.Errorf("wait: %w", context.DeadlineExceeded), http.StatusGatewayTimeout, "linux-dev did not answer within 15 seconds"},
		{store.ErrNotFound, http.StatusConflict, "linux-dev is offline"},
	} {
		recorder := httptest.NewRecorder()
		writeResult(recorder, nil, deviceRequestError(workspace, tc.err))
		if recorder.Code != tc.status || !strings.Contains(recorder.Body.String(), tc.says) {
			t.Fatalf("%v: %d %s", tc.err, recorder.Code, recorder.Body.String())
		}
	}
	refused := errors.New("requested file is outside the paired workspace")
	if deviceRequestError(workspace, refused) != refused {
		t.Fatal("the device's own refusal must reach the person unchanged")
	}
}
