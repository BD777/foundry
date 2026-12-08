package run

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/runtimes"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// ReasonUsedDeviceDefault is a run's selection reason when its chosen
// account or model could not run on the target computer and the person
// allowed the computer's default instead (whenUnavailable).
const ReasonUsedDeviceDefault = "unavailable_used_device_default"

const (
	ReasonExecutionDefault     = "execution_default"
	ReasonExecutionAlternative = "execution_alternative"
)

// Resolve chooses once from the accounts of the data workspace. A new
// executor uses its execution model's default.
func (s *Resolver) Resolve(ctx context.Context, agent store.PersonalAgent, role, workspaceID string) (store.PersonalAgentRunSnapshot, error) {
	return s.resolve(ctx, agent, role, workspaceID, "default")
}

// ResolveExecutor resolves a new helper from the default or one named
// alternative. A continued session keeps its own model through PinSession.
func (s *Resolver) ResolveExecutor(ctx context.Context, agent store.PersonalAgent, workspaceID, executionChoice string) (store.PersonalAgentRunSnapshot, error) {
	return s.resolve(ctx, agent, "executor", workspaceID, executionChoice)
}

// An explicit choice never falls back to a different account implicitly.
func (s *Resolver) resolve(ctx context.Context, agent store.PersonalAgent, role, workspaceID, executionChoice string) (store.PersonalAgentRunSnapshot, error) {
	preference, err := personalagent.RunPreference(agent.Settings, role)
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, invalid("%v", err)
	}
	if workspaceID == "" && role == "coordinator" {
		workspaceID = agent.WorkspaceID
	}
	if role == "coordinator" && workspaceID != agent.WorkspaceID {
		return store.PersonalAgentRunSnapshot{}, invalid("the coordinator runs in its own assistant workspace")
	}
	workspace, err := s.store.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	required := store.WorkspaceRoleMember
	if role == "memory" || role == "governance" {
		required = store.WorkspaceRoleOwner
	}
	if !store.WorkspaceRoleAtLeast(roles[workspace.ID], required) {
		return store.PersonalAgentRunSnapshot{}, &personalagent.Refusal{Status: http.StatusForbidden, Err: errors.New("workspace permission does not allow this role")}
	}
	if workspace.ID != agent.WorkspaceID && !(role == "memory" && s.personMemoryWorkspace(ctx, agent.UserID, workspace.ID)) {
		pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
		if err != nil {
			return store.PersonalAgentRunSnapshot{}, err
		}
		if !(permission.Access{Applicable: true, Agent: agent, Package: pkg}).WorkspaceAllowed(workspace.ID) {
			return store.PersonalAgentRunSnapshot{}, &personalagent.Refusal{Status: http.StatusForbidden, Err: errors.New("the assistant's permissions do not include this workspace")}
		}
	}
	if err := store.RequireDeviceAvailable(ctx, s.store, workspace.DeviceID); err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	if role != "coordinator" && !personalagent.DeviceSettings(agent.Settings.Devices, workspace.DeviceID, agent.HomeDeviceID).AllowWork {
		return store.PersonalAgentRunSnapshot{}, invalid("execution_on_device_not_allowed")
	}
	if workspace.ArchivedAt != "" || workspace.UnavailableOnDevice != nil {
		return store.PersonalAgentRunSnapshot{}, invalid("workspace_unavailable")
	}
	accounts, err := s.accounts.WorkspaceAccounts(ctx, workspace, agent.UserID)
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	preferenceReason := "configured"
	if role == "executor" {
		preference, preferenceReason, err = s.executorPreference(ctx, agent, workspace, executionChoice)
		if err != nil {
			return store.PersonalAgentRunSnapshot{}, err
		}
	}
	if preference.Disabled {
		return store.PersonalAgentRunSnapshot{}, invalid("this assistant role is disabled")
	}
	if preference.DeviceID != "" && preference.DeviceID != workspace.DeviceID {
		return store.PersonalAgentRunSnapshot{}, invalid("execution_location_mismatch: this role runs on the data workspace's computer")
	}
	pick := func(profileID, runtime string) (Account, bool) {
		if profileID == "device_default" {
			return s.accounts.Pick(accounts, runtime, "")
		}
		for _, account := range accounts {
			if account.ProfileID == profileID && account.Usable && (runtime == "" || account.Runtime == runtime) {
				return account, true
			}
		}
		return Account{}, false
	}
	chosen, found := pick(preference.ProfileID, preference.Runtime)
	reason := preferenceReason
	if preference.ProfileID == "device_default" {
		reason = "device_default"
	}
	if !found {
		// Fallbacks are explicit, scope-bounded choices on this computer.
		// Cross-device execution needs a separate, authorized workspace move.
		for _, target := range preference.Fallbacks {
			if target.DeviceID != workspace.DeviceID || !slices.Contains(target.WorkspaceIDs, workspace.ID) {
				continue
			}
			if candidate, ok := pick(target.ProfileID, target.Runtime); ok {
				chosen, found = candidate, true
				preference.ProfileID, preference.Runtime, preference.Model, preference.Effort = target.ProfileID, target.Runtime, target.Model, target.Effort
				reason = "configured_fallback"
				break
			}
		}
	}
	if !found && preference.WhenUnavailable == "device_default" && preference.ProfileID != "device_default" {
		if candidate, ok := s.accounts.Pick(accounts, "", ""); ok {
			chosen, found, reason = candidate, true, ReasonUsedDeviceDefault
			preference.ProfileID, preference.Runtime, preference.Model, preference.Effort = "device_default", "", "", ""
		}
	}
	if !found {
		return store.PersonalAgentRunSnapshot{}, &personalagent.Refusal{Status: http.StatusConflict, Err: errors.New("account_unavailable: choose an account available on the target computer")}
	}
	run, err := s.settle(ctx, workspace, chosen, preference)
	if err != nil && preference.WhenUnavailable == "device_default" && preference.ProfileID != "device_default" && strings.Contains(err.Error(), "model_unavailable") {
		// The account is here but not the chosen model: the computer's default.
		if candidate, ok := s.accounts.Pick(accounts, "", ""); ok {
			chosen, reason = candidate, ReasonUsedDeviceDefault
			preference.ProfileID, preference.Runtime, preference.Model, preference.Effort = "device_default", "", "", ""
			run, err = s.settle(ctx, workspace, chosen, preference)
		}
	}
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	profile, providerConfigHash, model, effort := run.profile, run.providerConfigHash, run.model, run.effort
	origin := ""
	if parsed, err := url.Parse(profile.BaseURL); err == nil && parsed.Scheme != "" && parsed.Host != "" {
		origin = parsed.Scheme + "://" + parsed.Host
	}
	configHash, err := flow.Fingerprint(struct {
		Role                                                                           string
		Preference                                                                     store.PersonalAgentRunPreference
		Device, Workspace, Profile, Model, Effort, Fingerprint, Origin, ProviderConfig string
	}{role, preference, workspace.DeviceID, workspace.ID, chosen.ProfileID, model, effort, chosen.Agent.ProfileFingerprint, origin, providerConfigHash})
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	return store.PersonalAgentRunSnapshot{
		UserID: agent.UserID, AssistantID: agent.ID, Role: role, WorkspaceID: workspace.ID, DeviceID: workspace.DeviceID, AccountLabel: profile.AccountLabel,
		Runtime: chosen.Runtime, ProfileID: chosen.ProfileID, AgentID: chosen.Agent.ID, Model: model, Effort: effort,
		ProfileFingerprint: chosen.Agent.ProfileFingerprint, ProviderOrigin: origin, ProviderConfigHash: providerConfigHash, ConfigHash: configHash,
		SelectionReason: reason,
	}, nil
}

