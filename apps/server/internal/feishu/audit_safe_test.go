package feishu

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"
)

// auditEmail is roughly what Feishu's audit takes for an address.
var auditEmail = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+`)

func TestAuditSafeTextRewritesEmailLikeTokens(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, in, want string }{
		{"email", "write to alice.smith+ci@example.co.uk today", "write to alice.smith+ci [at] example.co.uk today"},
		{"email in Chinese", "需要你批准一次写入：someone@gmail.com，然后继续", "需要你批准一次写入：someone [at] gmail.com，然后继续"},
		{"two emails", "a@b.com,c_d@e.org.", "a [at] b.com,c_d [at] e.org."},
		{"ssh remote", "clone git@github.com:org/repo.git then build", "clone github.com/org/repo then build"},
		{"ssh remote without .git", "remote: git@gitlab.example.com:group/sub/proj", "remote: gitlab.example.com/group/sub/proj"},
		{"ssh remote ends a sentence", "推到 git@github.com:org/repo.git。", "推到 github.com/org/repo。"},
		{"ssh remote before a period", "Use git@github.com:org/repo.git.", "Use github.com/org/repo."},
		{"url userinfo", "open https://user:token@git.example.com/org/repo now", "open https://git.example.com/org/repo now"},
		{"ssh url", "ssh://git@github.com/org/repo.git", "ssh://github.com/org/repo.git"},
		{"mailto", "[mail](mailto:me@example.com)", "[mail](mailto:me [at] example.com)"},
	} {
		got := AuditSafeText(tc.in)
		if got != tc.want {
			t.Errorf("%s: AuditSafeText(%q) = %q, want %q", tc.name, tc.in, got, tc.want)
		}
		if auditEmail.MatchString(got) {
			t.Errorf("%s: %q still reads as an email", tc.name, got)
		}
	}
}

func TestAuditSafeTextKeepsTextWithoutEmails(t *testing.T) {
	t.Parallel()
	for _, text := range []string{
		"",
		"要不要把旧博客收起来？上次提到要收起来",
		"npm i react@18.2.0 @types/node lodash@4.17.21",
		"image@sha256:abc123 and @mention and a @ b.com",
		"https://medium.com/@writer/post and https://www.npmjs.com/package/@scope/pkg",
		"https://dev.foundryapp.app/pending?item=pnd_9a7d9083",
		"user@localhost:8080 and ssh root@10.0.0.1",
		"POST /api/connectors/cloudflare/gateway/client/v4/zones/9786ecc787af2d84fa349a0240dc7af2/dns_records",
	} {
		if got := AuditSafeText(text); got != text {
			t.Errorf("AuditSafeText(%q) = %q, want it unchanged", text, got)
		}
	}
}

// A notice whose title, options, context and command carry addresses becomes
// a card Feishu's audit lets through, with its ids, link and structure kept.
func TestNoticeCardWithEmailsIsAuditSafeAsSent(t *testing.T) {
	t.Parallel()
	notice := openNotice("question",
		"(Recommended) 独立配置，不影响 owner@gmail.com",
		"共用 git@github.com:org/repo.git",
	)
	notice.Title = "需要你批准一次写入：owner@gmail.com"
	notice.Link = "https://foundry.example/pending?item=pi_1"
	facts := NoticeFacts{
		Assistant: "默认助理", Project: "博客",
		Context: "push to https://bot:secret@git.example.com/org/repo\n联系 ops@example.org",
		Command: "git remote add origin git@github.com:org/repo.git",
	}
	built := BuildNoticeCard(notice, facts, NoticeView{Note: "cc me@corp.example.com"}, "zh")
	if !auditEmail.MatchString(built) {
		t.Fatalf("the test card carries no address to rewrite:\n%s", built)
	}

	sent := auditSafeContent(built)
	if match := auditEmail.FindString(sent); match != "" {
		t.Fatalf("the sent card still holds %q:\n%s", match, sent)
	}
	tree := noticeTestCard(t, sent)
	for _, want := range []string{
		"需要你批准一次写入：owner [at] gmail.com",
		"不影响 owner [at] gmail.com", "共用 github.com/org/repo",
		"https://git.example.com/org/repo", "联系 ops [at] example.org",
		"git remote add origin github.com/org/repo", "cc me [at] corp.example.com",
		`"noticeId":"pn_1"`, `"option":"1"`, `"op":"notice_answer"`,
		`"default_url":"https://foundry.example/pending?item=pi_1"`,
	} {
		if !strings.Contains(sent, want) {
			t.Errorf("the sent card lacks %s:\n%s", want, sent)
		}
	}
	var builtTree map[string]any
	if err := json.Unmarshal([]byte(built), &builtTree); err != nil {
		t.Fatal(err)
	}
	if len(tree) != len(builtTree) || tree["schema"] != builtTree["schema"] {
		t.Fatalf("the rewrite changed the card's structure:\n%s\n%s", built, sent)
	}
	if notice.Title != "需要你批准一次写入：owner@gmail.com" {
		t.Fatalf("the notice's own title changed: %q", notice.Title)
	}
}

func TestAuditSafeContentKeepsCardsWithoutEmailsByteForByte(t *testing.T) {
	t.Parallel()
	card := BuildNoticeCard(openNotice("question", "收起来", "react@18.2.0"), NoticeFacts{Context: "第一行\n<b>&"}, NoticeView{}, "zh")
	if got := auditSafeContent(card); got != card {
		t.Fatalf("a card without addresses changed:\n%s\n%s", card, got)
	}
	if got := auditSafeContent("plain git@github.com:org/repo.git"); got != "plain github.com/org/repo" {
		t.Fatalf("non-JSON content: %q", got)
	}
}

func TestSendRefusalNamesContentAudit(t *testing.T) {
	t.Parallel()
	err := sendRefusal("feishu send card", contentAuditCode, "The messages do NOT pass the audit, ext=contain sensitive data: EMAIL_ADDRESS")
	if !errors.Is(err, ErrContentAudit) || !strings.Contains(err.Error(), "[230028]") {
		t.Fatalf("a 230028 refusal is %v", err)
	}
	if errors.Is(sendRefusal("feishu send card", 99991663, "token expired"), ErrContentAudit) {
		t.Fatal("another refusal is taken for the content audit")
	}
}
