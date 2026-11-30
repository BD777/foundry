package workspacedigest

import (
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Synthetic: one person, two computers. The Mac has the person's own Feishu
// CLI login; byte-dev has OpenLark through its network (server-held) and the
// project_a workspace. Index line, computer file and the account facts must
// name the same accounts, and only on the computer they belong to.
func syntheticComputers() []store.DeviceDigest {
	openLark := store.DeviceAccount{AccountID: "ext_openlark", Label: "OpenLark", Command: "olk", Identity: "Acme tenant", Holding: store.DeviceAccountHeldByServer, ThroughDevice: true, Status: "ready"}
	feishu := store.DeviceAccount{AccountID: "device:dev_mac:feishu-cli", Label: "Feishu", Command: "feishu-cli", Identity: "personal tenant", Holding: store.DeviceAccountHeldOnDevice, Status: "ready"}
	return []store.DeviceDigest{
		{DeviceID: "dev_byte", Label: "byte-dev", System: "Linux", Online: true, Runtimes: []string{"claude"}, Resources: []string{"browser"}, Reaches: []string{"intranet.corp.example (Corp network)"}, Accounts: []store.DeviceAccount{openLark}, WorkspaceCount: 1},
		{DeviceID: "dev_mac", Label: "CanWendeMac-mini", System: "macOS", Online: true, Runtimes: []string{"claude", "codex"}, Accounts: []store.DeviceAccount{feishu}, AssistantHere: true, WorkspaceCount: 0},
	}
}

func TestComputerAccountsAppearWhereTheyAreUsable(t *testing.T) {
	now := time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC)
	devices := syntheticComputers()

	index := Index(nil, devices, now)
	if !strings.Contains(index, "- byte-dev (dev_byte) · Linux · online · runs claude · has browser · accounts: OpenLark (olk) · 1 projects") {
		t.Fatalf("byte-dev index line lacks OpenLark:\n%s", index)
	}
	for _, line := range strings.Split(index, "\n") {
		if strings.HasPrefix(line, "- CanWendeMac-mini") && strings.Contains(line, "OpenLark") {
			t.Fatalf("OpenLark leaked onto the Mac: %s", line)
		}
	}

	files := ComputerFiles(devices, now)
	byPath := map[string]string{}
	for _, file := range files {
		byPath[file.Path] = file.Content
	}
	byteFile, ok := byPath[ComputerFilesDir+"/byte-dev.md"]
	if !ok {
		t.Fatalf("no computers/byte-dev.md in %v", keysOf(byPath))
	}
	for _, want := range []string{
		"# Computer 『byte-dev』",
		"- state: online",
		"- resources: browser",
		"- reaches: intranet.corp.example (Corp network)",
		"## Accounts",
		"- OpenLark (olk) — server-held, through this computer's network; Acme tenant; ready",
		"- as of: 2026-11-30 02:00 UTC",
	} {
		if !strings.Contains(byteFile, want) {
			t.Fatalf("byte-dev.md lacks %q:\n%s", want, byteFile)
		}
	}
	macFile := byPath[ComputerFilesDir+"/canwendemac-mini.md"]
	if strings.Contains(macFile, "OpenLark") {
		t.Fatalf("Mac file names OpenLark:\n%s", macFile)
	}
	if !strings.Contains(macFile, "- you run here\n") || !strings.Contains(macFile, "- Feishu (feishu-cli) — device login on this computer; personal tenant; ready") {
		t.Fatalf("Mac file lacks its own device login:\n%s", macFile)
	}
}

func TestComputerIndexPointsAtTheFileForTheRest(t *testing.T) {
	now := time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC)
	accounts := []store.DeviceAccount{}
	for _, name := range []string{"A", "B", "C", "D", "E", "F", "G", "H", "I", "J"} {
		accounts = append(accounts, store.DeviceAccount{AccountID: "ext_" + name, Label: name, Holding: store.DeviceAccountHeldByServer, ThroughDevice: true, Status: "ready"})
	}
	index := Index(nil, []store.DeviceDigest{{DeviceID: "dev_x", Label: "Box", Accounts: accounts}}, now)
	want := "accounts: A, B, C, D, E, F, G, H, +2 more in .foundry/computers/box.md"
	if !strings.Contains(index, want) {
		t.Fatalf("index lacks %q:\n%s", want, index)
	}
}