type executorModels struct {
	defaultChoice store.ExecutionModelChoice
	alternatives  []store.ExecutionModelChoice
}

// ExecutionModels are the models a person's new session in a workspace runs
// on: one default and the alternatives the person allows.
type ExecutionModels struct {
	Default      store.ExecutionModelChoice
	Alternatives []store.ExecutionModelChoice
	// Scope says where Default comes from: "assistant" (the assistant's own
	// set), "workspace" or "global" (a stored execution default), "" when
	// none is set.
	Scope string
}

// ResolveExecutionModels is the one place the model a new session runs on is
// chosen when its caller named none: the assistant's own execution models
// when it has them, else the workspace's stored default, else the person's
// global one. get_execution_default answers with it, and create_session
// starts a child that named no model on it.
func (s *Resolver) ResolveExecutionModels(ctx context.Context, userID string, assistantModels *store.PersonalAgentExecutionModels, workspaceID string) (ExecutionModels, error) {
	if assistantModels != nil {
		return ExecutionModels{
			Default: store.ExecutionModelChoice{
				ProviderKind: assistantModels.ProviderKind, ProviderID: assistantModels.ProviderID,
				Runtime: assistantModels.Runtime, Model: assistantModels.Model,
				WorkerGroupID: assistantModels.WorkerGroupID, Effort: assistantModels.Effort,
			},
			Alternatives: assistantModels.Alternatives,
			Scope:        "assistant",
		}, nil
	}
	for _, scope := range []string{workspaceID, ""} {
		stored, err := s.store.GetExecutionDefault(ctx, userID, scope)
		if errors.Is(err, store.ErrExecutionDefaultNotFound) {
			continue
		}
		if err != nil {
			return ExecutionModels{}, err
		}
		from := "global"
		if stored.WorkspaceID != "" {
			from = "workspace"
		}
		return ExecutionModels{
			Default: store.ExecutionModelChoice{
				ProviderKind: store.ExecutionModelChoiceProviderKind(stored.ProviderKind),
				ProviderID:   stored.ProviderID, Runtime: store.NativeRuntimeID(stored.Runtime),
				Model: stored.Model, WorkerGroupID: stored.WorkerGroupID, Effort: stored.Effort,
			},
			Alternatives: stored.Alternatives,
			Scope:        from,
		}, nil
	}
	return ExecutionModels{}, nil
}

