package builtinskills

import (
	"slices"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/skillarchive"
)

// Package URLs include the revision. Keep that identity immutable when any
// bundled file changes, not just SKILL.md, for both native runtimes.
func TestFoundrySkillPackageHasARecordedRevision(t *testing.T) {
	revisions := map[int]string{
		58: "0fbacd0e8887b6a69164e3e65e3a21a5e2a05d78c4288b9ecc6bacef3dad0a5a", // DEV-427: a turn the Assistant home sent reports home
		57: "7f8281d6de5c75a70c503152fa08698f9b328c76d805e25df76c20283f54198c", // DEV-419: a file ref names the workspace that holds it
		56: "8e6828af3d462e0011a823a07deba212dd5ddfc0b27a6ec0dd99173e8259544c", // DEV-412: optional write summary and group headers on gateway requests
		55: "d9f03e00d842127d9ee7132313b0345ed78e3e4551e43164a2542645da40cd30", // DEV-375: free-form task labels
		54: "8ca783b6bd8f5751d00a002648723e04e869cb5fd0a26c59f9655f77d4b6ffd0", // DEV-379: capability-first skill
		53: "5fd2b5aa985c7715902a514c20c0a8f7daa5bec4f867ca14f8cfb6decb6065f3", // DEV-378: Foundry-enforced relay permissions
		52: "a88c810cb3d508db53a651d6661eb072bdbfd26de245249e6709c9bfd389766b", // DEV-377: active workspace sessions and file coordination
		51: "3e4568a15fa19d2974f0032e78d4e1f62b4f86a41f2dcd472ee6cb68ac2b9dce", // DEV-375 model choice and DEV-376 item deliverables
		50: "1336b7d104cbefd3be9341a944e67425072871d285e0e1025754d11fa4199a7a", // DEV-352: per-device provider outbound proxy in model-providers reference
		49: "53001dce9ea30e141a713fd5d6569218f9cc13c01174cd7e8ee60cd7b4a9fc24", // DEV-341: Windows Browser Use and per-session profiles
		48: "6b2440052110c3178ce537005cac8e4609c681349fc3870cdfc624a4714faa53", // DEV-331: session skills come from Foundry; library skills are read-only, checkout_skill then publish_skill
		47: "a5398260492bff727a4a791adef8b37a87447e99fe931202fefcd61451991366", // helpers read their parent chain; personQuote travels as a checked fact; reports carry the turn's facts
		46: "5225d3b4a993384fe53f88cbdd5608f034ede468cc71d313dfe6a912469a5113", // a workspace session reads all the person's items; the items section states the capability, not a duty
		45: "aa09a3c195fa30c552c03b6be306cf6c4d2023dc3d4ed24117570b65c610a4a1", // DEV-324: keep an item so the next session can take it over; op decide records decisions
		44: "ee12de48b281a7431b1ab52ee79713aed98dd66434e9998ee5ecaa70c879b74b", // DEV-324: a helper tied to an item reports to the item's holder
		43: "bc0b5fc76a30f8d5fdd5ab969ef4225e45db7c23a51763d90bf3c8dc1d6c0048", // DEV-324: sessions the person starts in a workspace keep and claim its items
		42: "22644750fa4b580961471d9ce6f7b07ab1952258902ed36b0097a59c3e4a990b", // DEV-298h: Issue tools hidden; the foundry skill's Issue text changed
		41: "55d11772433f7815ae2018713604adec9692c0fcec552760895184a556f1e3c2", // DEV-240: one orchestration guidance: briefs, executor default, turn_end, evidence, heartbeat, one writer
		40: "fa338753e16dd2eec829646a744160e795fa66b16bffc0659c86840bf91f7292", // Cloudflare: name the level a refusal needs; Zero Trust reads Tunnel connections
		39: "a8d8ddabd8fe51288fd29c336e112a8eb1bf12dfc3484359cbd7348b2c923558", // worker_groups: edit worker group members from a chat or assistant
		38: "140ba5d0bebacf1e00caf7c24ff66f3d6dd5acd169fea9e235495a6a083e0e36", // DEV-215 + DEV-219: connector access lasts the session; compute leases are shared by default
		36: "134f23c7f7fb2e6c9ee90937f8ca3ffa775e034818357a95fbba0da8d41ed12f", // DEV-197 B1 + DEV-201: blocker reporting and generic-surface guidance
		31: "3e6b99a0b26d81f8f2ebdfa1e4295966f13107af788fae76b6098a5da67fede8", // session system alerts; MCP result budgets (paged session work, chat-capable models)
		32: "5b5204cd81e06b5b6b8961771d057cf26d09edc39af065b59952d9f9ca40f4fa", // connector_instances: configure connector instances with secrets by file reference
		33: "81808432bf9f736b7eddfd42907e387cce9b00b0b7a14e084042b93da1410edc", // connector_packages: enable an integration package on chosen devices
		34: "ea50663680d530308a05742a394f74ce323c2115316c167582f18ea425e87872", // edge_access: manage edge access credentials and provision Cloudflare Access
		35: "6ae8cc23fa521794a6bd86aecc63c704c9ad457a403aef8eeb17f8fe4cd6a340", // connector_packages: set_devices returns at once; get shows per-device progress
		30: "28f5a3b00864af197a8d05acfaaa746965b5b0a3c44066243f539063e8881374", // ASC-2: App Store Connect curl examples through the gateway
		29: "444f19bacb28eb3627771a23b1d64908d5a9a8abccb51fa494a096f19d1f1407", // MCP: skill repository source; assistant device removal always asks
		28: "973fe7f7d3c6aa9549dccaffb6132268c4f17bdf4dab7f1abb934a125a0ef81c", // DEV-155: connector stand-ins work for what a turn leaves running
		27: "141eadfb461c0a018bd7ddc4b14f0f22996faf89891a0fd670e0a57943ec307c", // DEV-151: model providers managed through the Foundry tools
		26: "be3f51ec1d28af37374fe6a1e5c1c464ed3319ce20dc2ca09394567bb89c1afa", // child questions and approvals reach the parent ("Foundry question:")
		21: "3322886e01f82e495be6c0b8f9bb48d66dd54a81b49f5e75ccb6cb333d2018f6", // DEV-111: device CLIs include connector extensions
		25: "348811c00affd940286c0398a83236c1ece2ed1c9e07de15fd0fc8372e577d92", // DEV-132/DEV-133: Tencent Cloud and Alibaba Cloud device CLIs
		24: "cd4f6ad3d3f0ce2c5d6029f1bde87dd69a0c1a755b896619e7b4b795ba26e03f", // DEV-136: GitHub scopes chosen in Connectors; gh auth refused in sessions
		23: "1a87ae2d326742a3c029477cd0aaba886c8d31256dba275201f57b77153c3d16", // DEV-126/DEV-128: Cloudflare through cf only; gh in the session environment
		22: "555db48402ba9d93e13d29b86af20e3dc705c18493b5f5f6b6a9061c02307f03", // DEV-114: GitHub CLI is a device CLI
		20: "17f24d26a6b2aa38746111b556139c6d664d11487cafd1e56da0a12e5b3e260e", // DEV-107 legacy round: launchers named after the browser
		19: "127e3e9cc77d9cdacb42d269fad42232e76128ebf21c1ffd346afc314d957008", // DEV-108: device and accounts move from session notes to a reference
		18: "1fa24b3087763f24a174fa704dea78b57e89e073ba13d102be273b794eb62e81", // DEV-105: no Skill isolation wording
		17: "975c6f8424fc5a1269b534b3cbf540b097aee24aef270c2048549e3fcd345f75", // DEV-101: tools and skill slimmed
		16: "a62ca731a4cb4815dede1ade1d61f19008ccd037b2a0099164528150bde39cae", // DEV-101: no wait_session or handoff_session
		15: "9375f79ce619fb38e3b17f35820d0750e3b3280d25f023368df728dcee2aa504", // DEV-101: end the turn instead of waiting on a session
		14: "730718e10dc5d029504afad020702a7d1700919bce248661f967e9adad8dd927", // DEV-090: children report their turns
		13: "92444a928f1b87d55a01094960d5eb819472390b0118532ccc69567a89c3322c", // revision 11 again, after DEV-079 P0 was reverted
		12: "17ee519baab5cdc18aecd97956a5cc4409a05bbce961503013ba2ce91c1a1637",
		11: "92444a928f1b87d55a01094960d5eb819472390b0118532ccc69567a89c3322c",
		10: "7f6db7f886625443a44a69255370fd6cc3e95395232dc518c0f330adeded3a8f",
		9:  "a7b7aa0c4b78df946c2c33834b7e7789443b65b89b5490b57b2852b04575ba19",
		8:  "0e377373c1133ad32346039809a1969fa532dc11a8ece400d33060daed7cb43e",
		7:  "c2751ade1b3f42c8006dfd355e080c374ab5fba0ac1976c728a8810a87981f97",
		6:  "4d8b1ae40dd7c7531e860e513a1d53cf535ffb0052815e10d5772f992366858f",
	}
	claude, _ := Lookup("builtin-claude-foundry")
	codex, _ := Lookup("builtin-codex-foundry")
	antigravity, _ := Lookup("builtin-antigravity-foundry")
	if claude.Revision != codex.Revision || claude.Revision != antigravity.Revision {
		t.Fatal("all runtimes must receive the same Foundry revision")
	}
	for _, skill := range []Skill{claude, codex, antigravity} {
		if want, ok := revisions[skill.Revision]; !ok || want != skill.Checksum {
			t.Fatalf("%s revision %d has unrecorded package %s; bump and record the new revision", skill.ID, skill.Revision, skill.Checksum)
		}
	}
}

