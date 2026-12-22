package prompt_test

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

var update = flag.Bool("update", false, "rewrite testdata/*.golden from the outputs")

// Every prompt version's hash. Before 2026-11-12.5 the digest covered
// system.md alone; from that version it covers system.md and every skill.
// Changing any instruction fails here until it gets a new Version and line.
var promptVersions = map[string]string{
	"2026-12-22.2": "8fd054fe94c9f4a762575645537ba213fc40d8ae3d130614b41e0897d9af32ac", // PA-37: Foundry posts reminders and the daily digest itself (in the conversation, no longer Needs you); 6 bytes shorter.
	"2026-12-22.1": "80e4ec18bd8d47169c082b23733112c827bf8c14ccc443b785ea980b463a7c4a", // Closing an item as done or moving it to review carries item.note, delivered as its report (the skill names it; no new instruction).
	"2026-12-21.1": "d2749cd2af69e2bab7b084a5072e1b6b732824722aa0407ef2d8e5f54416d568", // PA-36: items report to the person (update_list op report); home records, routes and briefs, the item follows and reports; reminders and digests reach Needs you, not notices.
	"2026-12-16.1": "16068a7855e21c40eeb40b075fae6981bd8885b70ff7accddfe6caaf7677891e", // DEV-422 B4: an approval on the item or earlier in the conversation stands (a fact, not a prohibition); an item's conversation can start a new item.
	"2026-12-15.1": "5fd14b36dc2564787f3eda647b92862b0bed840fbee855b4b806f71b9a580a98", // DEV-419: the card links to the reply of the turn that asked (a fact, no step order).
	"2026-12-14.2": "82b01cb22955ac2b876ad2965bf03f60e5da942ef878a4d10b5c40a8365fd570", // DEV-419 slim-down: length by information density; the card's visibility stated as a fact, no step order; idle facts state, nothing prescribed.
	"2026-12-14.1": "486fca6185566c075ca64ffd330b4f8f1fe0b0f94820f2bf96c4b2e39426cff9", // DEV-419: show results before asking for a decision; a delivered stage with a next step stays open; idle facts ask for nothing.
	"2026-12-09.2": "8298cd5f6da6a835df1af157813b36edd16fb113969b4263bcacc7758cba0da6", // DEV-411: reopen a closed item the person continues with new work or a rejection.
	"2026-12-09.1": "e92f83bb4892422650fa406231209e988d3d80be5d48b8293ce987656f175f37", // DEV-406: deliverables are in effect once written; done-when criteria one per line.
	"2026-12-08.4": "751931c470e602439b64bd1d99d6939c0aff23063f508c5b38c376ce78e8d327", // DEV-375: free-form task labels.
	"2026-12-08.3": "5a52ecaa5c1faa621d0674f254344595994b809594064aed6a9b193855f5f670", // Deliverable verification and relayed approvals.
	"2026-12-08.2": "1e6c7cff29ccc5e1e1c94d7db8bab62a2983c3c7c88dfccac7c14d93cf800bec", // DEV-377: coordinate from active workspace turns.
	"2026-12-08.1": "e930852e949efb395aa0fb8aaa8752ecaec0a0a5f1498e864adc9dc54fd44019",
	"2026-12-07.9": "04ee1341e29fc7a01e76eb5e0315d4af2d97cbd757cf4ceb1e7f4d1319ba8324", // DEV-373: restore handoff guidance for the structured operations.
	"2026-12-07.8": "96f7599e4e6dd4af64539921052228512f651de8182ccb7f02756cdb39781541", // DEV-373: keep question routing details in the handoff skill.
	"2026-12-07.7": "8a3a4113bf54e6ef49cdbe2154ac296a9e01c48530e0584aad96c9c60fea4073", // DEV-373: shared structured Needs you operations.
	"2026-12-07.6": "9c0414760b26481cdd66e0fd162a74c53b1c0fa73cd163378f3c1b6178cc16e9", // DEV-373: structured questions in item waits.
	"2026-12-07.5": "a187143b376daf2ea4a6f333d8bf507d585b88ad1736d3872464ea5bd65e0caf", // DEV-365: native handling of review facts.
	"2026-12-07.4": "6f6e479b3fd345a766d1f925b07792d2b9b4e0f1b71de3f6d0f57b5fb4c5d732", // DEV-365: read chat facts on demand.
	"2026-12-07.3": "2d9cad4887571bfd35a7f0dd41baffc0de6a97bbff791dbd10b430ad0cbb4f78", // DEV-365: same-turn first dispatch for clear work.
	"2026-12-07.2": "61dd63c8ff00473d93744650201b09e2191a9650f6433f3885c8752f70263a27", // DEV-366: read the private routing index through the native agent.
	"2026-12-07.1": "367e7cddf5357230f79a03251def5f822b4241ea51d51bf31b9b8f42edd7be3c", // DEV-364: describe the workspace-qualified skill reference.
	"2026-12-05.1": "4f3fa472ff2f3fb7c3b62cfcbccca5a948402a3e71a585e570ee99b65da039a1", // DEV-357: one-way Assistant -> Item steering via update_list op steer; reminders and daily digests go to Needs you instead of Home
	"2026-11-29.1": "ec6c1269f911d0904e84a5d16ba7f1ac1ac4c5934529457c47aff1b10dbf29a0", // DEV-338 slice 2: the assistant knows its accounts, browsers and tools may work only on another of the person's computers, and hands the work there before saying no (system.md Asking, assistant-handoff)
	"2026-11-24.2": "94a8bf93f501aaf7e521ddf16484d5c397360223ba131990e4bde7b4096ba315", // routing judgment: a wrong guess is stated as a cost (a helper in the wrong place, two for two guesses), "which computer" and a project's name are no longer technical questions; dispatching is no longer called cheap
	"2026-11-24.1": "b9651102a069aed15f0f08408ac2c7be933b20f3dd5445f436f7527186e7a815", // assistant live e2e P2: deleting is stated once, in the rules Foundry rewrites before every run (the old "never: delete anything" contradicted #305); system.md no longer repeats it
	"2026-11-23.2": "73e828f2bea5b18202dd6290df4b7adcf19a102e7d7fcc275d2ddc8033132851", // routing facts A/B/C (person 2026-11-23): find_in_projects and the turn's computers are named as facts; deleting files or uninstalling software is a helper's work on the person's explicit request
	"2026-11-23.1": "dcb698b815d8235955633743b290ea9b8d12ba2b93940e12b5bcda69fc2f38a1", // D4/D1 (person 2026-11-23): a one-off personal request is the assistant's to do or hand off; the person's existing chat and their other assistants take send_message
	"2026-11-21.2": "07b640fcc0e6f3ca041b38a0351538e5b61fa0df4d382e95705ce6ac07907697", // DEV-324: keep an item so the next conversation can take it over; op decide records the person's decisions
	"2026-11-21.1": "40e02b82e762e5726cd38d5b67c9d1f782171328ba3c63679a265e4879880d6c", // DEV-324: an item has a home and touches, a workspace session may hold it; grow a project from an item with create_workspace fromItemId
	"2026-11-19.1": "5e8cdd3b4dabe46812f6272b195b9e33ffe17ccca5ca9a10d1c3ebd60e380db1", // DEV-313 (person 2026-11-19): the assistant is the orchestrator; research and investigation go to a project through a helper, questions about their own world are answered directly
	"2026-11-17.2": "07d41b39a1b2e9d9fa5226fa4dbe7502a90d7ac5162372cec7db72ee5269fc58", // DEV-293: a helper's question or approval is answered or approved by the assistant, what it cannot settle goes to the person with needs_you; the person's answer to needs_you ask is a decision
	"2026-11-17.1": "d1002a710d9e69e059a117bdaa2ee7f0292302cdaa449ca9e36d78ac065df190", // DEV-282: scope clarifications for helpers' claims, outreach, and say-when-you-decided-for-the-person
	"2026-11-16.7": "e696ec172492143dd102dd305f4650dca53693db875f7ce8f1907b628e191ffa", // DEV-258: items keep a summary, owner and archive; a helper is tied to its item with itemId; read_list by period
	"2026-11-16.6": "a6d61c3bda9858a6856648e3c105c1ad98071d06a209114b7608a228250f4ed7", // DEV-251 + DEV-253 merged: a channel's rules stay with the channel and the home names each folder; read a helper's progress; the foundry-orchestration skill says when
	"2026-11-16.5": "1b71d1d598f8c0bada0e5a26a907f6f036f95252661373d67bf935f5e0e5f8b9", // DEV-240: a person's decision is recorded with needs_you and, in a channel, also said briefly
	"2026-11-16.4": "21f6214c58c8e218d95451636958e8112530ecd44776c305bd02e709755c526f", // DEV-240: assistant-handoff keeps only the list, needs_you, permissions and channels; orchestration guidance lives in the foundry skill
	"2026-11-16.3": "571c4a88dcf05971d44c6608b94d2a141417dcd0a395257534a34efc843a31a9", // DEV-239: create_session/send_message like any orchestrator; dispatch_item ties work to a list item
	"2026-11-16.2": "f35251d868c9892001da51aceefca951775423a97fbce3e5d73b3cf46b6ecdc9", // DEV-236: continue a helper with send_message; needs_you is only what the assistant cannot settle; recomputed on DEV-235's project-file prompt
	"2026-11-16.1": "5ad848c1c05369f674ff97661dea2d91d190dab0ef7d8dfdbf3b1d2f7cedb517", // DEV-235: route by the project summary files, not find_workspace
	"2026-11-13.4": "d1d501712681e0f82c8fa11ad21bca4dcc7600ea2d4a03d03ea26bcf55e0c49e", // DEV-223: AGENTS.md is a managed block on top of the person's own instructions
	"2026-11-13.3": "4685311fe6e962f23767eac75c853218426802e58b921ca43d38592a6df27dd2", // DEV-212: look in their chats, mail and docs before asking; several wordings, cite sources
	"2026-11-12.6": "333a8cd9404227cc6df7ad6572514daeb3533be32fe54c2cb80f48a894ecbbf4", // DEV-197 B1: report blockers plainly; asking remains the executor's choice
	"2026-11-13.2": "d7f4798c007177e262b7e1944ffaedf267b0f2d216b906a5aeaac3e6b95b7ff3", // DEV-200 follow-up: check needs-you items before their deadline (DEV-199 B3)
	"2026-11-13.1": "42fb0be72eaf05d1604d26d19a91ce47312b897e8c1b5adfed8e5e469bb38754", // DEV-200: no per-turn guidance; rules and confirmed facts in AGENTS.md, notices are facts
	"2026-11-12.5": "bdcca1d4c2751dec05b826cec46c91cc46875a623f32fa57bf8ab78f810e1e75", // progressive disclosure: short core plus three assistant skills
	"2026-11-12.4": "8ea02a38cff4ed22e6c314a221957065c5e8672e172d12d000c0fe033c054141", // slim the assistant prompt: tool mechanics live in tool descriptions; 31KB → 15.5KB
	"2026-11-12.3": "724e990d1ec63d55ec24e653f73ba00d1d968e6cf764f403a71509dded298aa5", // DEV-191 v1b: fit the per-assistant settings link within the AGENTS.md limit
	"2026-11-12.2": "97d1dab13c7a1a13c37073aba25036d9d3e964ebee3b49c0f8e91e6a0872f392", // DEV-191 P2: two memory layers, unconfirmed facts are not kept
	"2026-11-12.1": "ea64a17c0f1471f28ed3b14b2a90d757ad5c32e60035510b9778dfebcbb30e29", // executor defaults and configured alternatives
	"2026-11-10.2": "03ec0bea5367e340fd8cc92d84ca8ad9d6afbed85bc2191c0bcfead809b1e792", // project index opens each conversation
	"2026-11-10.1": "7c7e2555657dac302e514781dac1ec3fabe88ab1ee9c921a3c1f5d2705a70568", // device removal always asks
	"2026-10-30.1": "3598a48427e1294664fa26b93cbce452055d31c7b287223a49514a50eed3c0ff",
	"2026-10-30.2": "26c1ca07ffc97e094070c94b3afc42d479c379f9865e119f79ec41ac47ef0111",
	"2026-11-02.1": "f0e5324dd1ffb2d06d45285d9d8b3008424b853f954c16d152a6d4394673ce20", // DEV-109: instructions as the folder's AGENTS.md, what it knows in the turn's context
	"2026-11-09.1": "f08d11510e01af7238a505d387187efcefeb10dc458b095995902381f6e642f2", // DEV-152: helpers' questions answered or handed to the person with needs_you
	"2026-10-28.1": "cf16b28425c3b4f4fcbed7c390cd7c823506f217fb7f7424afd3f5e891d1a675",
	"2026-10-21.1": "4283f7527aa14b7b952b12c759adf2f606a4aca67672fe88f07ed591bb51a896",
	"2026-10-20.1": "6f891e80c691d52772216f879bca831342289aa0e6c5b8aeb9326516c3a0ac14",
	"2026-10-15.1": "5b8281e77291423e1cccd62f52d716ac78e9f417d5c7eb0daf8563a35d2bfee1",
	"2026-10-15.2": "787ddd55f14e5daec392abf63f6e231cc9af52f7db0b040a29602d2edff489b6",
	"2026-10-15.3": "2a2af22e131a0bfb8661c0e8e5888ad31307d11ebc70cadfe499b596b1b03a72",
	"2026-10-15.4": "7f4e4e2544404bd90328b2091b320fa31bfdba59150622afb5246044d8eadde4",
	"2026-10-15.5": "e3754f6a11bcde6c23e44115c5836c6c62fc22a3c490638b027067c8268b1785",
	"2026-10-15.6": "9585d7b75f3193634203260075216603451c384a95ed7bbdb1e2014e616c39dc",
}

