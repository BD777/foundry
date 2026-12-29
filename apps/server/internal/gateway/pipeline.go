// Package gateway is the one pipeline every server-held connector's requests
// go through: a session's tool talks to the connector's gateway with a
// stand-in credential, and the gateway decides, in a fixed order that a
// connector cannot reorder or skip, whether the request goes upstream:
//
//  1. authenticate  the stand-in's hash and the device credential give the
//     session's grant (common)
//  2. recheck       the session is still live on that device (SessionLive)
//     and its account still Permitted, and usable, for it (common)
//  3. Classify      which resource the request touches and which access level
//     it needs (connector)
//  4. decide        that against what the session holds: resource, level, the
//     level's scopes in the grant (common)
//  5. limit         the server's integrations switch and the token buckets
//     (common)
//  6. Upstream      the transport, streaming (connector)
//
// Whatever denies a request in 1 to 5 is worded by Refuse, in the vendor's
// error format with the structured foundry{…} part (connector). The audit
// line is written once for every request, however it ended (common).
//
// The connector supplies Classify, Refuse and Upstream (Provider); optional
// capabilities are found by type assertion, as in internal/externalaccounts:
// Entitlements (what the session holds, when more than "everything"),
// Entries (how a request enters) and LocalEndpoints (stand-in credential
// exchanges the connector answers itself, such as Feishu's tenant token
// call). Only the security skeleton is common: authentication, eligibility,
// the comparison, the refusal shell, the limits and the audit. Transport
// stays with each connector.
package gateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Device is the authenticated device a request came from.
type Device struct {
	ID          string
	OwnerUserID string
}

// Sessions reads the session a grant belongs to.
type Sessions interface {
	GetAgentSessionSummary(ctx context.Context, id string) (store.AgentSession, error)
}

// Grants keeps the session grants whose hashed stand-ins authenticate.
type Grants interface {
	FindFeishuGatewayGrant(ctx context.Context, kind, hash string) (store.FeishuGatewayGrant, error)
	DeleteFeishuGatewayGrant(ctx context.Context, id string) error
}

// Accounts reads the account and app a grant is for.
type Accounts interface {
	GetExternalAccount(ctx context.Context, id string) (store.ExternalAccount, error)
	GetExternalProviderApp(ctx context.Context, id string) (store.ExternalProviderApp, error)
}

// Scheme is how a connector's stand-in credentials look and last.
type Scheme struct {
	// Provider is the kind of account the grants are for ("feishu").
	Provider string
	// Kind names the kind of stand-in a handle is (store.FeishuHandle…),
	// or "" when it is none of this connector's.
	Kind func(handle string) string
	// Hash is what the grant stores for a handle.
	Hash func(handle string) string
	// Bearer are the kinds a forwarded call may carry in its Authorization.
	Bearer []string
	// Lifetime is how long after its issue a grant's stand-in works; zero
	// is as long as the session.
	Lifetime time.Duration
}

// Provider is what a connector supplies for each request.
type Provider interface {
	// Classify says which resource r touches and which access level it
	// needs. The returned Need is audited even when the request is denied;
	// a request the connector will never forward at all is a Denial.
	Classify(r *http.Request, lease *Lease) (Need, *Denial)
	// Refuse answers a denied request in the vendor's error format and
	// says what it told the caller, for the audit line.
	Refuse(w http.ResponseWriter, r *http.Request, denial *Denial) Refused
	// Upstream carries the request to the vendor with the account's real
	// credential. It may decline before sending anything by returning a
	// Denial; whatever it writes is the whole answer otherwise.
	Upstream(w http.ResponseWriter, r *http.Request, x *Exchange) *Denial
}

// Entitlements is an optional Provider capability: what the session holds
// of the account (zones and an access level), beyond the common checks.
type Entitlements interface {
	Holdings(ctx context.Context, lease *Lease) (Holdings, *Denial)
}