func TestComputerSlugsStayDistinct(t *testing.T) {
	slugs := ComputerSlugs([]store.DeviceDigest{
		{DeviceID: "dev_aaaa1111", Label: "Office PC"},
		{DeviceID: "dev_bbbb2222", Label: "Office PC"},
		{DeviceID: "dev_cccc3333", Label: "  "},
	})
	seen := map[string]bool{}
	for id, slug := range slugs {
		if seen[slug] {
			t.Fatalf("%s reuses slug %q: %v", id, slug, slugs)
		}
		seen[slug] = true
	}
	if slugs["dev_cccc3333"] != "computer" {
		t.Fatalf("unnamed computer slug = %q, want computer", slugs["dev_cccc3333"])
	}
}

func keysOf(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	return keys
}

// A login's state maps to one of the three words, or is not listed at all when
// the computer cannot use it: not installed, unavailable or unreadable are not
// "needs sign-in".
func TestAccountStatusIsOneOfThreeWordsOrNotListed(t *testing.T) {
	type mapped struct {
		word   string
		listed bool
	}
	cases := map[string]mapped{
		"ready": {AccountReady, true}, "expiring": {AccountExpiring, true},
		"expired": {AccountNeedsSignIn, true}, "signed_out": {AccountNeedsSignIn, true}, "needs_reauth": {AccountNeedsSignIn, true},
		"not_installed": {"", false}, "unavailable": {"", false}, "error": {"", false}, "": {"", false},
	}
	for raw, want := range cases {
		word, listed := AccountStatus(raw)
		if word != want.word || listed != want.listed {
			t.Fatalf("AccountStatus(%q) = %q, %v; want %q, %v", raw, word, listed, want.word, want.listed)
		}
	}
	index := Index(nil, []store.DeviceDigest{{DeviceID: "dev_x", Label: "Box", Accounts: []store.DeviceAccount{
		{AccountID: "ext_gh", Label: "GitHub", Command: "gh", Holding: store.DeviceAccountHeldByServer, ThroughDevice: true, Status: AccountNeedsSignIn},
		{AccountID: "ext_ok", Label: "Feishu", Holding: store.DeviceAccountHeldOnDevice, Status: AccountReady},
	}}}, time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC))
	if !strings.Contains(index, "accounts: GitHub (gh) [needs sign-in], Feishu") {
		t.Fatalf("index does not word the login's state:\n%s", index)
	}
}

// Synthetic: a login any computer can use is named once, in the index's own
// line, and no computer's list or file repeats it.
func TestAnyComputerLoginsAreNamedOnceInTheIndex(t *testing.T) {
	now := time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC)
	cloudflare := store.DeviceAccount{AccountID: "xacc_cf", Label: "Cloudflare", Command: "cf", Identity: "ops@example", Holding: store.DeviceAccountHeldByServer, Status: "ready"}
	openLark := store.DeviceAccount{AccountID: "ext_openlark", Label: "OpenLark", Command: "olk", Holding: store.DeviceAccountHeldByServer, ThroughDevice: true, Status: "ready"}
	devices := []store.DeviceDigest{
		{DeviceID: "dev_byte", Label: "byte-dev", Online: true, Accounts: []store.DeviceAccount{openLark, cloudflare}},
		{DeviceID: "dev_mac", Label: "CanWendeMac-mini", Online: true, Accounts: []store.DeviceAccount{cloudflare}},
	}
	index := Index(nil, devices, now)
	if got := strings.Count(index, "Accounts usable from any computer: Cloudflare (cf)"); got != 1 {
		t.Fatalf("any-computer line appears %d times:\n%s", got, index)
	}
	for _, line := range strings.Split(index, "\n") {
		if strings.HasPrefix(line, "- ") && strings.Contains(line, "Cloudflare") {
			t.Fatalf("a computer line repeats the any-computer login: %s", line)
		}
	}
	byPath := map[string]string{}
	for _, file := range ComputerFiles(devices, now) {
		byPath[file.Path] = file.Content
	}
	byte := byPath[ComputerFilesDir+"/byte-dev.md"]
	if strings.Contains(byte, "Cloudflare") || !strings.Contains(byte, "Logins any computer can use are listed once in the project index.") {
		t.Fatalf("byte-dev.md repeats or omits the any-computer logins:\n%s", byte)
	}
}

