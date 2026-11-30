package workspacedigest

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

const (
	indexNameRunes  = 40
	indexLabelRunes = 30
	// indexAccountNames is how many of a computer's own logins its line names.
	indexAccountNames = 8
)

// Index is the L0 index the assistant starts each conversation with: one
// line per device the person owns, then one per project, most recently
// active first, at most personalagent.L0IndexMaxEntries projects and
// personalagent.L0IndexMaxTokens tokens (EstimateTokens) in all; each line
// names the project's summary file, and what does not fit is counted.
// Archived projects and the assistant's own workspace are left out.
func Index(digests []store.WorkspaceDigest, devices []store.DeviceDigest, now time.Time) string {
	slugs := ProjectSlugs(digests)
	projects := []store.WorkspaceDigest{}
	for _, digest := range digests {
		if !digest.Archived && digest.Kind != store.WorkspaceKindPersonalAgent {
			projects = append(projects, digest)
		}
	}
	sort.SliceStable(projects, func(i, j int) bool {
		left, _ := parseTime(projects[i].LastActivityAt)
		right, _ := parseTime(projects[j].LastActivityAt)
		if !left.Equal(right) {
			return left.After(right)
		}
		return projects[i].Name < projects[j].Name
	})
	sortedDevices := append([]store.DeviceDigest{}, devices...)
	sort.SliceStable(sortedDevices, func(i, j int) bool { return sortedDevices[i].Label < sortedDevices[j].Label })

	// The closing line is reserved, so it always fits.
	budget := personalagent.L0IndexMaxTokens - EstimateTokens(moreLine(len(projects)))
	lines := []string{}
	add := func(line string) bool {
		cost := EstimateTokens(line + "\n")
		if cost > budget {
			return false
		}
		budget -= cost
		lines = append(lines, line)
		return true
	}
	add(fmt.Sprintf("Computers (%d):", len(sortedDevices)))
	computers := ComputerSlugs(sortedDevices)
	for _, device := range sortedDevices {
		if !add(deviceLine(device, computers[device.DeviceID])) {
			break
		}
	}
	if any := AnyComputerAccounts(sortedDevices); len(any) > 0 {
		add("Accounts usable from any computer: " + NameList(any, DisplayNames(any)))
	}
	add(fmt.Sprintf("Projects (%d), most recently active first:", len(projects)))
	listed := 0
	for _, project := range projects {
		if listed == personalagent.L0IndexMaxEntries || !add(projectLine(project, slugs[project.WorkspaceID], now)) {
			break
		}
		listed++
	}
	if listed < len(projects) {
		lines = append(lines, moreLine(len(projects)-listed))
	}
	return strings.Join(lines, "\n")
}

func moreLine(count int) string {
	return fmt.Sprintf("…and %d more projects: their summaries are in %s/.", count, ProjectFilesDir)
}

func deviceLine(device store.DeviceDigest, slug string) string {
	parts := []string{fmt.Sprintf("- %s (%s)", textcut.Excerpt(device.Label, indexLabelRunes), device.DeviceID)}
	if device.System != "" {
		parts = append(parts, device.System)
	}
	parts = append(parts, map[bool]string{true: "online", false: "offline"}[device.Online])
	if device.AssistantHere {
		parts = append(parts, "you run here")
	}
	if len(device.Runtimes) > 0 {
		parts = append(parts, "runs "+strings.Join(device.Runtimes, ", "))
	}
	if len(device.Resources) > 0 {
		parts = append(parts, "has "+strings.Join(device.Resources, ", "))
	}
	bound := BoundAccounts(device)
	if accounts := accountNames(bound, DisplayNames(bound), indexAccountNames, ComputerFilesDir+"/"+slug+".md"); accounts != "" {
		parts = append(parts, "accounts: "+accounts)
	}
	parts = append(parts, fmt.Sprintf("%d projects", device.WorkspaceCount))
	return strings.Join(parts, " · ")
}

// accountNames lists a computer's own logins, up to limit, then how many more
// its computer file has.
func accountNames(bound []store.DeviceAccount, names map[string]string, limit int, file string) string {
	shown, more := bound, 0
	if len(shown) > limit {
		shown, more = shown[:limit], len(bound)-limit
	}
	text := NameList(shown, names)
	if more > 0 {
		text += fmt.Sprintf(", +%d more in %s", more, file)
	}
	return text
}

func projectLine(digest store.WorkspaceDigest, slug string, now time.Time) string {
	parts := []string{fmt.Sprintf("- 『%s』 (%s)", textcut.Excerpt(digest.Name, indexNameRunes), digest.WorkspaceID)}
	where := textcut.Excerpt(digest.DeviceLabel, indexLabelRunes)
	switch {
	case digest.Unavailable:
		where += ", folder unavailable"
	case !digest.DeviceOnline:
		where += ", offline"
	}
	parts = append(parts, "on "+where)
	if day := dayOf(digest.LastActivityAt); day != "" {
		parts = append(parts, "active "+day)
	}
	if digest.AccessRole != "" && digest.AccessRole != store.WorkspaceRoleOwner {
		parts = append(parts, "you are "+digest.AccessRole)
	}
	verified := "verified " + dayOf(digest.CompiledAt)
	if Stale(digest, now) {
		verified += ", stale"
	}
	parts = append(parts, verified)
	line := strings.Join(parts, " · ")
	if about := L0Line(digest); about != "" {
		line += " — " + about
	}
	if slug != "" {
		line += " · " + ProjectFilesDir + "/" + slug + ".md"
	}
	return line
}

// L0Line is a project's line of the index: the summary's, else its
// purpose, its intro's first sentence or its latest work, at most
// personalagent.DigestL0MaxChars characters.
func L0Line(digest store.WorkspaceDigest) string {
	line := strings.TrimSpace(digest.L0)
	if line == "" {
		line = strings.TrimSpace(digest.Purpose)
	}
	if line == "" {
		line = firstSentence(digest.Intro)
	}
	if line == "" && len(digest.RecentSessions) > 0 {
		titles := []string{}
		for _, session := range digest.RecentSessions {
			if len(titles) == 3 {
				break
			}
			titles = append(titles, session.Title)
		}
		line = "recent: " + strings.Join(titles, "; ")
	}
	return textcut.Excerpt(strings.Join(strings.Fields(line), " "), personalagent.DigestL0MaxChars)
}

func firstSentence(text string) string {
	for i, r := range text {
		if r == '。' || r == '！' || r == '？' || ((r == '.' || r == '!' || r == '?') && (i+1 == len(text) || text[i+1] == ' ')) {
			return text[:i+len(string(r))]
		}
	}
	return text
}

// Stale reports a digest to check live before acting on it: its summary
// predates what it summarizes, or nothing about it changed in a week.
func Stale(digest store.WorkspaceDigest, now time.Time) bool {
	if digest.Dirty {
		return true
	}
	compiled, ok := parseTime(digest.CompiledAt)
	return !ok || now.Sub(compiled) > personalagent.DigestStaleAfter
}

func dayOf(value string) string {
	at, ok := parseTime(value)
	if !ok {
		return ""
	}
	return at.UTC().Format("2006-01-02")
}

func isCJK(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// EstimateTokens bounds how many model tokens text takes, erring high: a
// CJK character as 1.2 tokens, any other non-ASCII character as one, ASCII
// as one per three characters.
func EstimateTokens(text string) int {
	tokens := 0.0
	for _, r := range text {
		switch {
		case isCJK(r):
			tokens += 1.2
		case r > unicode.MaxASCII:
			tokens++
		default:
			tokens += 1.0 / 3
		}
	}
	return int(math.Ceil(tokens))
}