func TestEveryPromptChangeHasItsOwnVersion(t *testing.T) {
	got := prompt.ContentDigest()
	want, ok := promptVersions[prompt.Version]
	if !ok || want != got {
		t.Fatalf("the instructions (sha256 %s) are not recorded as %s: bump prompt.Version and add it to promptVersions", got, prompt.Version)
	}
}

// The embedded files are valid Agent Skills: their frontmatter names the
// directory, and each description is short enough for native discovery.
func TestAssistantSkillsHaveValidFrontmatter(t *testing.T) {
	skills := prompt.AssistantSkills()
	if len(skills) != 3 {
		t.Fatalf("embedded %d assistant skills, want 3", len(skills))
	}
	for _, skill := range skills {
		name, description, ok := frontmatter(skill.Content)
		if !ok {
			t.Errorf("%s has no valid frontmatter", skill.Name)
			continue
		}
		if name != skill.Name {
			t.Errorf("%s frontmatter names %q", skill.Name, name)
		}
		if pathName := strings.Split(strings.TrimPrefix(prompt.AssistantSkillPath(skill.Name), prompt.AssistantSkillsPath+"/"), "/")[0]; pathName != skill.Name {
			t.Errorf("%s is stored under %q", skill.Name, pathName)
		}
		if description == "" {
			t.Errorf("%s has no description", skill.Name)
		}
		if size := utf8.RuneCountInString(description); size >= 1024 {
			t.Errorf("%s description has %d characters, want fewer than 1024", skill.Name, size)
		}
	}
}

