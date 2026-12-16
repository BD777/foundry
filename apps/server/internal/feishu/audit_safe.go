package feishu

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

// Feishu's enterprise content audit refuses a whole message whose text holds
// an email address (error 230028, "contain sensitive data: EMAIL_ADDRESS"),
// and an SSH git remote (git@github.com:org/repo.git) reads as one. Model-written
// text reaches the cards Foundry sends (item titles, questions, options,
// answers), so every message the bot sends passes through auditSafeContent
// (client.go): email-like tokens are rewritten in the outbound payload only,
// readable and no longer an address. Text stored in Foundry is never changed.

// contentAuditCode is Feishu's refusal of a message by its content audit.
const contentAuditCode = 230028

// ErrContentAudit is a message Feishu's content audit refused. Sending the
// same text again is refused again.
var ErrContentAudit = errors.New("refused by Feishu's content audit")

// emailDomain is a host with at least two labels whose last label starts with
// a letter, so a version pin (react@18.2.0) is not taken for an address.
const emailDomain = `[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z][A-Za-z0-9-]*`

var (
	// urlUserinfo is the user part of a URL whose host reads as an email
	// domain: https://user:token@host.tld/… or ssh://git@host.tld/….
	urlUserinfo = regexp.MustCompile(`([A-Za-z][A-Za-z0-9+.-]*://)[^\s/?#@"'<>]+@(` + emailDomain + `)`)
	// sshRemote is an scp-style git remote: git@host.tld:org/repo.git.
	sshRemote = regexp.MustCompile(`[A-Za-z0-9._-]+@(` + emailDomain + `):([A-Za-z0-9_~][A-Za-z0-9_.~/-]*)`)
	// emailAddress is local@domain.tld.
	emailAddress = regexp.MustCompile(`([A-Za-z0-9._%+-]+)@(` + emailDomain + `)`)
	// atDomain is what each of the three holds; a payload without it is sent as is.
	atDomain = regexp.MustCompile(`@` + emailDomain)
)

// AuditSafeText rewrites the email-like tokens of text so Feishu's content
// audit lets it through: a URL loses its user part (https://host.tld/…), an
// SSH git remote becomes host/org/repo, and an address reads
// "name [at] domain.tld". Text without them is returned unchanged.
func AuditSafeText(text string) string {
	if !atDomain.MatchString(text) {
		return text
	}
	text = urlUserinfo.ReplaceAllString(text, "${1}${2}")
	text = sshRemote.ReplaceAllStringFunc(text, func(remote string) string {
		parts := sshRemote.FindStringSubmatch(remote)
		path := strings.TrimRight(parts[2], ".")
		trailing := parts[2][len(path):]
		path = strings.TrimSuffix(strings.TrimSuffix(path, ".git"), "/")
		return parts[1] + "/" + path + trailing
	})
	return emailAddress.ReplaceAllString(text, "${1} [at] ${2}")
}

// auditSafeContent is a message's content as Foundry sends it to Feishu: every
// string value of the card JSON through AuditSafeText, keys and numbers
// as they were. Content without an email-like token is returned byte for byte,
// and content that is not JSON is rewritten as text.
func auditSafeContent(content string) string {
	if !atDomain.MatchString(content) {
		return content
	}
	decoder := json.NewDecoder(strings.NewReader(content))
	decoder.UseNumber()
	var tree any
	if err := decoder.Decode(&tree); err != nil || decoder.More() {
		return AuditSafeText(content)
	}
	safe, changed := auditSafeValue(tree)
	if !changed {
		return content
	}
	encoded, err := json.Marshal(safe)
	if err != nil {
		return AuditSafeText(content)
	}
	return string(encoded)
}

func auditSafeValue(value any) (any, bool) {
	switch typed := value.(type) {
	case string:
		safe := AuditSafeText(typed)
		return safe, safe != typed
	case map[string]any:
		changed := false
		for key, item := range typed {
			safe, itemChanged := auditSafeValue(item)
			if itemChanged {
				typed[key] = safe
				changed = true
			}
		}
		return typed, changed
	case []any:
		changed := false
		for index, item := range typed {
			safe, itemChanged := auditSafeValue(item)
			if itemChanged {
				typed[index] = safe
				changed = true
			}
		}
		return typed, changed
	default:
		return value, false
	}
}
