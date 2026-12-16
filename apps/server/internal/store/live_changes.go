package store

// AccountData names data that belongs to one person and that browsers keep
// current: an account_data_changed message names what changed, and the
// person's browsers read it again. packages/protocol/src/browser-events.ts
// declares the same names (AccountDataResource).
type AccountData string

const (
	// AccountDataPendingItems: the person's pending items (Needs you).
	AccountDataPendingItems AccountData = "pendingItems"
	// AccountDataChatReadState: what the person read of their chats.
	AccountDataChatReadState AccountData = "chatReadState"
	// AccountDataAssistantUnread: whether the assistant's home conversation
	// holds an answer the person has not seen.
	AccountDataAssistantUnread AccountData = "assistantUnread"
	// AccountDataAssistantInbox: the person's messages to their assistant.
	AccountDataAssistantInbox AccountData = "assistantInbox"
	// AccountDataAssistantOperations: the assistant's dispatches.
	AccountDataAssistantOperations AccountData = "assistantOperations"
	// AccountDataAssistantItems: the person's assistant items.
	AccountDataAssistantItems AccountData = "assistantItems"
	// AccountDataAssistantItemSeen: the person saw the answers of the items
	// the change names (itemIds); nothing else about them changed.
	AccountDataAssistantItemSeen AccountData = "assistantItemSeen"
	// AccountDataNotifyInstances: where the person's notices go and whether
	// the bot's card buttons reach Foundry (GET /api/personal-agent/notify/instances).
	AccountDataNotifyInstances AccountData = "notifyInstances"
)

// LiveChangeObserver is told of committed writes to data browsers keep
// current that no workspace message carries: a person's own data, and
// sessions' work. It is told once the write committed, outside the
// transaction, each change of one transaction once, and must not block.
type LiveChangeObserver interface {
	// AccountDataChanged: data of the account changed; workspaceID is the
	// workspace it concerns, "" for none.
	AccountDataChanged(userID, workspaceID string, data ...AccountData)
	// AssistantItemsSeen: the person saw the answers of these items
	// (AccountDataAssistantItemSeen).
	AssistantItemsSeen(userID string, itemIDs ...string)
	// SessionWorkChanged: the work a session lists (GET
	// /api/agent-sessions/{id}/work) changed.
	SessionWorkChanged(workspaceID, sessionID string)
}

// ItemDataObserver is a LiveChangeObserver that is also told which items a
// change of item data names (assistantItems, assistantOperations), so a
// browser showing other items reads nothing. The store tells an observer
// without it AccountDataChanged instead.
type ItemDataObserver interface {
	// ItemDataChanged: data of these items changed. inPlace: no item moved
	// into, out of or within a list of items (only a mark it shows changed,
	// such as a new answer), so a list not holding them has nothing to read.
	ItemDataChanged(userID string, data AccountData, inPlace bool, itemIDs ...string)
}

// LiveChangeSource tells one observer of every such write, set once before
// the store is used.
type LiveChangeSource interface {
	ObserveLiveChanges(observer LiveChangeObserver)
}