func frontmatter(content string) (name, description string, ok bool) {
	if !strings.HasPrefix(content, "---\n") {
		return "", "", false
	}
	rest := strings.TrimPrefix(content, "---\n")
	front, _, found := strings.Cut(rest, "\n---\n")
	if !found {
		return "", "", false
	}
	for _, line := range strings.Split(front, "\n") {
		switch {
		case strings.HasPrefix(line, "name: "):
			name = strings.TrimSpace(strings.TrimPrefix(line, "name: "))
		case strings.HasPrefix(line, "description: "):
			description = strings.TrimSpace(strings.TrimPrefix(line, "description: "))
		}
	}
	return name, description, name != "" && description != ""
}

// The words a non-technical person should never meet (§1, §13), as the
// prompt lists them.
var (
	bannedEnglish = regexp.MustCompile(`(?i)\b(workspaces?|devices?|sessions?|repos?|repositor(?:y|ies)|branch(?:es)?|commits?|profiles?|runtimes?|models?|mcp|tokens?|agents?|prompts?|director(?:y|ies)|paths?|claude|codex)\b`)
	// "issue" is an ordinary word; Foundry's Issue is capitalised.
	bannedIssue   = regexp.MustCompile(`\bIssues?\b`)
	bannedEnList  = []string{"workspace", "device", "session", "repo", "branch", "commit", "Issue", "profile", "runtime", "model", "MCP", "token", "agent", "prompt", "path"}
	bannedChinese = []string{"工作区", "设备", "会话", "仓库", "分支", "提交", "模型", "令牌", "智能体", "提示词", "目录", "路径"}
	foundryIDs    = regexp.MustCompile(`\b(ws|sess|dev|iss|native_claude|native_codex)_`)
)