// Entry says how a request enters the pipeline; the default is a forwarded
// call whose stand-in is the Authorization bearer.
type Entry struct {
	// Handle is the stand-in the call presents, of one of Kinds.
	Handle string
	Kinds  []string
	// Grant is a grant already identified some other way (a single-use
	// ticket); Handle is then unused.
	Grant *store.FeishuGatewayGrant
	// Local: the connector answers this call itself (Answer), not Upstream.
	Local bool
	// Raw: the answer takes over the connection, so the response is not
	// wrapped and Exchange.Status says how it ended.
	Raw  bool
	Data any
	// Denial refuses the call before any credential is looked at.
	Denial *Denial
}

// Entries is an optional Provider capability: how each request enters the
// pipeline, where the default (a forwarded call whose stand-in is the
// Authorization bearer) does not fit. It may refuse a request before any
// credential is looked at, and may read the body if it puts it back.
type Entries interface {
	Enter(r *http.Request) Entry
}

// LocalEndpoints is an optional Provider capability: calls the connector
// answers itself, with stand-ins (Feishu's tenant token and user refresh
// calls, its event connection). Entries marks them Local.
type LocalEndpoints interface {
	// Answer replies to a local call whose grant was authenticated and
	// rechecked. It writes the answer itself, or returns a Denial.
	Answer(w http.ResponseWriter, r *http.Request, x *Exchange, entry Entry) *Denial
}

// Pipeline serves one connector's gateway.
type Pipeline struct {
	Scheme   Scheme
	Provider Provider
	Sessions Sessions
	Grants   Grants
	Accounts Accounts
	// Access resolves workspace bindings and the Personal Agent's connector
	// opt-out. A pipeline cannot recheck a session without it.
	Access externalaccounts.ConnectorAccessStore
	// Permission is the assistant package resolver. It is required when
	// Access belongs to a store holding assistants.
	Permission permission.Store
	// Confirm creates and consumes confirmation cards for risk writes.
	Confirm Confirmer
	Audit   Sink
	// Levels order the access levels the connector knows, lowest first; a
	// request needing a level is allowed to a holder of that level or a
	// higher one. A level's Scopes must be in the account's grant.
	Levels []store.ExternalAccessLevel
	// Limits are taken in order before a request goes upstream.
	Limits []Limit
	// Checks are the tool version checks in progress whose grants act
	// for no session; nil allows none.
	Checks *Checks
	// Unavailable, if set, says why nothing may be sent upstream now.
	Unavailable func() error
	Now         func() time.Time
	Logf        func(format string, args ...any)
}

func (p *Pipeline) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

func (p *Pipeline) logf(format string, args ...any) {
	if p.Logf != nil {
		p.Logf(format, args...)
	}
}

