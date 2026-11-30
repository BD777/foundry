package workspacedigest

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/redact"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// ComputerFilesDir is where the assistant finds one file per computer the
// person owns: what it runs and which logins its sessions may use there. The
// index names each computer's file; the files are written with the project
// files and pruned the same way.
const ComputerFilesDir = ".foundry/computers"

// ComputerFiles are one file per computer, from the same device digests the
// index lists, so the accounts a file names are the ones the index names.
func ComputerFiles(devices []store.DeviceDigest, now time.Time) []personalagent.WorkspaceFile {
	slugs := ComputerSlugs(devices)
	files := make([]personalagent.WorkspaceFile, 0, len(devices))
	for _, device := range devices {
		files = append(files, personalagent.WorkspaceFile{
			Path:    ComputerFilesDir + "/" + slugs[device.DeviceID] + ".md",
			Content: computerFile(device, now),
		})
	}
	return files
}

// BoundToComputer reports whether a login is one its computer's own sessions
// use there: a device login, or a server-held account through its network. A
// server-held account any computer can use is bound to none.
func BoundToComputer(account store.DeviceAccount) bool {
	return account.Holding == store.DeviceAccountHeldOnDevice || account.ThroughDevice
}

// uniqueAccounts keeps the first account of each account id.
func uniqueAccounts(accounts []store.DeviceAccount) []store.DeviceAccount {
	seen := map[string]bool{}
	out := []store.DeviceAccount{}
	for _, account := range accounts {
		if !seen[account.AccountID] {
			seen[account.AccountID] = true
			out = append(out, account)
		}
	}
	return out
}

// BoundAccounts are the logins a computer's sessions use on it, each once.
func BoundAccounts(device store.DeviceDigest) []store.DeviceAccount {
	bound := []store.DeviceAccount{}
	for _, account := range uniqueAccounts(device.Accounts) {
		if BoundToComputer(account) {
			bound = append(bound, account)
		}
	}
	return bound
}

// AnyComputerAccounts are the server-held logins any computer can use, each
// once across the person's computers, in name order.
func AnyComputerAccounts(devices []store.DeviceDigest) []store.DeviceAccount {
	all := []store.DeviceAccount{}
	for _, device := range devices {
		for _, account := range device.Accounts {
			if !BoundToComputer(account) {
				all = append(all, account)
			}
		}
	}
	out := uniqueAccounts(all)
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Label != out[j].Label {
			return out[i].Label < out[j].Label
		}
		return out[i].AccountID < out[j].AccountID
	})
	return out
}

// DisplayNames names the logins of one list (one computer's own logins, or
// the logins any computer can use) as the index, the computer files and
// list_computers show them. Only logins that share a name within the list get a
// tail: the app or instance they belong to ("byte-dev OpenLark (内网)"), else
// the tail of their id. Logins on different computers never share a list, so
// they never take a tail.
func DisplayNames(accounts []store.DeviceAccount) map[string]string {
	unique := uniqueAccounts(accounts)
	counts := map[string]int{}
	for _, account := range unique {
		counts[AccountName(account)]++
	}
	tails := map[string]string{}
	tailCount := map[string]int{}
	for _, account := range unique {
		if counts[AccountName(account)] > 1 && strings.TrimSpace(account.AppName) != "" {
			tails[account.AccountID] = oneLine(redact.Text(account.AppName))
			tailCount[tails[account.AccountID]]++
		}
	}
	names := make(map[string]string, len(unique))
	for _, account := range unique {
		name := AccountName(account)
		if counts[name] > 1 {
			tail := tails[account.AccountID]
			if tail == "" || tailCount[tail] > 1 {
				tail = shortWorkspaceID(account.AccountID)
			}
			name += " [" + tail + "]"
		}
		names[account.AccountID] = name
	}
	return names
}

// NameList is accounts as one line of names, each with its state in brackets
// unless it is ready.
func NameList(accounts []store.DeviceAccount, names map[string]string) string {
	parts := make([]string, 0, len(accounts))
	for _, account := range accounts {
		name := names[account.AccountID]
		if name == "" {
			name = AccountName(account)
		}
		if account.Status != AccountReady {
			name += " [" + account.Status + "]"
		}
		parts = append(parts, name)
	}
	return strings.Join(parts, ", ")
}