// executorModels is the assistant's view of the same resolution.
func (s *Resolver) executorModels(ctx context.Context, agent store.PersonalAgent, workspaceID string) (executorModels, bool, error) {
	models, err := s.ResolveExecutionModels(ctx, agent.UserID, agent.Settings.ExecutionModels, workspaceID)
	if err != nil || models.Scope == "" {
		return executorModels{}, false, err
	}
	return executorModels{defaultChoice: models.Default, alternatives: models.Alternatives}, true, nil
}

func normalizedExecutionChoice(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	if value == "" {
		return "default"
	}
	return value
}

func selectedExecutionChoice(models executorModels, executionChoice string) (store.ExecutionModelChoice, string, error) {
	choice := normalizedExecutionChoice(executionChoice)
	if choice == "default" {
		return models.defaultChoice, ReasonExecutionDefault, nil
	}
	value := strings.TrimPrefix(choice, "alternative:")
	if index, err := strconv.Atoi(value); err == nil && index >= 1 && index <= len(models.alternatives) {
		return models.alternatives[index-1], ReasonExecutionAlternative, nil
	}
	for _, alternative := range models.alternatives {
		if strings.EqualFold(alternative.ID, value) || strings.EqualFold(personalagent.ExecutionChoiceID(alternative), value) {
			return alternative, ReasonExecutionAlternative, nil
		}
	}
	return store.ExecutionModelChoice{}, "", invalid("executionChoice %q is not this execution model's default or one of its alternatives; use default, an alternative's 1-based number, or its id", executionChoice)
}

func validateExecutionChoice(choice store.ExecutionModelChoice) error {
	if choice.WorkerGroupID != "" {
		if choice.ProviderID != "" || choice.Runtime != "" || choice.Model != "" || choice.Effort != "" {
			return invalid("an execution choice must be a worker group or a provider with a model, not both")
		}
		return nil
	}
	if choice.ProviderID == "" || choice.Model == "" || !runtimes.Caps(string(choice.Runtime)).AllowAutoDispatch {
		return invalid("an execution choice needs workerGroupId, or providerId, runtime and model")
	}
	return nil
}

// ValidateExecutorChoice refuses a named alternative that this helper's
// effective execution model does not offer. It does not reserve a worker
// group member or inspect accounts: delivery still waits for availability.
func (s *Resolver) ValidateExecutorChoice(ctx context.Context, agent store.PersonalAgent, workspaceID, executionChoice string) error {
	models, found, err := s.executorModels(ctx, agent, workspaceID)
	if err != nil {
		return err
	}
	if !found {
		if normalizedExecutionChoice(executionChoice) != "default" {
			return invalid("executionChoice %q is unavailable because this helper has no execution model alternatives; use default", executionChoice)
		}
		return nil
	}
	choice, _, err := selectedExecutionChoice(models, executionChoice)
	if err != nil {
		return err
	}
	return validateExecutionChoice(choice)
}