// Serve answers one request from an authenticated device. It is the only
// way a request reaches Upstream.
func (p *Pipeline) Serve(w http.ResponseWriter, r *http.Request, device Device) {
	started := p.now()
	entry := Entry{Handle: Bearer(r), Kinds: p.Scheme.Bearer}
	if entries, ok := p.Provider.(Entries); ok {
		entry = entries.Enter(r)
	}
	writeSummary, writeGroup := takeWriteLabels(r)
	x := &Exchange{Device: device}
	body := &countingBody{ReadCloser: r.Body}
	writer := &countingWriter{ResponseWriter: w}
	if !entry.Raw {
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = body
		}
		w = writer
	}
	var denial *Denial
	var refused Refused
	defer func() {
		record := Record{Request: r, Device: device, Lease: x.Lease, Grant: x.Grant, Need: x.Need, Denial: denial, Outcome: x.Outcome, Detail: x.Need.Detail, Status: x.Status, Started: started, Duration: p.now().Sub(started)}
		if x.Detail != nil {
			record.Detail = x.Detail
		}
		if !entry.Raw {
			record.Status, record.BytesIn, record.BytesOut = writer.status, body.n, writer.n
		}
		if denial != nil {
			record.Outcome, record.Message = denial.outcome(), refused.Message
			if entry.Raw {
				record.Status = refused.Status
			}
		}
		if p.Audit != nil {
			p.Audit.Record(r.Context(), record)
		}
	}()
	fail := func(d *Denial) {
		denial = d
		refused = p.Provider.Refuse(w, r, d)
	}

	if entry.Denial != nil {
		fail(entry.Denial)
		return
	}
	lease, presented, d := p.authenticate(r.Context(), entry, device)
	x.Grant = presented
	if d != nil {
		fail(d)
		return
	}
	x.Lease = lease
	if entry.Local {
		local, ok := p.Provider.(LocalEndpoints)
		if !ok {
			fail(&Denial{Reason: ReasonInternal, Err: errors.New("a local entry for a connector that answers none")})
			return
		}
		if d := local.Answer(w, r, x, entry); d != nil {
			fail(d)
		}
		return
	}
	held, d := p.holdings(r.Context(), lease)
	if d != nil {
		fail(d)
		return
	}
	lease.Held = held
	need, d := p.Provider.Classify(r, lease)
	x.Need = need
	if d == nil {
		d = p.decide(lease, need)
	}
	// A person's private chat only reads (store.AgentSession.Private).
	if d == nil && need.Write && lease.Session.Private {
		d = &Denial{Reason: ReasonConnectorRead, Message: "a private chat only reads through its connectors"}
	}
	var permissionAccess permission.Access
	if d == nil && p.Permission != nil {
		var err error
		permissionAccess, err = permission.Resolve(r.Context(), p.Permission, lease.Session)
		if err != nil {
			d = &Denial{Reason: ReasonInternal, Err: err}
		} else if permissionAccess.Applicable {
			switch permissionAccess.ConnectorLevel(lease.Account.ID) {
			case store.ConnectorAccessLevelOff:
				d = &Denial{Reason: ReasonConnectorOff}
			case store.ConnectorAccessLevelRead:
				if need.Write {
					d = &Denial{Reason: ReasonConnectorRead}
				}
			}
		}
	}
	// A channel-lineage session writes without a card only inside what it
	// was granted (DEV-265); every other write waits for the person. Other
	// sessions keep the connector's risk rule.
	confirmWrite, grantMiss := need.Risk != "" && permissionAccess.Applicable, false
	// Only a write is checked against the session's grants; reads keep the
	// access-level rules (DEV-265).
	if need.Write && permissionAccess.Applicable && (permissionAccess.Channel != nil || len(permissionAccess.Grants) > 0) {
		inside := permissionAccess.WriteInsideGrant(lease.Account.ID, need.Objects, need.Auxiliary)
		confirmWrite, grantMiss = !inside, !inside
	}
	if d == nil && confirmWrite {
		if p.Confirm == nil {
			d = &Denial{Reason: ReasonInternal, Err: errors.New("risk write has no confirmation service")}
		} else {
			request, err := p.confirmationRequest(r, lease, need)
			request.Purpose, request.Group = writeSummary, writeGroup
			request.AssistantID = permissionAccess.Agent.ID
			if err != nil {
				d = &Denial{Reason: ReasonBadRequest, Message: err.Error()}
			} else {
				decision, refusal := p.Confirm.Review(r.Context(), request)
				if refusal != nil {
					d = refusal
				} else if !decision.Approved {
					reason := ReasonNeedsConfirmation
					message := ""
					if grantMiss {
						reason = ReasonWriteOutsideGrant
						message = grantDenialMessage(permissionAccess, lease.Account, decision.ProposalID)
					}
					d = &Denial{
						Reason: reason, Message: message, ProposalID: decision.ProposalID,
						Summary: decision.Summary, ExpiresAt: decision.ExpiresAt,
					}
				}
			}
		}
	}
	if d == nil && p.Unavailable != nil {
		if err := p.Unavailable(); err != nil {
			d = &Denial{Reason: ReasonUnavailable, Message: err.Error(), Err: err}
		}
	}
	if d == nil {
		d = p.limit(lease)
	}
	if d != nil {
		fail(d)
		return
	}
	if d := p.Provider.Upstream(w, r, x); d != nil {
		fail(d)
		return
	}
	if x.Outcome == "" {
		x.Outcome = OutcomeForwarded
	}
}

