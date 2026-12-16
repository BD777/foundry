package feishu

import (
	"context"
	"fmt"
	"io"
	"mime"
	"strings"

	lark "github.com/larksuite/oapi-sdk-go/v3"
	larkcontact "github.com/larksuite/oapi-sdk-go/v3/service/contact/v3"
	larkim "github.com/larksuite/oapi-sdk-go/v3/service/im/v1"
)

type Client struct {
	appID     string
	appSecret string
	lark      *lark.Client
}

// botClient is what Foundry asks of a bot: reply to a message with a card,
// send a card to a chat, update a card, read a chat's or a person's name,
// and download a file a message carries. Client implements it.
type botClient interface {
	ReplyCard(ctx context.Context, messageID string, cardJSON string) (string, error)
	SendCard(ctx context.Context, chatID string, cardJSON string) (string, error)
	PatchCard(ctx context.Context, cardMessageID string, cardJSON string) error
	ChatName(ctx context.Context, chatID string) (string, error)
	UserName(ctx context.Context, openID string) (string, error)
	MessageResource(ctx context.Context, messageID, fileKey, resourceType string) (MessageFile, error)
	SendCardToOpenID(ctx context.Context, openID string, cardJSON string) (messageID, chatID string, err error)
	ChatUserOpenIDs(ctx context.Context, chatID string) ([]string, error)
}

// NewClient is a bot client for the app; baseURL "" is Feishu's.
func NewClient(appID, appSecret, baseURL string) *Client {
	var options []lark.ClientOptionFunc
	if baseURL != "" {
		options = append(options, lark.WithOpenBaseUrl(baseURL))
	}
	larkClient := lark.NewClient(appID, appSecret, options...)
	return &Client{
		appID:     appID,
		appSecret: appSecret,
		lark:      larkClient,
	}
}

func (c *Client) ReplyCard(ctx context.Context, messageID string, cardJSON string) (string, error) {
	return c.ReplyCardWithKey(ctx, messageID, cardJSON, "")
}

// Feishu deduplicates equal UUIDs for one hour. Persistent thread receipts
// remain the long-lived identity; this also covers a lost immediate response.
func (c *Client) ReplyCardWithKey(ctx context.Context, messageID, cardJSON, key string) (string, error) {
	body := larkim.NewReplyMessageReqBodyBuilder().
		MsgType(larkim.MsgTypeInteractive).
		Content(auditSafeContent(cardJSON)).
		ReplyInThread(true)
	if key != "" {
		body.Uuid(key)
	}
	req := larkim.NewReplyMessageReqBuilder().
		MessageId(messageID).
		Body(body.Build()).
		Build()

	resp, err := c.lark.Im.V1.Message.Reply(ctx, req)
	if err != nil {
		return "", fmt.Errorf("feishu reply card: %w", err)
	}
	if !resp.Success() {
		return "", sendRefusal("feishu reply card", resp.Code, resp.Msg)
	}
	if resp.Data == nil || resp.Data.MessageId == nil {
		return "", fmt.Errorf("feishu reply card: missing message id in response")
	}
	return *resp.Data.MessageId, nil
}

// notReachableCodes are Feishu's refusals to message a person: 230013, the bot
// has no availability to the user (outside its range); 230029, the user has
// resigned.
var notReachableCodes = map[int]bool{230013: true, 230029: true}

// ChatUserOpenIDs lists the open_ids of a group's user members, paging through
// the group. Members Feishu lists as other than users are not in it.
func (c *Client) ChatUserOpenIDs(ctx context.Context, chatID string) ([]string, error) {
	var openIDs []string
	pageToken := ""
	for {
		builder := larkim.NewGetChatMembersReqBuilder().ChatId(chatID).MemberIdType("open_id").PageSize(100)
		if pageToken != "" {
			builder = builder.PageToken(pageToken)
		}
		resp, err := c.lark.Im.V1.ChatMembers.Get(ctx, builder.Build())
		if err != nil {
			return nil, fmt.Errorf("feishu list chat members: %w", err)
		}
		if !resp.Success() {
			return nil, fmt.Errorf("feishu list chat members failed [%d]: %s", resp.Code, resp.Msg)
		}
		if resp.Data == nil {
			return openIDs, nil
		}
		for _, member := range resp.Data.Items {
			if member != nil && member.MemberIdType != nil && *member.MemberIdType == "open_id" && member.MemberId != nil {
				openIDs = append(openIDs, *member.MemberId)
			}
		}
		if resp.Data.HasMore == nil || !*resp.Data.HasMore || resp.Data.PageToken == nil {
			return openIDs, nil
		}
		pageToken = *resp.Data.PageToken
	}
}

// SendCardToOpenID posts a card in the direct chat Feishu opens with the person
// (receive_id_type open_id). It returns the card's message id and that chat's
// id. A person Feishu will not message is ErrUserNotReachable.
func (c *Client) SendCardToOpenID(ctx context.Context, openID string, cardJSON string) (string, string, error) {
	req := larkim.NewCreateMessageReqBuilder().
		ReceiveIdType(larkim.CreateMessageV1ReceiveIDTypeOpenId).
		Body(larkim.NewCreateMessageReqBodyBuilder().
			ReceiveId(openID).
			MsgType(larkim.MsgTypeInteractive).
			Content(auditSafeContent(cardJSON)).
			Build()).
		Build()
	resp, err := c.lark.Im.V1.Message.Create(ctx, req)
	if err != nil {
		return "", "", fmt.Errorf("feishu send card by open_id: %w", err)
	}
	if !resp.Success() {
		if notReachableCodes[resp.Code] {
			return "", "", fmt.Errorf("%w: feishu [%d]: %s", ErrUserNotReachable, resp.Code, resp.Msg)
		}
		return "", "", sendRefusal("feishu send card by open_id", resp.Code, resp.Msg)
	}
	if resp.Data == nil || resp.Data.MessageId == nil || resp.Data.ChatId == nil {
		return "", "", fmt.Errorf("feishu send card by open_id: missing message or chat id in response")
	}
	return *resp.Data.MessageId, *resp.Data.ChatId, nil
}