func (s *Resolver) executorPreference(ctx context.Context, agent store.PersonalAgent, workspace store.WorkspaceProjection, executionChoice string) (store.PersonalAgentRunPreference, string, error) {
	models, found, err := s.executorModels(ctx, agent, workspace.ID)
	if err != nil {
		return store.PersonalAgentRunPreference{}, "", err
	}
	if !found {
		if normalizedExecutionChoice(executionChoice) != "default" {
			return store.PersonalAgentRunPreference{}, "", invalid("executionChoice %q is unavailable because this helper has no execution model alternatives; use default", executionChoice)
		}
		preference, err := personalagent.RunPreference(agent.Settings, "executor")
		if err != nil {
			return store.PersonalAgentRunPreference{}, "", invalid("%v", err)
		}
		reason := "configured"
		if preference.ProfileID == "device_default" {
			reason = "device_default"
		}
		return preference, reason, nil
	}
	choice, reason, err := selectedExecutionChoice(models, executionChoice)
	if err != nil {
		return store.PersonalAgentRunPreference{}, "", err
	}
	if err := validateExecutionChoice(choice); err != nil {
		return store.PersonalAgentRunPreference{}, "", err
	}
	if choice.WorkerGroupID != "" {
		group, err := s.store.GetWorkerGroup(ctx, choice.WorkerGroupID)
		if errors.Is(err, store.ErrWorkerGroupNotFound) || err == nil && group.OwnerUserID != agent.UserID {
			return store.PersonalAgentRunPreference{}, "", invalid("worker group %q is not one of this person's groups", choice.WorkerGroupID)
		}
		if err != nil {
			return store.PersonalAgentRunPreference{}, "", err
		}
		member, err := s.accounts.ChooseWorkerGroupMember(ctx, group, workspace)
		if err != nil {
			return store.PersonalAgentRunPreference{}, "", err
		}
		choice.ProviderKind, choice.ProviderID = store.ExecutionModelChoiceProviderKind(member.ProviderKind), member.ProviderID
		choice.Runtime, choice.Model, choice.Effort = member.Runtime, member.Model, member.Effort
	}
	preference := store.PersonalAgentRunPreference{
		ProfileID: choice.ProviderID, Runtime: string(choice.Runtime), Model: choice.Model, Effort: choice.Effort,
	}
	if err := personalagent.ValidateRunPreference(preference); err != nil {
		return store.PersonalAgentRunPreference{}, "", invalid("%v", err)
	}
	return preference, reason, nil
}

// Pin is the run of the assistant's operationID, resolved the first time
// and kept: asked again, it answers the same snapshot, and refuses another
// role or workspace for the operation.
func (s *Resolver) Pin(ctx context.Context, agent store.PersonalAgent, operationID, role, workspaceID string) (store.PersonalAgentRunSnapshot, error) {
	return s.PinExecutor(ctx, agent, operationID, role, workspaceID, "default")
}

// PinIn is Pin for a coordinator turn the assistant runs in another of its
// workspaces on its computer (a message channel's, DEV-203): the account,
// model and budget are its own workspace's, the run is placed in
// workspaceID.
func (s *Resolver) PinIn(ctx context.Context, agent store.PersonalAgent, operationID, workspaceID string) (store.PersonalAgentRunSnapshot, error) {
	return s.pin(ctx, agent, operationID, "coordinator", workspaceID, func() (store.PersonalAgentRunSnapshot, error) {
		snapshot, err := s.Resolve(ctx, agent, "coordinator", agent.WorkspaceID)
		if err != nil {
			return snapshot, err
		}
		workspace, err := s.store.GetWorkspace(ctx, workspaceID)
		if err != nil {
			return snapshot, err
		}
		if workspace.DeviceID != snapshot.DeviceID {
			return snapshot, invalid("the workspace is not on the assistant's computer")
		}
		// The account's agent is the device's report of it in that workspace.
		accounts, err := s.accounts.WorkspaceAccounts(ctx, workspace, agent.UserID)
		if err != nil {
			return snapshot, err
		}
		index := slices.IndexFunc(accounts, func(account Account) bool {
			return account.ProfileID == snapshot.ProfileID && account.Runtime == snapshot.Runtime
		})
		if index < 0 {
			return snapshot, &personalagent.Refusal{Status: http.StatusConflict, Err: errors.New("account_unavailable: the assistant's account is not offered in the workspace")}
		}
		snapshot.WorkspaceID, snapshot.AgentID = workspace.ID, accounts[index].Agent.ID
		return snapshot, nil
	})
}