// grantDenialMessage words a write that lies outside the session's grant
// (DEV-265): what it may write, and that the request waits for the person.
func grantDenialMessage(access permission.Access, account store.ExternalAccount, proposalID string) string {
	name := strings.TrimSpace(account.Label)
	if name == "" {
		name = account.ID
	}
	granted := []string{}
	for _, grant := range access.Grants {
		if grant.AccountID == account.ID {
			granted = append(granted, grant.ObjectType+" "+grant.ObjectID)
		}
	}
	message := "write_outside_grant: this session has no write grant for account " + name
	if len(granted) > 0 {
		message = "write_outside_grant: this session may write only to " + strings.Join(granted, ", ") + " on account " + name
	}
	if proposalID != "" {
		message += "; the write waits for approval (proposal " + proposalID + "); this session is told the answer"
	}
	return message + "."
}

func (p *Pipeline) confirmationRequest(r *http.Request, lease *Lease, need Need) (ConfirmationRequest, error) {
	body := []byte{}
	if need.Body != nil {
		// The provider rewrote the body (a channel footer); the person
		// approves exactly what Foundry would send (DEV-265).
		body = need.Body
	} else if r.Body != nil && r.Body != http.NoBody {
		raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
		_ = r.Body.Close()
		r.Body = io.NopCloser(strings.NewReader(string(raw)))
		if err != nil {
			return ConfirmationRequest{}, fmt.Errorf("read the request to confirm it: %w", err)
		}
		if len(raw) > 1<<20 {
			return ConfirmationRequest{}, errors.New("a risk write's body must be at most 1 MiB")
		}
		body = raw
	}
	sum := sha256.Sum256(body)
	method, path := strings.ToUpper(r.Method), r.URL.EscapedPath()
	query := r.URL.RawQuery
	fingerprint := sha256.Sum256([]byte(lease.Grant.SessionID + "\x00" + lease.Grant.AccountID + "\x00" + method + "\x00" + path + "\x00" + query + "\x00" + hex.EncodeToString(sum[:])))
	return ConfirmationRequest{
		Lease: lease, Need: need, Method: method, Path: path, Query: query,
		BodyDigest: hex.EncodeToString(sum[:]), Body: body,
		Fingerprint: hex.EncodeToString(fingerprint[:]),
		Summary:     need.RiskSummary,
		Objects:     need.Objects, Labels: need.Labels, Auxiliary: need.Auxiliary, Text: need.Text, Replay: need.Replay, Operation: need.Operation,
	}, nil
}

// authenticate is step 1 and 2: the stand-in (or the grant it was already
// resolved to) on the device that runs its session, and the session and
// account rechecked. A refused call whose stand-in names a grant of the
// calling device also answers that grant, so its audit line names the
// session and account it was refused for.
func (p *Pipeline) authenticate(ctx context.Context, entry Entry, device Device) (*Lease, *store.FeishuGatewayGrant, *Denial) {
	var grant store.FeishuGatewayGrant
	var kind string
	if entry.Grant != nil {
		grant = *entry.Grant
	} else {
		kind = p.Scheme.Kind(entry.Handle)
		if kind == "" || !slices.Contains(entry.Kinds, kind) {
			return nil, nil, &Denial{Reason: ReasonNoCredential}
		}
		found, err := p.Grants.FindFeishuGatewayGrant(ctx, kind, p.Scheme.Hash(entry.Handle))
		if errors.Is(err, store.ErrNotFound) {
			return nil, nil, &Denial{Reason: ReasonAccessEnded}
		}
		if err != nil {
			return nil, nil, &Denial{Reason: ReasonInternal, Err: err}
		}
		grant = found
	}
	if device.ID == "" || grant.DeviceID != device.ID || grant.UserID != device.OwnerUserID {
		return nil, nil, &Denial{Reason: ReasonAccessEnded}
	}
	presented := &grant
	lease, err := p.Live(ctx, Subject{SessionID: grant.SessionID, WorkspaceID: grant.WorkspaceID, DeviceID: grant.DeviceID, UserID: grant.UserID, AccountID: grant.AccountID, AppID: grant.AppID}, device.OwnerUserID)
	if errors.Is(err, ErrSessionEnded) {
		if deleteErr := p.Grants.DeleteFeishuGatewayGrant(ctx, grant.ID); deleteErr != nil {
			p.logf("gateway: drop the grant of ended session %s: %v", grant.SessionID, deleteErr)
		}
		return nil, presented, &Denial{Reason: ReasonAccessEnded}
	}
	if errors.Is(err, ErrAccessEnded) {
		return nil, presented, &Denial{Reason: ReasonAccessEnded}
	}
	if err != nil {
		return nil, presented, &Denial{Reason: ReasonInternal, Err: err}
	}
	lease.Grant, lease.Kind, lease.Device = grant, kind, device
	if p.Scheme.Lifetime > 0 {
		created, err := time.Parse(time.RFC3339Nano, grant.CreatedAt)
		if err != nil || p.now().After(created.Add(p.Scheme.Lifetime)) {
			return nil, presented, &Denial{Reason: ReasonHandleExpired}
		}
	}
	return lease, presented, nil
}