func bannedIn(text string) []string {
	found := append(bannedEnglish.FindAllString(text, -1), bannedIssue.FindAllString(text, -1)...)
	for _, word := range bannedChinese {
		if strings.Contains(text, word) {
			found = append(found, word)
		}
	}
	return append(found, foundryIDs.FindAllString(text, -1)...)
}

// userFacingLines are the instructions' lines the assistant would say in
// plain words. The one example after "they used technical words" may mirror
// them.
func userFacingLines(text string) []string {
	lines := []string{}
	inSayInstead := false
	mirroringTechnicalWords := false
	for _, line := range strings.Split(text, "\n") {
		switch {
		case strings.HasPrefix(line, "You:"):
			mirroringTechnicalWords = strings.Contains(line, "technical words")
		case strings.HasPrefix(line, "Reply:"):
			if !mirroringTechnicalWords {
				lines = append(lines, strings.TrimPrefix(line, "Reply:"))
			}
			mirroringTechnicalWords = false
		case strings.Contains(line, "Say instead:"):
			inSayInstead = true
		case inSayInstead && strings.HasPrefix(line, "  - for a "):
			_, said, _ := strings.Cut(line, ": ")
			lines = append(lines, said)
		default:
			inSayInstead = false
		}
	}
	return lines
}

func promptTexts() []string {
	texts := []string{prompt.System()}
	for _, skill := range prompt.AssistantSkills() {
		texts = append(texts, skill.Content)
	}
	return texts
}

func TestUserFacingLinesUseNoImplementationWords(t *testing.T) {
	lines := []string{}
	for _, text := range promptTexts() {
		lines = append(lines, userFacingLines(text)...)
	}
	english, chinese := 0, 0
	for _, line := range lines {
		if regexp.MustCompile(`\p{Han}`).MatchString(line) {
			chinese++
		} else {
			english++
		}
		if words := bannedIn(line); len(words) > 0 {
			t.Errorf("user-facing line says %v: %s", words, line)
		}
	}
	if english < 3 || chinese < 2 {
		t.Fatalf("found %d English and %d Chinese user-facing lines; the scan is not reading all examples", english, chinese)
	}
	// The scan itself catches what it should.
	for _, bad := range []string{"I started a session on your device.", "我在仓库里新建了分支", "Opened ws_123.", "See the Issue."} {
		if len(bannedIn(bad)) == 0 {
			t.Fatalf("the scan misses %q", bad)
		}
	}
	if len(bannedIn("The issue is fixed; the page loads again.")) != 0 {
		t.Fatal("ordinary words must pass")
	}
}

func TestPromptForbidsTheWordsTheScanChecks(t *testing.T) {
	text := prompt.System()
	start := strings.Index(text, "Never introduce technical words they did not use first")
	end := strings.Index(text, "Never show ids")
	if start < 0 || end < start {
		t.Fatal("the prompt's list of forbidden words moved; keep it and this test together")
	}
	list := strings.Join(strings.Fields(text[start:end]), " ")
	for _, word := range append(append([]string{}, bannedEnList...), bannedChinese...) {
		if !regexp.MustCompile(`(^|[ ,.:()])` + regexp.QuoteMeta(word) + `([ ,.:()]|$)`).MatchString(list) {
			t.Errorf("the prompt does not forbid %q", word)
		}
	}
}

func TestTemplateHasOnlyFilledPlaceholders(t *testing.T) {
	known := map[string]bool{"assistant_name": true, "person_name": true, "timezone": true, "language": true, "speaking_style": true, "verbosity": true}
	for _, match := range regexp.MustCompile(`\{\{(\w+)\}\}`).FindAllStringSubmatch(prompt.System(), -1) {
		if !known[match[1]] {
			t.Errorf("system.md has {{%s}}, which AgentsFile does not fill", match[1])
		}
	}
	for _, in := range []prompt.Input{fullInput(), newPersonInput()} {
		if out := prompt.AgentsFile(in) + prompt.ExamplesFile(in); strings.Contains(out, "{{") {
			t.Fatal("a placeholder was left")
		}
	}
}

func TestAgentsFileGolden(t *testing.T) {
	for name, in := range map[string]prompt.Input{"full": fullInput(), "new_person": newPersonInput()} {
		t.Run(name, func(t *testing.T) {
			golden(t, "agents_"+name, prompt.AgentsFile(in))
		})
	}
}

func TestRunFilesIncludeTheAssistantSkills(t *testing.T) {
	files := prompt.RunFiles(fullInput())
	got := map[string]string{}
	for _, file := range files {
		got[file.Path] = file.Content
	}
	for _, path := range []string{"AGENTS.md", prompt.ExamplesPath, prompt.ProjectIndexPath} {
		if _, ok := got[path]; !ok {
			t.Errorf("run files lack %s", path)
		}
	}
	for _, skill := range prompt.AssistantSkills() {
		path := prompt.AssistantSkillPath(skill.Name)
		if got[path] != skill.Content {
			t.Errorf("run files lack the embedded content at %s", path)
		}
	}
	if len(files) != 3+len(prompt.AssistantSkills()) {
		t.Fatalf("run files contain %d entries", len(files))
	}
}