// ComputerSlugs maps every computer's id to its file's name without .md.
// Computers sharing a name get the tail of their id, so every file is distinct.
func ComputerSlugs(devices []store.DeviceDigest) map[string]string {
	bases := make(map[string]string, len(devices))
	counts := map[string]int{}
	for _, device := range devices {
		base := slugOf(device.Label, "computer")
		bases[device.DeviceID] = base
		counts[base]++
	}
	slugs := make(map[string]string, len(devices))
	for _, device := range devices {
		slug := bases[device.DeviceID]
		if counts[slug] > 1 {
			slug += "-" + shortWorkspaceID(device.DeviceID)
		}
		slugs[device.DeviceID] = slug
	}
	return slugs
}

// Account states as the assistant reads them: the same words in the index,
// the computer files and list_computers.
const (
	AccountReady       = "ready"
	AccountExpiring    = "expiring"
	AccountNeedsSignIn = "needs sign-in"
)

// AccountStatus maps a connector or device-login state to one of the three
// words above. listed is false for a login the computer cannot use at all
// (not installed, unavailable, unreadable): the computer does not list it
// rather than say the person must sign in.
func AccountStatus(raw string) (word string, listed bool) {
	switch raw {
	case "ready":
		return AccountReady, true
	case "expiring":
		return AccountExpiring, true
	case "expired", "signed_out", "needs_reauth":
		return AccountNeedsSignIn, true
	default:
		return "", false
	}
}

// AccountName is an account as the index, the computer files and
// list_computers name it: its connector's display name and command.
func AccountName(account store.DeviceAccount) string {
	name := oneLine(redact.Text(account.Label))
	if account.Command != "" {
		name += " (" + account.Command + ")"
	}
	return name
}

// AccountHolding says where an account's credential is, as a computer's
// sessions use it.
func AccountHolding(account store.DeviceAccount) string {
	switch {
	case account.Holding == store.DeviceAccountHeldOnDevice:
		return "device login on this computer"
	case account.ThroughDevice:
		return "server-held, through this computer's network"
	default:
		return "server-held, any computer"
	}
}

func computerFile(device store.DeviceDigest, now time.Time) string {
	var out strings.Builder
	fmt.Fprintf(&out, "# Computer 『%s』\n\n", oneLine(redact.Text(device.Label)))
	line := func(key, value string) {
		value = strings.TrimSpace(value)
		if value != "" {
			fmt.Fprintf(&out, "- %s: %s\n", key, value)
		}
	}
	if device.AssistantHere {
		out.WriteString("- you run here\n")
	}
	line("id", device.DeviceID)
	line("system", device.System)
	state := "offline"
	if device.Online {
		state = "online"
	}
	line("state", state)
	line("runs", strings.Join(device.Runtimes, ", "))
	line("resources", strings.Join(device.Resources, ", "))
	line("reaches", strings.Join(device.Reaches, "; "))
	line("as of", now.UTC().Format("2006-01-02 15:04")+" UTC")
	bound := BoundAccounts(device)
	names := DisplayNames(bound)
	anyComputer := len(uniqueAccounts(device.Accounts)) > len(bound)
	if len(bound) == 0 && !anyComputer {
		return out.String()
	}
	out.WriteString("\n## Accounts\n\n")
	for _, account := range bound {
		parts := []string{AccountHolding(account)}
		if identity := oneLine(redact.Text(account.Identity)); identity != "" {
			parts = append(parts, identity)
		}
		parts = append(parts, account.Status)
		name := names[account.AccountID]
		if name == "" {
			name = AccountName(account)
		}
		fmt.Fprintf(&out, "- %s — %s\n", name, strings.Join(parts, "; "))
	}
	if anyComputer {
		out.WriteString("\nLogins any computer can use are listed once in the project index.\n")
	}
	return out.String()
}