func TestFoundryOrchestrationSkillPackageHasARecordedRevision(t *testing.T) {
	revisions := map[int]string{
		1:  "17e7abd2df2ea05d301f29931c50a3d4827b275e32e31273c2680597a8964f36",
		2:  "7d44e7eae02adf52271709f4fdef11eb12a8296f84a06aabc7515241da087c17", // a worker keeps one model id; 429 retries the same id
		3:  "da8f045c00d119abd4e5608e247d22948f340f021a9eeb3735254f5a25d2039a", // model_guides: read the worker model's guide before briefing; worker groups
		4:  "b626a2ab3574e548258b1564f342033dc752d2e6f9b86a7e915be15ad01d1ad8", // orchestrator stays out of the work: delegate by default; tighter trigger description
		5:  "ed6674cbf74a097c599d4ba07dc10b03017b9f4dc63f5e78fa26742addc93f80", // explicit invocation only
		6:  "845dd9654a2a0cd9cc86564797d82b4cfe341b59d8ba34bb98cecb4a165b537c", // execution models: default plus alternatives; guides describe their own model only
		7:  "d7c78c57935e8cbf3d00d161b423e3395abf7497551984461173fc00fee62616", // DEV-253: watch a running child through pull progress; steer only on a decision or blocker
		8:  "e54e6a912d671a45e50083f5c267ba05269e6bae386cfa29e309f75050daf85d", // DEV-269: omit model parameters; Foundry starts the child on the workspace's execution default
		12: "b6f13920a43297a82428ef63c08ce40b02c4d8a0e4c4db7be7f8167b0dc3f131", // DEV-379: condensed explicit orchestration workflow
		11: "d64b0b44adf970432c4157c16d42c1dd185f25ed8d035be2dcf3b2c5519c4f7b", // DEV-377: active workspace sessions and file coordination
		10: "ca96cf8f135b9f6ccd2099c2712c133329a06e0db0414f36e0d5c95974ee43e1", // DEV-375: choose per task and preserve session continuity
		9:  "15b086d420113fe27e3e3b1752944d81b04ed66434b37bc6b250529aa1d13681", // DEV-270: a child orchestrates when its prompt begins with /foundry-orchestration; the pipeline-speed section
	}
	claude, _ := Lookup("builtin-claude-foundry-orchestration")
	codex, _ := Lookup("builtin-codex-foundry-orchestration")
	antigravity, _ := Lookup("builtin-antigravity-foundry-orchestration")
	if claude.Revision != codex.Revision || claude.Revision != antigravity.Revision {
		t.Fatal("all runtimes must receive the same Foundry orchestration revision")
	}
	if claude.Checksum != codex.Checksum || claude.SourceDigest != codex.SourceDigest ||
		claude.Checksum != antigravity.Checksum || claude.SourceDigest != antigravity.SourceDigest {
		t.Fatal("all runtimes must receive the same Foundry orchestration bytes")
	}
	if want := revisions[claude.Revision]; want != claude.Checksum {
		t.Fatalf("%s revision %d has unrecorded package %s; bump and record the new revision", claude.ID, claude.Revision, claude.Checksum)
	}
	description := strings.ToLower(claude.Description)
	for _, trigger := range []string{"orchestrator", "brief", "review", "explicitly", "/foundry-orchestration"} {
		if !strings.Contains(description, trigger) {
			t.Fatalf("description does not say %q: %q", trigger, claude.Description)
		}
	}
}