// PinExecutor is Pin with the coordinator's choice for a new helper.
func (s *Resolver) PinExecutor(ctx context.Context, agent store.PersonalAgent, operationID, role, workspaceID, executionChoice string) (store.PersonalAgentRunSnapshot, error) {
	return s.pin(ctx, agent, operationID, role, workspaceID, func() (store.PersonalAgentRunSnapshot, error) {
		if role == "executor" {
			return s.ResolveExecutor(ctx, agent, workspaceID, executionChoice)
		}
		return s.Resolve(ctx, agent, role, workspaceID)
	})
}

// ReasonInputBudget is a create_session run's selection reason: the input's
// own snapshot, which carries the executor role's token and time budget.
const ReasonInputBudget = "create_session"

// PinHelperInput records the run of a helper the assistant starts through
// create_session, keyed to that input: the executor role's budget, with the
// account the input names or ApplyHelperDefaults filled. It is the same
// snapshot mechanism dispatch pins, so budget enforcement has one path.
func (s *Resolver) PinHelperInput(ctx context.Context, agent store.PersonalAgent, input *store.CreateAgentSessionInput) error {
	if input.InputID == "" {
		return invalid("a budgeted helper needs its input id")
	}
	id := flow.Key("parun", agent.UserID, "input:"+input.InputID)
	if existing, err := s.store.GetPersonalAgentRunSnapshot(ctx, agent.ID, id); err == nil {
		if existing.WorkspaceID != input.WorkspaceID || existing.InputID != input.InputID {
			return store.ErrIdempotencyConflict
		}
		input.ExecutionBudget = ExecutionBudget(existing)
		return nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return err
	}
	workspace, err := s.store.GetWorkspace(ctx, input.WorkspaceID)
	if err != nil {
		return err
	}
	effort := input.Effort()
	configHash, err := flow.Fingerprint(struct {
		Role, Input, Device, Workspace, Profile, Runtime, Model, Effort string
	}{"executor", input.InputID, workspace.DeviceID, workspace.ID, input.ProfileID, input.Provider, input.Model, effort})
	if err != nil {
		return err
	}
	snapshot, err := s.store.RecordPersonalAgentRunSnapshot(ctx, store.PersonalAgentRunSnapshot{
		ID: id, InputID: input.InputID, UserID: agent.UserID, AssistantID: agent.ID, Role: "executor",
		WorkspaceID: workspace.ID, DeviceID: workspace.DeviceID,
		Runtime: input.Provider, ProfileID: input.ProfileID, AgentID: input.AgentID, Model: input.Model, Effort: effort,
		ConfigHash:      configHash,
		SelectionReason: ReasonInputBudget,
	})
	if err != nil {
		return err
	}
	input.ExecutionBudget = ExecutionBudget(snapshot)
	return nil
}

func (s *Resolver) pin(ctx context.Context, agent store.PersonalAgent, operationID, role, workspaceID string, resolve func() (store.PersonalAgentRunSnapshot, error)) (store.PersonalAgentRunSnapshot, error) {
	id := flow.Key("parun", agent.UserID, operationID)
	existing, err := s.store.GetPersonalAgentRunSnapshot(ctx, agent.ID, id)
	if err == nil {
		if existing.Role != role || existing.WorkspaceID != workspaceID {
			return existing, &personalagent.Refusal{Status: http.StatusConflict, Err: store.ErrIdempotencyConflict}
		}
		return existing, nil
	}
	if !errors.Is(err, store.ErrNotFound) {
		return existing, err
	}
	snapshot, err := resolve()
	if err != nil {
		return snapshot, err
	}
	snapshot.ID = id
	snapshot.InputID = flow.InputID(operationID)
	return s.store.RecordPersonalAgentRunSnapshot(ctx, snapshot)
}

// ReasonContinuedSession is a run's selection reason when it continues a
// session in that session's own account and model (§f-4: a conversation
// does not change model midway).
const ReasonContinuedSession = "continued_session"