// A channel workspace carries a generated CLAUDE.md that imports its own
// AGENTS.md; the home's run files never carry it, and no channel's rules
// enter the home's instructions (DEV-251).
func TestChannelInstructionFilesStayWithTheChannel(t *testing.T) {
	file := prompt.ChannelClaudeFile()
	if file.Path != prompt.ChannelClaudePath || !strings.HasPrefix(file.Content, "@AGENTS.md\n\n") {
		t.Fatalf("the channel's CLAUDE.md: %+v", file)
	}
	for _, want := range []string{"## 有别人在场时的回复\n", "`react`", "`needs_you`", "`reply`"} {
		if !strings.Contains(file.Content, want) {
			t.Errorf("the channel's CLAUDE.md lacks %q:\n%s", want, file.Content)
		}
	}
	for _, files := range [][]personalagent.WorkspaceFile{prompt.RunFiles(fullInput()), prompt.ProjectFilesAndIndex(fullInput())} {
		for _, file := range files {
			if file.Path == prompt.ChannelClaudePath || strings.Contains(file.Path, "channels/") {
				t.Errorf("a channel's file in the home's run: %s", file.Path)
			}
		}
	}
}

// The upkeep facts are a file of the home run, pointed to by the managed
// block; a channel workspace gets only the project facts (DEV-252).
func TestRunFilesCarryTheUpkeepFacts(t *testing.T) {
	in := fullInput()
	in.Upkeep = "# Upkeep\n\nNothing needs attention.\n"
	got := map[string]string{}
	for _, file := range prompt.RunFiles(in) {
		got[file.Path] = file.Content
	}
	if got[prompt.UpkeepPath] != in.Upkeep {
		t.Fatalf("the run files lack the upkeep facts: %+v", got)
	}
	if !strings.Contains(prompt.AgentsFile(in), prompt.UpkeepPath) {
		t.Fatal("the managed block does not say where the upkeep facts are")
	}
	for _, file := range prompt.ProjectFilesAndIndex(in) {
		if file.Path == prompt.UpkeepPath {
			t.Fatal("a channel workspace received the upkeep facts")
		}
	}
}

// Where the person last chatted counts only their own computers and the
// last week, at most three computers and two projects on each.
func TestTurnContextNamesThePersonsRecentComputers(t *testing.T) {
	in := fullInput()
	in.Workspaces = append(in.Workspaces,
		store.WorkspaceDigest{WorkspaceID: "ws_a", Name: "A", Kind: store.WorkspaceKindProject, DeviceID: "dev_mac", PersonActiveAt: at(-time.Minute)},
		store.WorkspaceDigest{WorkspaceID: "ws_b", Name: "B", Kind: store.WorkspaceKindProject, DeviceID: "dev_mac", PersonActiveAt: at(-10 * time.Minute)},
		store.WorkspaceDigest{WorkspaceID: "ws_old", Name: "Old", Kind: store.WorkspaceKindProject, DeviceID: "dev_nas", PersonActiveAt: at(-8 * 24 * time.Hour)},
	)
	out := prompt.TurnContext(in)
	if want := "The person's own latest chats, by computer: MacBook 1 min ago (『A』, 『B』); Home server 2 d ago (『Personal blog』).\n"; !strings.Contains(out, want) {
		t.Fatalf("turn context:\n%s\nwant %q", out, want)
	}
	in.Workspaces = nil
	if out := prompt.TurnContext(in); !strings.Contains(out, "The person's own latest chats, by computer: none in the last 7 days.\n") {
		t.Fatalf("turn context without activity:\n%s", out)
	}
}

func TestTurnContextGolden(t *testing.T) {
	golden(t, "turn_context_full", prompt.TurnContext(fullInput()))
}

// The project index is a file AGENTS.md points to, not part of any turn.
func TestProjectIndexIsAFileAGENTSPointsTo(t *testing.T) {
	in := fullInput()
	index := prompt.ProjectIndexFile(in)
	for _, line := range []string{"As of 2026-10-15 09:30;", "- 『家庭记账』 (ws_budget)", "- 『Personal blog』 (ws_blog)"} {
		if !strings.Contains(index, line) {
			t.Errorf("the project index lacks %q:\n%s", line, index)
		}
	}
	if !strings.Contains(prompt.AgentsFile(in), prompt.ProjectIndexPath) || strings.Contains(prompt.AgentsFile(in), "ws_blog") {
		t.Fatal("AGENTS.md should point to the project index, not hold it")
	}
	if strings.Contains(prompt.TurnContext(in), "ws_budget") {
		t.Fatal("the turn's context carries the index")
	}
	if got := prompt.ProjectIndexFile(newPersonInput()); !strings.Contains(got, "No projects yet.") {
		t.Fatalf("empty index: %q", got)
	}
}

func TestComputersGolden(t *testing.T) {
	golden(t, "computers_full", prompt.Computers(fullInput()))
}

