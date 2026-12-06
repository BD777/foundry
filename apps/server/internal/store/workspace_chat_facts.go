package store

import "context"

type WorkspaceChatFactsStore interface {
	RecordWorkspaceChatReview(context.Context, PendingItem, string, []WorkspaceChatFact) error
	ListWorkspaceChatFacts(context.Context, WorkspaceChatFactsQuery) (WorkspaceChatFactsPage, error)
	WorkspaceChatReadStates(ctx context.Context, userID, workspaceID string) (map[string]WorkspaceChatReadState, error)
	SetWorkspaceChatReadState(ctx context.Context, userID, sessionID, revision string, unread, open bool) (WorkspaceChatReadState, error)
}

type WorkspaceChatFactsQuery struct {
	ReviewOnly                              bool
	UserID, AssistantID                     string
	WorkspaceIDs                            []string
	UnreadAnswer, WaitingForPerson, Tracked *bool
	ActivityBefore, OpenedAfter             string
	Cursor                                  string
	Limit                                   int
}

type WorkspaceChatFact struct {
	ReviewRevision    string `json:"-"`
	ID                string `json:"id"`
	WorkspaceID       string `json:"workspaceId"`
	Title             string `json:"title"`
	Source            string `json:"source"`
	Status            string `json:"status"`
	ActivityAt        string `json:"activityAt"`
	LastPersonInputAt string `json:"lastPersonInputAt,omitempty"`
	OpenedAt          string `json:"openedAt,omitempty"`
	AnswerRevision    string `json:"answerRevision,omitempty"`
	UnreadAnswer      bool   `json:"unreadAnswer"`
	ReadKnown         bool   `json:"readKnown"`
	WaitingForPerson  int    `json:"waitingForPerson"`
	ItemID            string `json:"itemId,omitempty"`
}

type WorkspaceChatFactsPage struct {
	Sessions   []WorkspaceChatFact `json:"sessions"`
	NextCursor string              `json:"nextCursor,omitempty"`
}

type WorkspaceChatReadState struct {
	Revision string `json:"revision"`
	Forced   bool   `json:"forced,omitempty"`
	OpenedAt string `json:"openedAt,omitempty"`
}