// PinSession is Pin for an operation that continues session: the run keeps
// the session's own account, model and effort, with the role's budget. It
// checks only that the session's computer, workspace and the person's
// permission still allow it, never the role's account choice.
func (s *Resolver) PinSession(ctx context.Context, agent store.PersonalAgent, operationID, role string, session store.AgentSession) (store.PersonalAgentRunSnapshot, error) {
	id := flow.Key("parun", agent.UserID, operationID)
	existing, err := s.store.GetPersonalAgentRunSnapshot(ctx, agent.ID, id)
	if err == nil {
		if existing.Role != role || existing.WorkspaceID != session.WorkspaceID {
			return existing, &personalagent.Refusal{Status: http.StatusConflict, Err: store.ErrIdempotencyConflict}
		}
		return existing, nil
	}
	if !errors.Is(err, store.ErrNotFound) {
		return existing, err
	}
	workspace, err := s.store.GetWorkspace(ctx, session.WorkspaceID)
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	if err := store.RequireDeviceAvailable(ctx, s.store, workspace.DeviceID); err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	if !store.WorkspaceRoleAtLeast(roles[workspace.ID], store.WorkspaceRoleMember) {
		return store.PersonalAgentRunSnapshot{}, &personalagent.Refusal{Status: http.StatusForbidden, Err: errors.New("workspace permission does not allow this role")}
	}
	if workspace.ArchivedAt != "" || workspace.UnavailableOnDevice != nil {
		return store.PersonalAgentRunSnapshot{}, invalid("workspace_unavailable")
	}
	effort := session.Effort()
	configHash, err := flow.Fingerprint(struct {
		Role, Session, Device, Workspace, Profile, Runtime, Model, Effort string
	}{role, session.ID, workspace.DeviceID, workspace.ID, session.ProfileID, session.Provider, session.Model, effort})
	if err != nil {
		return store.PersonalAgentRunSnapshot{}, err
	}
	return s.store.RecordPersonalAgentRunSnapshot(ctx, store.PersonalAgentRunSnapshot{
		ID: id, InputID: flow.InputID(operationID), UserID: agent.UserID, AssistantID: agent.ID, Role: role,
		WorkspaceID: workspace.ID, DeviceID: workspace.DeviceID, Runtime: session.Provider, ProfileID: session.ProfileID,
		AgentID: session.AgentID, Model: session.Model, Effort: effort, ConfigHash: configHash,
		SelectionReason: ReasonContinuedSession,
	})
}

// PinLaunch binds a new durable operation to the model its dispatcher chose.
func (s *Resolver) PinLaunch(ctx context.Context, agent store.PersonalAgent, operationID, workspaceID string, binding store.ModelLaunchBinding) (store.PersonalAgentRunSnapshot, error) {
	const role = "executor" // Legacy budget identity; it no longer chooses the model.
	return s.pin(ctx, agent, operationID, role, workspaceID, func() (store.PersonalAgentRunSnapshot, error) {
		workspace, err := s.store.GetWorkspace(ctx, workspaceID)
		if err != nil {
			return store.PersonalAgentRunSnapshot{}, err
		}
		if workspace.DeviceID != binding.DeviceID {
			return store.PersonalAgentRunSnapshot{}, fmt.Errorf("execution location changed")
		}
		accounts, err := s.accounts.WorkspaceAccounts(ctx, workspace, agent.UserID)
		if err != nil {
			return store.PersonalAgentRunSnapshot{}, err
		}
		for _, account := range accounts {
			if !account.Usable || account.ProfileID != binding.ProfileID || account.Runtime != binding.Runtime ||
				(binding.ProfileID == "" && account.Agent.ID != binding.AgentID) ||
				(binding.ProfileFingerprint != "" && account.Agent.ProfileFingerprint != binding.ProfileFingerprint) {
				continue
			}
			config, err := s.AccountConfiguration(ctx, workspace, account)
			if err != nil {
				return store.PersonalAgentRunSnapshot{}, err
			}
			hash, err := flow.Fingerprint(binding)
			if err != nil {
				return store.PersonalAgentRunSnapshot{}, err
			}
			return store.PersonalAgentRunSnapshot{
				UserID: agent.UserID, AssistantID: agent.ID, Role: role, WorkspaceID: workspace.ID, DeviceID: workspace.DeviceID,
				Runtime: binding.Runtime, ProfileID: binding.ProfileID, AgentID: account.Agent.ID, Model: binding.Model,
				Effort: binding.Effort, SelectionReason: binding.Reason, ProviderConfigHash: config, ConfigHash: hash,
				ProfileFingerprint: account.Agent.ProfileFingerprint,
			}, nil
		}
		return store.PersonalAgentRunSnapshot{}, fmt.Errorf("selected account is unavailable")
	})
}