func TestBuiltInSkillsPackageLikeWorkspaceSkills(t *testing.T) {
	claude := ForRuntime("claude")
	if len(claude) != 3 || claude[0].Name != "skill-creator" || claude[1].Name != "foundry" || claude[2].Name != "foundry-orchestration" {
		t.Fatalf("claude built-ins = %+v, want skill-creator, foundry and foundry-orchestration", claude)
	}
	codex := ForRuntime("codex")
	if len(codex) != 2 || codex[0].Name != "foundry" || codex[0].ID != "builtin-codex-foundry" || codex[1].Name != "foundry-orchestration" {
		t.Fatalf("codex built-ins = %+v: Codex ships its own skill-creator; Foundry adds foundry and foundry-orchestration", codex)
	}
	antigravity := ForRuntime("antigravity")
	if len(antigravity) != 2 || antigravity[0].Name != "foundry" || antigravity[0].ID != "builtin-antigravity-foundry" || antigravity[1].Name != "foundry-orchestration" {
		t.Fatalf("antigravity built-ins = %+v: Foundry adds foundry and foundry-orchestration", antigravity)
	}
	if codex[0].Checksum != claude[1].Checksum || antigravity[0].Checksum != claude[1].Checksum || claude[1].Source != "Foundry" {
		t.Fatal("all agents get the same foundry skill")
	}
	skill := claude[0]
	if skill.Description == "" || skill.ID != "builtin-claude-skill-creator" {
		t.Fatalf("skill = %+v", skill)
	}
	index, err := skillarchive.Inspect(skill.Package)
	if err != nil {
		t.Fatalf("package does not pass the catalog's own archive checks: %v", err)
	}
	if len(index.Files) != 18 {
		t.Fatalf("package has %d files, want the 18 vendored ones", len(index.Files))
	}
	again, _, err := skillarchive.PackDir(files, "skill-creator")
	if err != nil || string(again) != string(skill.Package) {
		t.Fatal("packing the same folder must give the same bytes")
	}
	if _, ok := Lookup(skill.ID); !ok {
		t.Fatal("lookup by id failed")
	}
}

