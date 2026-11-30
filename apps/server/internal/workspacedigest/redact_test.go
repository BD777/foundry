package workspacedigest

import (
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The dev sample: a server's IP and login user pasted into a request.
const pastedServer = "配一下这个机器到本地 ~/.ssh/config，准备用来跑 renderkit IP：203.0.113.62 user：ec2-user"

var leaked = []string{"203.0.113.62", "ec2-user", "sk-proj-AbCdEf1234567890GhIjKlMnOp", "ops@example.com", "13812345678", "hunter2", "10.0.3.17"}

func assertNoLeak(t *testing.T, where, text string) {
	t.Helper()
	for _, secret := range leaked {
		if strings.Contains(text, secret) {
			t.Errorf("%s holds %q: %q", where, secret, text)
		}
	}
}

func secretSource() Source {
	source := baseSource()
	source.Purpose = "跑 renderkit 的 GPU 机器，联系 ops@example.com"
	source.Sessions = []store.AgentSession{
		{ID: "s_ssh", Prompt: pastedServer + "\n后面是日志", Status: "completed", LastActivityAt: "2026-10-12T00:00:00Z"},
		{ID: "s_key", Title: "Rotate the OpenAI key sk-proj-AbCdEf1234567890GhIjKlMnOp for the summarizer", Status: "completed", LastActivityAt: "2026-10-11T00:00:00Z"},
		{ID: "s_long", Title: strings.Repeat("部署 renderkit ", 6) + "ssh deploy@10.0.3.17 password: hunter2", Status: "completed", LastActivityAt: "2026-10-10T00:00:00Z"},
	}
	source.Chats = []store.ChatThread{{ID: "chat_1", Title: "简历投递，电话 13812345678", Preview: "帮我改简历", UpdatedAt: "2026-10-09T00:00:00Z"}}
	source.Issues = []store.Issue{{ID: "iss_1", Title: "Server 203.0.113.62 unreachable from dev-server", Status: "open"}}
	source.Files = append(source.Files, store.WorkspaceFileEntry{Path: "ec2-user@203.0.113.62.pem", Kind: "file"})
	return source
}

// Nothing of the person's history is kept, shown or ranked on with its
// secrets, and what routes a request there stays.
func TestCompileRedactsThePersonsHistory(t *testing.T) {
	record := Compile(secretSource(), nil, time.Date(2026, 10, 15, 0, 0, 0, 0, time.UTC))
	digest := record.Digest
	assertNoLeak(t, "purpose", digest.Purpose)
	for _, session := range digest.RecentSessions {
		assertNoLeak(t, "recent session title", session.Title)
	}
	for _, issue := range digest.OpenIssues {
		assertNoLeak(t, "issue title", issue.Title)
	}
	for _, text := range record.History {
		assertNoLeak(t, "history", text)
	}
	for _, name := range record.Files {
		assertNoLeak(t, "file", name)
	}
	history := strings.Join(record.History, "\n")
	for _, kept := range []string{"配一下这个机器到本地", "准备用来跑 renderkit", "IP：‹ip›", "Rotate the OpenAI key ‹secret›", "简历投递", "帮我改简历"} {
		if !strings.Contains(history, kept) {
			t.Errorf("history lost %q: %q", kept, history)
		}
	}
	if !strings.Contains(digest.Purpose, "renderkit") || !strings.Contains(digest.OpenIssues[0].Title, "unreachable from dev-server") {
		t.Errorf("routing words lost: %q, %q", digest.Purpose, digest.OpenIssues[0].Title)
	}
	files := ProjectFiles([]store.WorkspaceDigest{digest}, nil, nil, allowAllAccounts, time.Now())
	if len(files) != 2 || !strings.HasSuffix(files[0].Path, ".md") {
		t.Fatalf("project files = %+v", files)
	}
	summary := files[0].Content
	assertNoLeak(t, "project summary", summary)
	for _, kept := range []string{"renderkit", "unreachable from dev-server", "Rotate the OpenAI key ‹secret›"} {
		if !strings.Contains(summary, kept) {
			t.Errorf("project summary lost %q: %q", kept, summary)
		}
	}
}

// The summary session reads nothing it should not: neither what a stored
// digest from before redaction holds, nor instruction files, answers or
// file names with secrets; and its answer keeps none it echoed.
func TestSummaryPromptAndAnswerAreRedacted(t *testing.T) {
	digest := store.WorkspaceDigest{
		WorkspaceID:    "ws_1",
		Name:           "renderkit",
		Purpose:        "GPU box at 203.0.113.62",
		Intro:          "Deploy with ssh ec2-user@203.0.113.62.",
		RecentSessions: []store.WorkspaceDigestSession{{ID: "s1", Title: "OPENAI key sk-proj-AbCdEf1234567890GhIjKlMnOp"}},
		OpenIssues:     []store.WorkspaceDigestIssue{{ID: "iss_1", Title: "call 13812345678"}},
		L0:             "renderkit on 203.0.113.62",
		Summary:        "Runs renderkit; login ec2-user@203.0.113.62.",
		RouteWhen:      []string{"renderkit 机器 203.0.113.62"},
		SummarizedAt:   "2026-10-14T00:00:00Z",
	}
	prompt, err := SummaryPrompt(SummaryInput{
		Digest:       digest,
		Instructions: []InstructionExcerpt{{Path: "AGENTS.md", Content: "# renderkit\nRenders video on the GPU box. DB: postgres://app:hunter2@10.0.3.17:5432/main"}},
		Work:         []WorkBrief{{Title: "Set up ssh", Status: "completed", Answer: "Added Host gpu with HostName 203.0.113.62 and User ec2-user; mail ops@example.com"}},
		Requests:     []string{pastedServer},
		Files:        []string{"ec2-user@203.0.113.62.pem", "render/"},
	})
	if err != nil {
		t.Fatal(err)
	}
	assertNoLeak(t, "summary prompt", prompt)
	for _, kept := range []string{"renderkit", "Renders video on the GPU box", "准备用来跑 renderkit", `"render/"`, "‹ip›"} {
		if !strings.Contains(prompt, kept) {
			t.Errorf("prompt lost %q", kept)
		}
	}
	summary, err := ParseSummary(`{"l0":"renderkit 渲染机 203.0.113.62","summary":"在 ec2-user@203.0.113.62 上跑 renderkit，联系 ops@example.com。","routeWhen":["renderkit 渲染 / render jobs","ssh 13812345678"],"notWhen":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	assertNoLeak(t, "summary", summary.L0+summary.Summary+strings.Join(summary.RouteWhen, " "))
	if !strings.Contains(summary.L0, "renderkit 渲染机") || summary.RouteWhen[0] != "renderkit 渲染 / render jobs" {
		t.Errorf("summary lost its meaning: %+v", summary)
	}
}
