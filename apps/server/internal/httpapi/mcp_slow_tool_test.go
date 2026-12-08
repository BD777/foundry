package httpapi

import (
	"encoding/json"
	"testing"
)

// A slow MCP call is logged with its tool and, for a category tool, its
// operation (DEV-395).
func TestMCPToolOpNamesTheOperation(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		args map[string]json.RawMessage
		want string
	}{
		{map[string]json.RawMessage{"op": json.RawMessage(`"list"`)}, " op=list"},
		{map[string]json.RawMessage{"op": json.RawMessage(`""`)}, ""},
		{map[string]json.RawMessage{"op": json.RawMessage(`7`)}, ""},
		{map[string]json.RawMessage{"sessionId": json.RawMessage(`"sess_1"`)}, ""},
		{nil, ""},
	} {
		if got := mcpToolOp(test.args); got != test.want {
			t.Errorf("mcpToolOp(%s) = %q, want %q", test.args, got, test.want)
		}
	}
}