// The foundry skill makes an agent reach for it when it meets a Foundry id
// or link, or is asked to work through other sessions; the details load
// from its references only when needed.
func TestFoundrySkillTriggersOnFoundryIds(t *testing.T) {
	skill, ok := Lookup("builtin-claude-foundry")
	if !ok {
		t.Fatal("foundry skill missing")
	}
	for _, trigger := range []string{"sess_", "native_claude_", "native_codex_", "iss_", "ws_", "dev_", "/chats/"} {
		if !strings.Contains(skill.Description, trigger) {
			t.Fatalf("description does not mention %s: %q", trigger, skill.Description)
		}
	}
	for _, trigger := range []string{"what they changed", "Issues", "start, steer or verify sessions"} {
		if !strings.Contains(skill.Description, trigger) {
			t.Fatalf("description does not say %q: %q", trigger, skill.Description)
		}
	}
	index, err := skillarchive.Inspect(skill.Package)
	if err != nil {
		t.Fatal(err)
	}
	paths := []string{}
	for _, file := range index.Files {
		paths = append(paths, file.Path)
	}
	slices.Sort(paths)
	if want := []string{"SKILL.md", "references/device-and-accounts.md", "references/diagnosing.md", "references/model-providers.md"}; !slices.Equal(paths, want) {
		t.Fatalf("foundry package holds %v, want %v", paths, want)
	}
}