// SessionInput is the session a pinned run starts with prompt.
func SessionInput(snapshot store.PersonalAgentRunSnapshot, prompt, inputID string) store.CreateAgentSessionInput {
	input := store.CreateAgentSessionInput{
		CreatedByUserID: snapshot.UserID, WorkspaceID: snapshot.WorkspaceID,
		ProfileID: snapshot.ProfileID, Provider: snapshot.Runtime, Model: snapshot.Model,
		Prompt: prompt, InputID: inputID, Source: store.SessionSourceChat,
		ExecutionBudget: ExecutionBudget(snapshot),
	}
	if input.ProfileID == "" {
		input.AgentID = snapshot.AgentID
	}
	input.SetEffort(snapshot.Runtime, snapshot.Effort)
	return input
}

// CheckPinned refuses a pinned run that would no longer run as pinned:
// its computer, workspace, permission or account changed.
func (s *Resolver) CheckPinned(ctx context.Context, snapshot store.PersonalAgentRunSnapshot) error {
	if err := store.RequireDeviceAvailable(ctx, s.store, snapshot.DeviceID); err != nil {
		return err
	}
	workspace, err := s.store.GetWorkspace(ctx, snapshot.WorkspaceID)
	if err != nil {
		return err
	}
	if workspace.DeviceID != snapshot.DeviceID {
		return fmt.Errorf("execution location changed")
	}
	if workspace.ArchivedAt != "" || workspace.UnavailableOnDevice != nil {
		return fmt.Errorf("workspace is unavailable")
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, snapshot.UserID)
	if err != nil {
		return err
	}
	required := store.WorkspaceRoleMember
	if snapshot.Role == "memory" || snapshot.Role == "governance" {
		required = store.WorkspaceRoleOwner
	}
	if !store.WorkspaceRoleAtLeast(roles[workspace.ID], required) {
		return fmt.Errorf("workspace permission changed")
	}
	agent, e := s.store.GetAssistant(ctx, snapshot.AssistantID)
	if e != nil {
		return e
	}
	if snapshot.Role != "coordinator" && !personalagent.DeviceSettings(agent.Settings.Devices, workspace.DeviceID, agent.HomeDeviceID).AllowWork {
		return fmt.Errorf("execution_on_device_not_allowed")
	}
	accounts, err := s.accounts.WorkspaceAccounts(ctx, workspace, snapshot.UserID)
	if err != nil {
		return err
	}
	for _, account := range accounts {
		if account.ProfileID == snapshot.ProfileID && account.Usable && account.Runtime == snapshot.Runtime &&
			(snapshot.ProfileFingerprint == "" || snapshot.ProfileFingerprint == account.Agent.ProfileFingerprint) {
			current, e := s.AccountConfiguration(ctx, workspace, account)
			if e != nil {
				return e
			}
			if current != snapshot.ProviderConfigHash {
				return fmt.Errorf("pinned account configuration changed; configure an explicit new attempt")
			}

			return nil
		}
	}
	return fmt.Errorf("pinned account is unavailable; configure an explicit new attempt")
}

// ExecutionBudget marks a pinned run's input: its snapshot names the run
// the control stops. Legacy token and time fields stay zero (DEV-271).
func ExecutionBudget(snapshot store.PersonalAgentRunSnapshot) *store.SessionExecutionBudget {
	return &store.SessionExecutionBudget{SnapshotID: snapshot.ID}
}

// Opaque configuration hash, not an authentication assertion. Credentials are
// never read here. Rotation of a key within the same configured account remains
// that account's operation, not permission to silently choose another provider.
func providerConfiguration(p store.ProfileDefinition) string {
	value, _ := flow.Fingerprint(struct {
		Runtime, Auth, Connection, URL, Prefix, ClaudePermission, CodexSandbox, CodexApproval, Transport, Speed string
		Windows                                                                                                 map[string]int64
	}{p.Runtime, p.AuthMode, p.ConnectionType, p.BaseURL, p.PromptPrefix, p.ClaudePermissionMode, p.CodexSandboxMode, p.CodexApprovalPolicy, p.CodexTransport, p.CodexSpeed, p.ContextWindows})
	return value
}

