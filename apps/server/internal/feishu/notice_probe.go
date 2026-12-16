package feishu

import (
	"context"
	"fmt"
	"log"
	"strconv"
	"time"
)

// The test notice is the card-callback probe: a card in the person's direct
// chat with the bot whose one button exists to be pressed. Its press comes
// back as card.action.trigger only once the app subscribes that callback, so
// it proves the subscription the moment the person sets it up, instead of
// waiting for the next real notice. The press is recorded like any other
// (noteCardCallback), answers no notice and touches no item, and the card
// then says Foundry got it.

// cardActionNoticeProbe is the callback value of the test notice's button.
const cardActionNoticeProbe = "notice_probe"

// probeTexts are the test notice's words, [Chinese, English] (probeText).
var probeTexts = map[string][2]string{
	"header":   {"测试通知", "Test notice"},
	"title":    {"[测试] Foundry 通知联调", "[Test] Foundry notices"},
	"body":     {"通知能发到这里了。点一下「按钮能用」，确认卡片按钮能传回 Foundry。", "Notices reach you here. Press \"Buttons work\" to check that card buttons reach Foundry."},
	"button":   {"按钮能用", "Buttons work"},
	"received": {"✅ 按钮回调已打通，Foundry 已收到 · %s", "✅ Card buttons reach Foundry: the press was received · %s"},
}

func probeText(language, key string) string {
	if language == "en" {
		return probeTexts[key][1]
	}
	return probeTexts[key][0]
}

// BuildNoticeProbeCard is the test notice in language ("zh" or "en"), with
// its one button; probeID tells one test notice's press from another's.
func BuildNoticeProbeCard(probeID, language string) string {
	body := "**" + probeText(language, "title") + "**\n\n" + probeText(language, "body")
	return buildNoticeCardJSON(probeText(language, "header"), "blue", []CardElement{
		markdownElement(body),
		cardButtons(cardButton(probeText(language, "button"), "primary_filled", map[string]string{
			"op": cardActionNoticeProbe, "probeId": probeID,
		})),
	})
}

// BuildNoticeProbeReceivedCard is the test notice once its button was
// pressed at: no button, and when Foundry got the press, in the reader's own
// time zone (Feishu renders local_datetime for each reader).
func BuildNoticeProbeReceivedCard(language string, at time.Time) string {
	millis := strconv.FormatInt(at.UnixMilli(), 10)
	when := "<local_datetime millisecond='" + millis + "' format_type='date_num'></local_datetime> " +
		"<local_datetime millisecond='" + millis + "' format_type='time_sec'></local_datetime>"
	body := "**" + probeText(language, "title") + "**\n\n" + fmt.Sprintf(probeText(language, "received"), when)
	return buildNoticeCardJSON(probeText(language, "header"), "green", []CardElement{markdownElement(body)})
}

// SendNoticeProbe posts the test notice where the assistant's notices go
// (sendPersonCard) and returns the card's message id. The app it went out on
// notes it as a test notice, so the settings can tell whether its press came
// back.
func (m *WSManager) SendNoticeProbe(ctx context.Context, userID, assistantID, probeID string) (string, error) {
	card := BuildNoticeProbeCard(probeID, m.proposalLanguage(ctx, assistantID, userID))
	messageID, clientID, err := m.sendPersonCard(ctx, userID, assistantID, card)
	if err != nil {
		return "", err
	}
	m.noteNoticeProbe(ctx, clientID)
	return messageID, nil
}

// answerNoticeProbeInBackground shows on the test notice that its press
// arrived, after Feishu has been answered. The press was recorded already
// (noteCardCallback); nothing else changes.
func (m *WSManager) answerNoticeProbeInBackground(client botClient, cardMessageID, language string, at time.Time) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), noticeAnswerTimeout)
		defer cancel()
		if err := client.PatchCard(ctx, cardMessageID, BuildNoticeProbeReceivedCard(language, at)); err != nil {
			log.Printf("[feishu] update the test notice %s: %v", cardMessageID, err)
		}
	}()
}