// Synthetic: two different logins with the same name and identity stay apart
// by the tail of their ids, and the same login listed twice is listed once.
func TestSameNameAndIdentityStayApart(t *testing.T) {
	now := time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC)
	feishuA := store.DeviceAccount{AccountID: "ext_a", Label: "Feishu", Command: "feishu-cli", Identity: "邓灿文", Holding: store.DeviceAccountHeldByServer, Status: "ready"}
	feishuB := feishuA
	feishuB.AccountID = "ext_b"
	devices := []store.DeviceDigest{{DeviceID: "dev_byte", Label: "byte-dev", Accounts: []store.DeviceAccount{feishuA, feishuA, feishuB}}}
	index := Index(nil, devices, now)
	want := "Accounts usable from any computer: Feishu (feishu-cli) [" + shortWorkspaceID("ext_a") + "], Feishu (feishu-cli) [" + shortWorkspaceID("ext_b") + "]"
	if !strings.Contains(index, want) {
		t.Fatalf("index lacks %q:\n%s", want, index)
	}
	file := ComputerFiles(devices, now)[0].Content
	if got := strings.Count(file, "- Feishu (feishu-cli)"); got != 0 {
		t.Fatalf("any-computer logins are repeated in the computer file (%d):\n%s", got, file)
	}
}

// Synthetic: the same device login on two computers is two logins, each on its
// own computer, so neither takes a tail; a bound login and an any-computer
// login with the same name sit in different lists and do not collide either.
func TestSameNameOnDifferentComputersTakesNoTail(t *testing.T) {
	now := time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC)
	awsByte := store.DeviceAccount{AccountID: "device:dev_byte:aws", Label: "AWS CLI", Command: "aws", Holding: store.DeviceAccountHeldOnDevice, Status: "ready"}
	awsMac := store.DeviceAccount{AccountID: "device:dev_mac:aws", Label: "AWS CLI", Command: "aws", Holding: store.DeviceAccountHeldOnDevice, Status: "ready"}
	feishuBound := store.DeviceAccount{AccountID: "device:dev_byte:feishu-cli", Label: "Feishu", Command: "feishu-cli", Holding: store.DeviceAccountHeldOnDevice, Status: "ready"}
	feishuAny := store.DeviceAccount{AccountID: "ext_feishu", Label: "Feishu", Command: "feishu-cli", Holding: store.DeviceAccountHeldByServer, Status: "ready"}
	devices := []store.DeviceDigest{
		{DeviceID: "dev_byte", Label: "byte-dev", Online: true, Accounts: []store.DeviceAccount{awsByte, feishuBound, feishuAny}},
		{DeviceID: "dev_mac", Label: "CanWendeMac-mini", Online: true, Accounts: []store.DeviceAccount{awsMac}},
	}
	index := Index(nil, devices, now)
	for _, want := range []string{"accounts: AWS CLI (aws), Feishu (feishu-cli) ·", "accounts: AWS CLI (aws) ·"} {
		if !strings.Contains(index, want) {
			t.Fatalf("index lacks %q:\n%s", want, index)
		}
	}
	if strings.Contains(index, "[") {
		t.Fatalf("a login took a tail it does not need:\n%s", index)
	}
}

// Synthetic: logins that collide within one list take the app they belong to
// as the tail; only when the apps do not tell them apart does the id show.
func TestCollidingLoginsTakeTheirAppNameThenTheirID(t *testing.T) {
	now := time.Date(2026, 11, 30, 2, 0, 0, 0, time.UTC)
	feishuA := store.DeviceAccount{AccountID: "ext_a", Label: "Feishu", Command: "feishu-cli", Identity: "邓灿文", AppName: "飞书应用A", Holding: store.DeviceAccountHeldByServer, Status: "ready"}
	feishuB := store.DeviceAccount{AccountID: "ext_b", Label: "Feishu", Command: "feishu-cli", Identity: "邓灿文", AppName: "飞书应用B", Holding: store.DeviceAccountHeldByServer, Status: "ready"}
	index := Index(nil, []store.DeviceDigest{{DeviceID: "dev_byte", Label: "byte-dev", Accounts: []store.DeviceAccount{feishuA, feishuB}}}, now)
	want := "Accounts usable from any computer: Feishu (feishu-cli) [飞书应用A], Feishu (feishu-cli) [飞书应用B]"
	if !strings.Contains(index, want) {
		t.Fatalf("index lacks %q:\n%s", want, index)
	}

	sameApp := feishuB
	sameApp.AppName = "飞书应用A"
	index = Index(nil, []store.DeviceDigest{{DeviceID: "dev_byte", Label: "byte-dev", Accounts: []store.DeviceAccount{feishuA, sameApp}}}, now)
	want = "Feishu (feishu-cli) [" + shortWorkspaceID("ext_a") + "], Feishu (feishu-cli) [" + shortWorkspaceID("ext_b") + "]"
	if !strings.Contains(index, want) {
		t.Fatalf("apps that do not tell logins apart: index lacks %q:\n%s", want, index)
	}
}