// Binds observed configuration and cached identity, never credentials or an
// assertion that the provider has authenticated this account online.
func (s *Resolver) AccountConfiguration(ctx context.Context, workspace store.WorkspaceProjection, account Account) (string, error) {
	if account.Kind == "model_service" {
		p, err := s.store.GetProfile(ctx, account.ProfileID)
		if err != nil {
			return "", err
		}
		return providerConfiguration(p), nil
	}
	p := fallbackProfile(account)
	profiles, err := s.store.ListAgentProfiles(ctx, workspace.DeviceID)
	if err != nil {
		return "", err
	}
	for _, observed := range profiles {
		if observed.ID == account.ProfileID {
			p = observed
			break
		}
	}
	return deviceConfiguration(p), nil
}

func fallbackProfile(account Account) store.AgentProfileProjection {
	return store.AgentProfileProjection{ID: account.ProfileID, Runtime: account.Runtime, Fingerprint: account.Agent.ProfileFingerprint, ConnectionType: account.Agent.ConnectionType, AuthMode: account.Agent.AuthMode, ConfigScope: account.Agent.ConfigScope, ConfigLabel: account.Agent.ConfigLabel}
}

func deviceConfiguration(p store.AgentProfileProjection) string {
	value, _ := flow.Fingerprint(struct {
		Runtime, Profile, Fingerprint, Connection, URL, AccountLabel, AuthMode, Scope, Section, KeySource, Command string
	}{p.Runtime, p.ID, p.Fingerprint, p.ConnectionType, p.BaseURL, p.AccountLabel, p.AuthMode, p.ConfigScope, p.ConfigSection, p.KeySource, p.CommandLabel})
	return value
}

// settled is an account's profile, model and effort for a run.
type settled struct {
	profile            store.AgentProfileProjection
	providerConfigHash string
	model, effort      string
}

// settle reads chosen's profile on the workspace's computer and checks the
// preference's model and effort against it.
func (s *Resolver) settle(ctx context.Context, workspace store.WorkspaceProjection, chosen Account, preference store.PersonalAgentRunPreference) (settled, error) {
	providerConfigHash := ""
	var profile store.AgentProfileProjection
	profiles, err := s.store.ListAgentProfiles(ctx, workspace.DeviceID)
	if err != nil {
		return settled{}, err
	}
	for _, p := range profiles {
		if p.ID == chosen.ProfileID {
			profile = p
			break
		}
	}
	if chosen.Kind == "model_service" {
		service, err := s.store.GetProfile(ctx, chosen.ProfileID)
		if err != nil {
			return settled{}, err
		}
		providerConfigHash = providerConfiguration(service)
		profile.ID, profile.Runtime, profile.Model, profile.Models = service.ID, service.Runtime, service.Model, service.Models
		profile.BaseURL, profile.ClaudeEffort, profile.CodexReasoningEffort, profile.AntigravityEffort = service.BaseURL, service.ClaudeEffort, service.CodexReasoningEffort, service.AntigravityEffort
	}
	if chosen.Kind != "model_service" {
		if profile.ID == "" {
			profile = fallbackProfile(chosen)
		}
		providerConfigHash = deviceConfiguration(profile)
	}
	model := preference.Model
	if model == "" {
		model = profile.Model
	}
	if len(profile.Models) > 0 && model != "" && model != profile.Model && !slices.Contains(profile.Models, model) {
		return settled{}, invalid("model_unavailable: the chosen account does not advertise this model")
	}
	effort := preference.Effort
	if effort == "" {
		effort = profile.Effort()
	}
	if effort != "" && !store.ValidRuntimeEffort(chosen.Runtime, effort) {
		return settled{}, invalid("effort is not supported by this runtime")
	}
	return settled{profile: profile, providerConfigHash: providerConfigHash, model: model, effort: effort}, nil
}

// personMemoryWorkspace is whether workspaceID holds the person's memory
// layer, which every assistant of theirs recalls (knowledge.Recalls): its
// upkeep may run as any of them, whatever their permission package lists.
func (s *Resolver) personMemoryWorkspace(ctx context.Context, user, workspaceID string) bool {
	vaults, err := s.store.ListKnowledgeVaults(ctx, user)
	if err != nil {
		return false
	}
	for _, v := range vaults {
		if v.Kind == "memory" && v.Scope == store.MemoryScopePerson && v.WorkspaceID == workspaceID {
			return true
		}
	}
	return false
}