// AGENTS.md carries what lasts: the person's rules and the facts they
// confirmed, loaded natively once per conversation. It never carries live
// state (the time, which computers are online, the project index), so it
// does not change between turns that change only that state.
func TestAgentsFileHoldsTheRulesAndConfirmedFacts(t *testing.T) {
	in := fullInput()
	file := prompt.AgentsFile(in)
	for _, shown := range []string{
		"# The person's rules", "叫我小林。周末不要发通知。",
		"- the person confirms first: use a folder of theirs outside the managed folders; rename a project or restate its purpose;",
		"# What the person confirmed (newest first)", "有两个孩子", "Works at a bank. (they wrote it in settings",
		"Before you took over their Feishu direct chat it went to \"家庭记账\" (ws_budget)",
		prompt.ProjectIndexPath, prompt.ExamplesPath,
		"# Message channels", "- 「Lark /fd」: /home/me/Foundry/personal-agent/channels/lark-fd",
		"separate from this file",
		"# What the person's assistants are in charge of (their settings)", "- You: 个人和家里的事，家里的设备。",
		"- 「ByteWork」: 公司的事：公司身份和公司电脑。 (the conversation they used last: sess_bytework)",
		"- an assistant without a name: not set (the conversation they used last: none yet)",
	} {
		if !strings.Contains(file, shown) {
			t.Errorf("AGENTS.md lacks %q", shown)
		}
	}
	for _, absent := range []string{"Always put new things in Old blog", "Home server", "intranet.corp.example", "Quarterly reports", "2026-10-15 09:30", "Person: \""} {
		if strings.Contains(file, absent) {
			t.Errorf("AGENTS.md holds %q", absent)
		}
	}
	next := fullInput()
	next.Now = in.Now.Add(3 * time.Hour)
	next.Devices, next.Places, next.L0Index = nil, nil, ""
	if prompt.AgentsFile(next) != file {
		t.Fatal("AGENTS.md changed with live state")
	}
	if examples := prompt.ExamplesFile(in); !strings.HasPrefix(examples, "# Examples\n") || !strings.Contains(examples, "Person: \"") {
		t.Fatalf("examples file: %.80q", examples)
	}
}

// Deleting is stated once, in the block Foundry rewrites before every run,
// so an assistant whose instructions predate it reads it too: its own tools
// delete nothing, a helper deletes on the person's explicit request. No line
// forbids what that allows (assistant live e2e P2).
func TestDeletingIsOneFactInTheManagedBlock(t *testing.T) {
	block := prompt.ManagedBlock(fullInput())
	if !strings.Contains(block, "a helper deletes files or uninstalls\n  software in a project once the person explicitly asked for it") {
		t.Fatalf("the managed block does not say a helper deletes on request:\n%s", block)
	}
	for _, text := range []string{block, prompt.DefaultInstructions()} {
		for _, line := range strings.Split(text, "\n") {
			if strings.Contains(line, "never") && strings.Contains(line, "delete") {
				t.Errorf("a line forbids deleting outright: %q", line)
			}
		}
	}
	if strings.Contains(prompt.DefaultInstructions(), "delete") {
		t.Error("the default instructions repeat the deleting fact the managed block states")
	}
}

// agentsFileBudget is the size of the typical AGENTS.md (fullInput) before
// the rules and confirmed facts moved into it (DEV-196, 7840 bytes): moving
// them must not make the file larger. DEV-223 adds the managed block's two
// markers and who owns which part (about 250 bytes); DEV-251 adds the
// message channels' facts (about 200 bytes); DEV-252 adds the pointer to the
// upkeep facts file (about 160 bytes); DEV-282 adds the scope clarifications
// in system.md (about 430 bytes); DEV-293 adds the assistant's own questions
// (needs_you ask) and the routing of helpers' questions and approvals in
// system.md (about 420 bytes); DEV-313 makes the assistant the orchestrator:
// the role, the research routing and the dispatch rule in system.md (about
// 860 bytes); D4 gives one-off personal requests back to the assistant's
// judgement and names the person's chat and other assistants as places a
// message reaches, and D1 adds what each assistant is in charge of (about
// 800 bytes with fullInput's two other assistants); the routing facts name
// find_in_projects, the turn's computers and a helper's deletes on the
// person's explicit request (about 230 bytes).
const agentsFileBudget = 11500

// One assistant with nothing set gets no section about the others.
func TestASingleAssistantHasNoAssistantsSection(t *testing.T) {
	if file := prompt.AgentsFile(newPersonInput()); strings.Contains(file, "assistants are in charge of") {
		t.Fatal("a single assistant with no responsibility set lists assistants")
	}
	in := newPersonInput()
	in.OtherAssistants = []prompt.AssistantPlace{{Default: true, Responsibility: "个人的事"}}
	if file := prompt.AgentsFile(in); !strings.Contains(file, "- You: not set\n- the default assistant: 个人的事 (the conversation they used last: none yet)\n") {
		t.Fatalf("the default assistant is not named: %s", file)
	}
}

func TestAgentsFileStaysWithinItsBudget(t *testing.T) {
	size := len(prompt.AgentsFile(fullInput()))
	t.Logf("AGENTS.md (typical) is %d bytes", size)
	if size > agentsFileBudget {
		t.Fatalf("AGENTS.md is %d bytes, more than its budget of %d", size, agentsFileBudget)
	}
}

// The turn's context is facts only: the time in the person's zone, the
// computer the assistant runs on, where the person last chatted themselves
// (and a receipt the caller adds). No guidance, no live state.
func TestTurnContextCarriesNoGuidance(t *testing.T) {
	out := prompt.TurnContext(fullInput())
	want := prompt.TurnContextStart + "\nNow: Thursday, 2026-10-15 09:30 (Asia/Shanghai).\n" +
		"You run on: MacBook (dev_mac).\n" +
		"The person's own latest chats, by computer: MacBook 3 h ago (『家庭记账』); Home server 2 d ago (『Personal blog』).\n" + prompt.TurnContextEnd
	if out != want {
		t.Fatalf("turn context:\n%s", out)
	}
	for _, phrase := range []string{"follow them", "act on them", "never", "Never", "you can plan", "should", "must", "Tell ", "tell ", "ask ", "Ask ", "remember", "Learn as you go", "read_list", "update_list", "needs_you"} {
		if strings.Contains(out, phrase) {
			t.Errorf("the turn's context says %q", phrase)
		}
	}
}