// ErrSessionEnded: the session is gone (deleted), archived, or not the
// grant's (another device or person). Its grants are spent.
var ErrSessionEnded = errors.New("session ended")

// SessionLive says whether a session may still act through the connectors
// its workspace grants (DEV-215): for as long as it exists and is not
// archived. A connector grant is a standing one (an account bound to the
// session's workspace, allowed by its permission package); a session holds
// it whatever its turns do: between turns, while its agent works on its own
// (background commands, Monitor, timers, subagents), after a failed or
// canceled turn it may be continued from, across Worker and Server restarts.
// What ends it is the grant (unbound, stopped, removed, the permission
// package: checked per call by the caller) or the session (archived,
// deleted: ErrSessionEnded). Device, owner and workspace are checked by the
// caller.
func SessionLive(session store.AgentSession) error {
	if session.ID == "" || session.ArchivedAt != "" {
		return ErrSessionEnded
	}
	return nil
}

// SupersededGrantKeep is how long a grant stays after a newer one of the
// same session and account was issued. The older one's holder (a kept
// agent process started with an earlier turn's environment) moves to the
// newer one with its next renewal or profile read; a day is far past any
// handle's Lifetime.
const SupersededGrantKeep = 24 * time.Hour

// ErrAccessEnded: the account may no longer be used by that session.
var ErrAccessEnded = errors.New("this session's access through Foundry has ended: the session was archived or deleted, or the account was stopped, removed or unbound from its workspace, or the assistant's permission package no longer allows it; ask the person to check Connectors in Foundry")

// Subject names the session and account a grant (or a connection a gateway
// handed over) acts for.
type Subject struct {
	SessionID   string
	WorkspaceID string
	DeviceID    string
	// UserID started the session and owns the account.
	UserID    string
	AccountID string
	// AppID is the external provider app (xapp_…).
	AppID string
}

// Live is step 2: the session live (SessionLive) on the subject's device,
// the account Permitted for it (externalaccounts.Eligible: also usable now)
// by a device owned by deviceOwner. It answers ErrSessionEnded or
// ErrAccessEnded, or a store error.
func (p *Pipeline) Live(ctx context.Context, s Subject, deviceOwner string) (*Lease, error) {
	if IsCheck(s.SessionID) {
		return p.liveCheck(ctx, s, deviceOwner)
	}
	session, err := p.Sessions.GetAgentSessionSummary(ctx, s.SessionID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, ErrSessionEnded
	}
	if err != nil {
		return nil, err
	}
	if session.DeviceID != s.DeviceID || session.CreatedByUserID != s.UserID {
		return nil, ErrSessionEnded
	}
	if err := SessionLive(session); err != nil {
		return nil, err
	}
	// A grant follows its session's workspace; the grant is not spent by a
	// session that moved, it simply is not valid there.
	if session.WorkspaceID != s.WorkspaceID {
		return nil, ErrAccessEnded
	}
	account, err := p.Accounts.GetExternalAccount(ctx, s.AccountID)
	if err != nil {
		return nil, ErrAccessEnded
	}
	if p.Access == nil {
		return nil, errors.New("gateway pipeline has no connector access store")
	}
	policy, err := externalaccounts.ResolvePolicy(ctx, p.Access, session)
	if err != nil {
		return nil, err
	}
	if account.Provider != p.Scheme.Provider || account.AppID != s.AppID || !externalaccounts.EligibleFor(account, account.WorkspaceIDs, session.WorkspaceID, session.CreatedByUserID, deviceOwner, policy) {
		return nil, ErrAccessEnded
	}
	app, err := p.Accounts.GetExternalProviderApp(ctx, account.AppID)
	if err != nil {
		return nil, ErrAccessEnded
	}
	return &Lease{Session: session, Account: account, App: app}, nil
}

