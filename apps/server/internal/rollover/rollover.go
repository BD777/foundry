// Package rollover decides when a conversation with the person's assistant
// goes on in its earlier session and when its next message starts a new one
// (DEV-336). The live context of a native session only grows; the
// conversation's history stays readable, and what the assistant keeps lives
// as files in its workspace. One rule serves the assistant's home and its
// message channels.
package rollover

import "time"

// DefaultIdleMinutes is how long a conversation may be quiet before its next
// message starts a new session, when nothing says otherwise.
const DefaultIdleMinutes = 240

// MaxContextTokens is the context size after which the next message starts
// a new session: far below the model's window, so a conversation never
// carries days of turns (and what one of them read) into every answer.
const MaxContextTokens = 150_000

// Why a conversation's message started a new session. The first five are
// stored on message channel records and keep their values.
const (
	First     = "first"
	Idle      = "idle"
	Command   = "command"
	Button    = "button"
	Restarted = "restarted"
	// ContextFull: the earlier session's context reached MaxContextTokens.
	ContextFull = "context_full"
	// Assistant: the assistant closed the conversation's part itself
	// (assistant_settings new_context), with its handoff note.
	Assistant = "assistant"
	// Person: the person asked for a new conversation on the home.
	Person = "person"
	// ModelChanged: the assistant now runs on another account, model or
	// effort, which a native session cannot switch to.
	ModelChanged = "model_changed"
)

// Session is what the rule needs of the conversation's earlier session.
type Session struct {
	Running bool
	// OpenWork: a helper it started still works, or an item waits on the
	// person in it.
	OpenWork bool
	// Replaced: it ended without completing (failed, canceled) or cannot
	// be continued for another reason.
	Replaced   bool
	LastActive time.Time
	// ContextTokens is its context's size after its latest model request;
	// 0 when unknown.
	ContextTokens int64
	// Handoff is a new conversation asked for on it (Assistant or Person),
	// not yet taken by a message.
	Handoff string
}

// Decision is the rule's answer for a message.
type Decision struct {
	New    bool
	Reason string
	// Idle is how long the conversation was quiet (Reason Idle).
	Idle time.Duration
}

// Decide applies the rule to a message arriving at `at` after the
// conversation's earlier session. idleMinutes 0 never splits on quiet. A
// running session takes no decision here: the message waits for it.
// Restarted is the caller's (it may go on in the same segment).
func Decide(idleMinutes int, session Session, at time.Time) Decision {
	switch {
	case session.Running:
		return Decision{}
	case session.Handoff != "":
		return Decision{New: true, Reason: session.Handoff}
	case session.ContextTokens >= MaxContextTokens:
		// Helpers report to the conversation that takes their work over,
		// so open work does not keep an oversized context.
		return Decision{New: true, Reason: ContextFull}
	case idleMinutes > 0 && !session.OpenWork && !session.LastActive.IsZero() &&
		at.Sub(session.LastActive) >= time.Duration(idleMinutes)*time.Minute:
		return Decision{New: true, Reason: Idle, Idle: at.Sub(session.LastActive)}
	}
	return Decision{}
}