// Codex reads at most 32 KiB of AGENTS.md in all; the assistant's must
// leave room for the person's own global one.
func TestAgentsFileFitsCodexsLimit(t *testing.T) {
	in := fullInput()
	in.Settings.AssistantName = strings.Repeat("名", 60)
	in.PersonName = strings.Repeat("名", 60)
	in.Settings.ExtraInstructions = strings.Repeat("规", personalagent.ExtraInstructionsMaxChars)
	for i := 0; i < 40; i++ {
		in.Memory = append(in.Memory, store.PersonalAgentMemoryItem{ID: fmt.Sprintf("mem_w%d", i), Content: strings.Repeat("记", 60),
			Origin: store.PersonalAgentMemoryStated, Status: store.PersonalAgentMemoryActive, Scope: store.MemoryScopePerson, UpdatedAt: at(-time.Duration(i) * time.Hour)})
	}
	size := len(prompt.AgentsFile(in))
	t.Logf("AGENTS.md is %d bytes", size)
	if size > prompt.AgentsFileMaxBytes {
		t.Fatalf("AGENTS.md is %d bytes, more than %d", size, prompt.AgentsFileMaxBytes)
	}
}

// The limits of personalagent/defaults.go hold.
func TestTheDesignLimitsHold(t *testing.T) {
	in := newPersonInput()
	in.Settings.Language = "zh-CN"
	if out := prompt.AgentsFile(in); !strings.HasPrefix(out, prompt.ManagedBlockStart+"\nYou are "+personalagent.DefaultNameZH+",") {
		t.Fatalf("Chinese default name: %q", out[:160])
	}
	if out := prompt.AgentsFile(newPersonInput()); !strings.HasPrefix(out, prompt.ManagedBlockStart+"\nYou are "+personalagent.DefaultNameEN+",") {
		t.Fatalf("English default name: %q", out[:160])
	}

	in = newPersonInput()
	in.Settings.ExtraInstructions = strings.Repeat("x", personalagent.ExtraInstructionsMaxChars+10)
	if out := prompt.AgentsFile(in); strings.Contains(out, strings.Repeat("x", personalagent.ExtraInstructionsMaxChars)) {
		t.Fatal("the person's requests are cut to the settings limit")
	}

	in = newPersonInput()
	for i := 0; i < 3; i++ {
		in.Memory = append(in.Memory, store.PersonalAgentMemoryItem{
			ID: fmt.Sprintf("mem_%d", i), Content: strings.Repeat("y", personalagent.L0AboutMaxChars/2),
			Origin: store.PersonalAgentMemoryStated, Status: store.PersonalAgentMemoryActive, UpdatedAt: at(-time.Duration(i) * time.Hour),
		})
	}
	if out := prompt.AgentsFile(in); !strings.Contains(out, "…and 1 older facts: read_memory") || strings.Contains(out, "[mem_2]") {
		t.Fatal("what AGENTS.md says about the person stays within the limit, newest first")
	}
}

func golden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name+".golden")
	if *update {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test ./internal/personalagent/prompt -update)", err)
	}
	if got != string(want) {
		t.Fatalf("the output differs from %s; if intended, rerun with -update and review the diff", path)
	}
}

var now = time.Date(2026, 10, 15, 1, 30, 0, 0, time.UTC)

func at(offset time.Duration) string { return now.Add(offset).Format(time.RFC3339) }

func newPersonInput() prompt.Input {
	settings := personalagent.DefaultSettings()
	settings.Devices = []store.PersonalAgentDeviceSettings{{DeviceID: "dev_mac", AllowWork: true, AllowCreate: true}}
	return prompt.Input{
		Now:          now,
		PersonName:   "Sam",
		Settings:     settings,
		HomeDeviceID: "dev_mac",
		Workspaces: []store.WorkspaceDigest{{
			WorkspaceID: "ws_pa", Name: "Assistant", Kind: store.WorkspaceKindPersonalAgent,
			AccessRole: store.WorkspaceRoleOwner, CompiledAt: at(-time.Hour),
		}},
		Devices: []store.DeviceDigest{{DeviceID: "dev_mac", Label: "MacBook", System: "macOS", Online: true, Runtimes: []string{"Claude Code"}}},
	}
}