// SendCard posts a card to the chat, outside any thread.
func (c *Client) SendCard(ctx context.Context, chatID string, cardJSON string) (string, error) {
	req := larkim.NewCreateMessageReqBuilder().
		ReceiveIdType(larkim.CreateMessageV1ReceiveIDTypeChatId).
		Body(larkim.NewCreateMessageReqBodyBuilder().
			ReceiveId(chatID).
			MsgType(larkim.MsgTypeInteractive).
			Content(auditSafeContent(cardJSON)).
			Build()).
		Build()
	resp, err := c.lark.Im.V1.Message.Create(ctx, req)
	if err != nil {
		return "", fmt.Errorf("feishu send card: %w", err)
	}
	if !resp.Success() {
		return "", sendRefusal("feishu send card", resp.Code, resp.Msg)
	}
	if resp.Data == nil || resp.Data.MessageId == nil {
		return "", fmt.Errorf("feishu send card: missing message id in response")
	}
	return *resp.Data.MessageId, nil
}

func (c *Client) PatchCard(ctx context.Context, cardMessageID string, cardJSON string) error {
	req := larkim.NewPatchMessageReqBuilder().
		MessageId(cardMessageID).
		Body(larkim.NewPatchMessageReqBodyBuilder().
			Content(auditSafeContent(cardJSON)).
			Build()).
		Build()

	resp, err := c.lark.Im.V1.Message.Patch(ctx, req)
	if err != nil {
		return fmt.Errorf("feishu patch card: %w", err)
	}
	if !resp.Success() {
		return sendRefusal("feishu patch card", resp.Code, resp.Msg)
	}
	return nil
}

// sendRefusal is Feishu's refusal of a message the bot sent; a refusal by the
// content audit is ErrContentAudit. Every card is already audit-safe
// (auditSafeContent), so the same text is not sent again: the refusal names a
// token the rewrite does not cover yet.
func sendRefusal(action string, code int, msg string) error {
	if code == contentAuditCode {
		return fmt.Errorf("%s failed [%d]: %s: %w", action, code, msg, ErrContentAudit)
	}
	return fmt.Errorf("%s failed [%d]: %s", action, code, msg)
}

// ChatName is the chat's name in Feishu (GET /open-apis/im/v1/chats/:chat_id,
// with the app's tenant token: scope im:chat, im:chat:read or
// im:chat:readonly); "" when the chat has none, as a direct chat.
func (c *Client) ChatName(ctx context.Context, chatID string) (string, error) {
	resp, err := c.lark.Im.V1.Chat.Get(ctx, larkim.NewGetChatReqBuilder().ChatId(chatID).Build())
	if err != nil {
		return "", fmt.Errorf("feishu get chat: %w", err)
	}
	if !resp.Success() {
		return "", fmt.Errorf("feishu get chat failed [%d]: %s", resp.Code, resp.Msg)
	}
	if resp.Data != nil && resp.Data.Name != nil {
		return strings.TrimSpace(*resp.Data.Name), nil
	}
	return "", nil
}

// UserName is the name of the person with open_id openID (GET
// /open-apis/contact/v3/users/:user_id, with the app's tenant token: scope
// contact:user.base:readonly); "" when Feishu does not say.
func (c *Client) UserName(ctx context.Context, openID string) (string, error) {
	resp, err := c.lark.Contact.V3.User.Get(ctx, larkcontact.NewGetUserReqBuilder().UserId(openID).UserIdType(larkcontact.UserIdTypeOpenId).Build())
	if err != nil {
		return "", fmt.Errorf("feishu get user: %w", err)
	}
	if !resp.Success() {
		return "", fmt.Errorf("feishu get user failed [%d]: %s", resp.Code, resp.Msg)
	}
	if resp.Data != nil && resp.Data.User != nil && resp.Data.User.Name != nil {
		return strings.TrimSpace(*resp.Data.User.Name), nil
	}
	return "", nil
}

// MessageResource downloads a file message messageID carries (GET
// /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file,
// with the app's tenant token): resourceType "image" for an image key,
// "file" for a file, voice or video key. Feishu serves no stickers this way.
func (c *Client) MessageResource(ctx context.Context, messageID, fileKey, resourceType string) (MessageFile, error) {
	resp, err := c.lark.Im.V1.MessageResource.Get(ctx, larkim.NewGetMessageResourceReqBuilder().
		MessageId(messageID).FileKey(fileKey).Type(resourceType).Build())
	if err != nil {
		return MessageFile{}, fmt.Errorf("feishu get message resource: %w", err)
	}
	if !resp.Success() || resp.File == nil {
		return MessageFile{}, fmt.Errorf("feishu get message resource failed [%d]: %s", resp.Code, resp.Msg)
	}
	data, err := io.ReadAll(resp.File)
	if err != nil {
		return MessageFile{}, fmt.Errorf("feishu get message resource: %w", err)
	}
	mimeType := ""
	if resp.ApiResp != nil {
		mimeType, _, _ = mime.ParseMediaType(resp.Header.Get("Content-Type"))
	}
	return MessageFile{Name: strings.TrimSpace(resp.FileName), MIMEType: mimeType, Data: data}, nil
}
