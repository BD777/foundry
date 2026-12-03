package httpapi

import (
	"slices"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/resources"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestWindowSelectionRequiresCuaDriverBackend(t *testing.T) {
	t.Parallel()
	spec, _ := resources.Spec("computer_use")
	base := store.ResourceInstance{
		Type: "computer_use", Platform: "macos",
		Backends: []store.ResourceBackend{{ID: "cua-driver", Mode: "remote_ops"}},
	}
	if !slices.Contains(resourceOperationNames(base, spec), "select_window") {
		t.Fatal("Mac provider selection was hidden")
	}
	base.Platform = "windows"
	names := resourceOperationNames(base, spec)
	if !slices.Contains(names, "select_window") || !slices.Contains(names, "type_text") {
		t.Fatalf("Windows scope is missing window operations: %v", names)
	}
	if slices.Contains(names, "activate_window") || slices.Contains(names, "screen_size") {
		t.Fatalf("Windows scope exposed foreground or desktop operations: %v", names)
	}
	base.Platform = "linux"
	if supportsWindowScope(base) {
		t.Fatal("Unexpected window scope on Linux")
	}
	base.Platform = "macos"
	base.Backends[0].Mode = "native_session"
	if supportsWindowScope(base) {
		t.Fatal("native shell control has no remote window scope")
	}
}
