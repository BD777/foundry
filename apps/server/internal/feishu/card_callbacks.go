package feishu

import (
	"context"
	"log"
	"net/url"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Whether a bot app's card callbacks reach the server. A press on a card's
// button comes back only as card.action.trigger on the app's long connection,
// and only once the app subscribes that callback in its developer console,
// which no agent can do for the person. The server notes when it sends a card
// with buttons and when a press comes back, so the settings can say whether
// the subscription works and show the console steps until it does.

// CardCallbackStatus says whether a Feishu app's card callbacks reach the server.
type CardCallbackStatus string

const (
	// CardCallbacksUnknown: no card with buttons was sent yet, and no press came.
	CardCallbacksUnknown CardCallbackStatus = "unknown"
	// CardCallbacksNotReceiving: cards with buttons went out and no press came
	// back, ever or for cardCallbackQuietLimit since the first unanswered card.
	CardCallbacksNotReceiving CardCallbackStatus = "not_receiving"
	// CardCallbacksWorking: a press came back, and button cards have not gone
	// unanswered for longer than cardCallbackQuietLimit since.
	CardCallbacksWorking CardCallbackStatus = "working"
)

// cardCallbackQuietLimit is how long button cards may go unanswered after a
// press before the subscription counts as lost again.
const cardCallbackQuietLimit = 14 * 24 * time.Hour

// CardCallbackStatusOf derives the status from what was noted.
func CardCallbackStatusOf(callbacks store.FeishuCardCallbacks, now time.Time) CardCallbackStatus {
	if !callbacks.LastCallbackAt.IsZero() {
		if !callbacks.UnansweredSince.IsZero() && now.Sub(callbacks.UnansweredSince) > cardCallbackQuietLimit {
			return CardCallbacksNotReceiving
		}
		return CardCallbacksWorking
	}
	if callbacks.LastButtonCardAt.IsZero() {
		return CardCallbacksUnknown
	}
	return CardCallbacksNotReceiving
}

// CardCallbackHealth is one bot app's card callbacks as the settings show
// them, with where in Feishu's developer console the app is set up.
type CardCallbackHealth struct {
	// AppID is Feishu's id of the app (cli_…).
	AppID   string `json:"appId"`
	AppName string `json:"appName,omitempty"`
	// ConsoleURL is the app's page in the developer console (Feishu or Lark).
	ConsoleURL       string             `json:"consoleUrl"`
	Status           CardCallbackStatus `json:"status"`
	LastCallbackAt   string             `json:"lastCallbackAt,omitempty"`
	LastButtonCardAt string             `json:"lastButtonCardAt,omitempty"`
}

// ConsoleAppURL is an app's page in the developer console of the open
// platform at baseURL (open.feishu.cn, or open.larksuite.com for Lark).
func ConsoleAppURL(baseURL, clientID string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = externalaccounts.FeishuDefaultBaseURL
	}
	return base + "/app/" + url.PathEscape(clientID)
}

// noteButtonCard notes that a card with buttons went out on app clientID.
func (m *WSManager) noteButtonCard(ctx context.Context, clientID string) {
	if clientID == "" {
		return
	}
	if err := m.store.RecordFeishuButtonCard(ctx, clientID, time.Now()); err != nil {
		log.Printf("[feishu] %v", err)
	}
}

// noteCardCallback notes that a press came back on app clientID, whoever
// pressed and whatever card: it proves the subscription.
func (m *WSManager) noteCardCallback(ctx context.Context, clientID string) {
	if clientID == "" {
		return
	}
	if err := m.store.RecordFeishuCardCallback(ctx, clientID, time.Now()); err != nil {
		log.Printf("[feishu] %v", err)
	}
}

// CardCallbacks lists the card callbacks of the apps the assistant's cards go
// out on for the person: those of their direct chats with the bot, or else of
// the routes that carry their open_id. Each app once.
func (m *WSManager) CardCallbacks(ctx context.Context, userID, assistantID string) []CardCallbackHealth {
	var appIDs []string
	for _, chat := range m.pairedDirectChats(ctx, userID, assistantID) {
		appIDs = append(appIDs, chat.appID)
	}
	if len(appIDs) == 0 {
		for _, target := range m.openIDTargets(ctx, userID, assistantID) {
			appIDs = append(appIDs, target.route.AppID)
		}
	}
	now := time.Now()
	seen := map[string]bool{}
	health := []CardCallbackHealth{}
	for _, appID := range appIDs {
		app, err := m.store.GetExternalProviderApp(ctx, appID)
		if err != nil || app.ClientID == "" || seen[app.ClientID] {
			continue
		}
		seen[app.ClientID] = true
		callbacks, err := m.store.FeishuCardCallbacks(ctx, app.ClientID)
		if err != nil {
			log.Printf("[feishu] %v", err)
			continue
		}
		health = append(health, CardCallbackHealth{
			AppID:            app.ClientID,
			AppName:          app.AppName,
			ConsoleURL:       ConsoleAppURL(app.BaseURL, app.ClientID),
			Status:           CardCallbackStatusOf(callbacks, now),
			LastCallbackAt:   optionalTime(callbacks.LastCallbackAt),
			LastButtonCardAt: optionalTime(callbacks.LastButtonCardAt),
		})
	}
	return health
}

func optionalTime(at time.Time) string {
	if at.IsZero() {
		return ""
	}
	return at.UTC().Format(time.RFC3339)
}
