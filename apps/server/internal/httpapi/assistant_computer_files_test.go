package httpapi

import (
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

// A worker that predates assistant_computer_files refuses .foundry/computers/,
// so its assistant runs carry no computer files; a worker that declares it
// gets them, with the rest of the run's files unchanged (DEV-338).
func TestAssistantComputerFilesGoOnlyToWorkersThatTakeThem(t *testing.T) {
	t.Parallel()
	computer := workspacedigest.ComputerFilesDir + "/cottoncpp.md"
	files := []personalagent.WorkspaceFile{
		{Path: "AGENTS.md", Content: prompt.ManagedBlockStart + "\nYou are Mo.\n" + prompt.ManagedBlockEnd, ManagedBlock: true, Seed: "seed", Whole: "whole"},
		{Path: prompt.ProjectIndexPath, Content: "# Projects\n"},
		{Path: computer, Content: "# cottoncpp\n"},
	}
	none := func(string) bool { return false }
	onlyComputers := func(capability string) bool { return capability == store.DaemonCapabilityAssistantComputerFiles }

	old := assistantSetupFiles(files, none)
	if len(old) != 2 {
		t.Fatalf("a worker without assistant_computer_files got %d files: %+v", len(old), old)
	}
	for _, file := range old {
		if file.Path == computer {
			t.Fatalf("a worker without assistant_computer_files got %s", computer)
		}
	}

	current := assistantSetupFiles(files, onlyComputers)
	if len(current) != 3 {
		t.Fatalf("a worker with assistant_computer_files got %d files: %+v", len(current), current)
	}
	if current[2].Path != computer || current[2].Content != "# cottoncpp\n" {
		t.Fatalf("the computer file was not passed through: %+v", current[2])
	}
	if current[0].ManagedBlock {
		t.Fatalf("a worker without assistant_instructions_block got a managed block: %+v", current[0])
	}
	if current[0].Content != "whole" {
		t.Fatalf("AGENTS.md should be the whole file for that worker, got %q", current[0].Content)
	}
}