// liveCheck is step 2 for a check's grant: the check still in progress on
// the subject's device, by its owner, with that account, and the account
// the owner's own, server-held and usable (externalaccounts.CheckEligible).
// No workspace is involved: a check is not a session in one.
func (p *Pipeline) liveCheck(ctx context.Context, s Subject, deviceOwner string) (*Lease, error) {
	check, ok := p.Checks.Active(s.SessionID)
	if !ok || check.DeviceID != s.DeviceID || check.UserID != s.UserID || check.AccountID != s.AccountID {
		return nil, ErrSessionEnded
	}
	account, err := p.Accounts.GetExternalAccount(ctx, s.AccountID)
	if err != nil {
		return nil, ErrAccessEnded
	}
	if account.Provider != p.Scheme.Provider || account.AppID != s.AppID || !externalaccounts.CheckEligible(account, s.UserID, deviceOwner) {
		return nil, ErrAccessEnded
	}
	app, err := p.Accounts.GetExternalProviderApp(ctx, account.AppID)
	if err != nil {
		return nil, ErrAccessEnded
	}
	session := store.AgentSession{ID: s.SessionID, DeviceID: s.DeviceID, CreatedByUserID: s.UserID, Status: "running"}
	return &Lease{Session: session, Account: account, App: app}, nil
}

// holdings is what the session holds: the connector's own account of it
// when it has one, else everything its highest level gives.
func (p *Pipeline) holdings(ctx context.Context, lease *Lease) (Holdings, *Denial) {
	if e, ok := p.Provider.(Entitlements); ok {
		return e.Holdings(ctx, lease)
	}
	held := Holdings{GrantedScopes: lease.Account.GrantedScopes}
	if len(p.Levels) > 0 {
		held.Level = p.Levels[len(p.Levels)-1].Name
	}
	return held, nil
}

// decide is step 4, the comparison every connector gets the same way: the
// resource must be one the session holds, then the level, then the level's
// scopes in the grant.
func (p *Pipeline) decide(lease *Lease, need Need) *Denial {
	if need.Resource != "" && !slices.Contains(lease.Held.Resources, need.Resource) {
		return &Denial{Reason: ReasonNotBound, Resource: need.Resource, Current: lease.Held.Level}
	}
	if need.Otherwise != nil {
		return need.Otherwise
	}
	if need.Level == "" {
		return nil
	}
	rank := func(name string) int {
		return slices.IndexFunc(p.Levels, func(l store.ExternalAccessLevel) bool { return l.Name == name })
	}
	needed, held := rank(need.Level), rank(lease.Held.Level)
	if needed < 0 || held < needed {
		return &Denial{Reason: ReasonAccessLevel, Needed: need.Level, Current: lease.Held.Level}
	}
	var missing []string
	for _, scope := range p.Levels[needed].Scopes {
		if !slices.Contains(lease.Held.GrantedScopes, scope) {
			missing = append(missing, scope)
		}
	}
	if len(missing) > 0 {
		return &Denial{Reason: ReasonScopeMissing, Needed: need.Level, Current: lease.Held.Level, Missing: missing}
	}
	return nil
}

// limit is step 7's first half: a token from every limit, in order.
func (p *Pipeline) limit(lease *Lease) *Denial {
	now := p.now()
	for _, limit := range p.Limits {
		if allowed, wait := limit.Take(limit.Key(lease), now); !allowed {
			return &Denial{Reason: ReasonRateLimited, Wait: wait}
		}
	}
	return nil
}

// Bearer is the stand-in a request carries in its Authorization header.
func Bearer(r *http.Request) string {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(header) > 7 && strings.EqualFold(header[:7], "Bearer ") {
		return strings.TrimSpace(header[7:])
	}
	return ""
}