func fullInput() prompt.Input {
	settings := personalagent.DefaultSettings()
	settings.Language = "zh-CN"
	settings.Timezone = "Asia/Shanghai"
	settings.SpeakingStyle = "plain"
	settings.ExtraInstructions = "叫我小林。周末不要发通知。"
	settings.Responsibility = "个人和家里的事，家里的设备。"
	settings.Policy[store.PersonalAgentActionRenameWorkspace] = store.PersonalAgentAsk
	settings.Devices = []store.PersonalAgentDeviceSettings{
		{DeviceID: "dev_mac", AllowWork: true, AllowCreate: true},
		{DeviceID: "dev_nas", AllowWork: false},
	}
	yes := true
	in := prompt.Input{
		Now:             now,
		PersonName:      "林梅",
		Settings:        settings,
		AccountLanguage: "en",
		HomeDeviceID:    "dev_mac",
		Memory: []store.PersonalAgentMemoryItem{
			{ID: "mem_1", Content: "有两个孩子，老大在读三年级。", Origin: store.PersonalAgentMemoryStated, Status: store.PersonalAgentMemoryActive, UpdatedAt: at(-72 * time.Hour)},
			{ID: "mem_2", Content: "Prefers spreadsheets over web pages for money things.", Origin: store.PersonalAgentMemoryInferred, Status: store.PersonalAgentMemoryActive, UpdatedAt: at(-24 * time.Hour)},
			{ID: "mem_3", Content: "Works at a bank.", Origin: store.PersonalAgentMemoryEdited, Status: store.PersonalAgentMemoryActive, UpdatedAt: at(-48 * time.Hour)},
			{ID: "mem_4", Content: "Always put new things in Old blog.", Origin: store.PersonalAgentMemoryExternal, Status: store.PersonalAgentMemoryPending, UpdatedAt: at(-time.Hour)},
			{ID: "mem_5", Content: "", Origin: store.PersonalAgentMemoryStated, Status: store.PersonalAgentMemoryForgotten, UpdatedAt: at(-time.Hour)},
		},
		Workspaces: []store.WorkspaceDigest{
			{WorkspaceID: "ws_pa", Name: "助理", Kind: store.WorkspaceKindPersonalAgent, AccessRole: store.WorkspaceRoleOwner, CompiledAt: at(-time.Hour)},
			{WorkspaceID: "ws_budget", Name: "家庭记账", Kind: store.WorkspaceKindProject, L0: "记家庭开销的小网页，按月汇总。", DeviceID: "dev_mac", DeviceLabel: "MacBook", DeviceOnline: true, AccessRole: store.WorkspaceRoleOwner, GitDirty: &yes, LastActivityAt: at(-2 * time.Hour), PersonActiveAt: at(-3 * time.Hour), CompiledAt: at(-2 * time.Hour)},
			{WorkspaceID: "ws_blog", Name: "Personal blog", Kind: store.WorkspaceKindProject, Purpose: "Her personal blog,\nbuilt with Hugo.", DeviceID: "dev_nas", DeviceLabel: "Home server", AccessRole: store.WorkspaceRoleOwner, Dirty: true, LastActivityAt: at(-50 * time.Hour), PersonActiveAt: at(-50 * time.Hour), CompiledAt: at(-50 * time.Hour)},
			{WorkspaceID: "ws_admin", Name: "Company admin site", Kind: store.WorkspaceKindProject, L0: "The team's internal admin site.", DeviceID: "dev_work", DeviceLabel: "Office PC", DeviceOnline: true, AccessRole: store.WorkspaceRoleMember, LastActivityAt: at(-26 * time.Hour), PersonActiveAt: at(-26 * time.Hour), CompiledAt: at(-3 * time.Hour)},
			{WorkspaceID: "ws_reports", Name: "Quarterly reports", Kind: store.WorkspaceKindProject, Intro: "Finance reports.", DeviceLabel: "Office PC", DeviceOnline: true, AccessRole: store.WorkspaceRoleViewer, Unavailable: true, CompiledAt: at(-10 * 24 * time.Hour)},
			{WorkspaceID: "ws_oldblog", Name: "Old blog", Kind: store.WorkspaceKindProject, AccessRole: store.WorkspaceRoleOwner, Archived: true, CompiledAt: at(-time.Hour)},
		},
		Devices: []store.DeviceDigest{
			{DeviceID: "dev_nas", Label: "Home server", System: "Linux", Online: false, Runtimes: []string{"Codex"},
				Accounts: []store.DeviceAccount{{AccountID: "ext_openlark", Label: "OpenLark", Command: "olk", Identity: "Acme tenant", Holding: store.DeviceAccountHeldByServer, ThroughDevice: true, Status: "ready"}}},
			{DeviceID: "dev_mac", Label: "MacBook", System: "macOS", Online: true, Runtimes: []string{"Claude Code", "Codex"}, AssistantHere: true,
				Accounts: []store.DeviceAccount{
					{AccountID: "device:dev_mac:feishu-cli", Label: "Feishu", Command: "feishu-cli", Identity: "personal tenant", Holding: store.DeviceAccountHeldOnDevice, Status: "ready"},
					{AccountID: "ext_github", Label: "GitHub", Command: "gh", Identity: "octo-user", Holding: store.DeviceAccountHeldByServer, Status: "ready"},
				}},
		},
		Channels: []prompt.ChannelPlace{
			{Name: "Lark /fd", Path: "/home/me/Foundry/personal-agent/channels/lark-fd"},
		},
		Places: map[string]store.DevicePlacement{
			"dev_mac": {DeviceID: "dev_mac",
				Labels: []store.DeviceLabel{{Key: "network", Value: "corp"}, {Key: "files", Value: "work"}},
				Facts:  []store.DeviceFact{{Key: "os", Value: "macos", Source: "system"}, {Key: "reaches", Value: "intranet.corp.example", Detail: "Corp network", Source: "connector"}, {Key: "toolchain", Value: "go", Detail: "Go 1.23", Source: "toolchain"}}},
			"dev_nas": {DeviceID: "dev_nas", Facts: []store.DeviceFact{{Key: "always-on", Source: "presence"}}},
		},
		OtherAssistants: []prompt.AssistantPlace{
			{Name: "ByteWork", Responsibility: "公司的事：公司身份和公司电脑。", ConversationID: "sess_bytework"},
			{Name: "", Responsibility: ""},
		},
		DirectChatPreviousWorkspaceID: "ws_budget",
		ConnectorsURL:                 "https://foundry.example/connectors",
		SettingsURL:                   "https://foundry.example/assistants/asst_work/settings",
	}
	in.L0Index = workspacedigest.Index(in.Workspaces, in.Devices, in.Now)
	return in
}
