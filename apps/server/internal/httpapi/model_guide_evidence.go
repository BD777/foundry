package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type guideEvidence struct {
	sessionID string
	inputID   string
	target    store.ModelGuideAlias
	taskType  string
	effort    string
}

var errModelGuideEvidence = &statusError{http.StatusForbidden, errors.New("evidence must refer to another reachable session you dispatched or follow through an item, and to a recorded input on that session")}

func (s *Server) modelGuideEvidence(call mcpCall, owner string, observation bool) ([]guideEvidence, error) {
	var sessions, inputs []string
	if raw, ok := call.args["sessionIds"]; ok && json.Unmarshal(raw, &sessions) != nil {
		return nil, modelGuideInvalid("sessionIds must be a list of Foundry session IDs")
	}
	if raw, ok := call.args["evidenceInputIds"]; ok && json.Unmarshal(raw, &inputs) != nil {
		return nil, modelGuideInvalid("evidenceInputIds must be a list of input IDs")
	}
	if len(sessions) > store.MaxModelObservationEvidence || (len(inputs) > 0 && len(inputs) != len(sessions)) {
		return nil, modelGuideInvalid("provide up to %d evidence sessions and one input ID per session when specifying inputs", store.MaxModelObservationEvidence)
	}
	writer := call.actor.Identity.SessionID
	if len(sessions) == 0 && (call.actor.Agent() || observation) {
		return nil, errModelGuideEvidence
	}
	ctx := call.r.Context()
	result := make([]guideEvidence, 0, len(sessions))
	seen := make(map[[2]string]bool, len(sessions))
	for index, id := range sessions {
		id = strings.TrimSpace(id)
		if id == "" || id == writer {
			return nil, errModelGuideEvidence
		}
		session, err := s.store.GetAgentSessionSummary(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			return nil, errModelGuideEvidence
		}
		if err != nil {
			return nil, err
		}
		if session.CreatedByUserID != owner || !s.canReadSession(ctx, call.actor, session) {
			return nil, errModelGuideEvidence
		}
		input := session.Input.ID
		if len(inputs) > 0 {
			input = strings.TrimSpace(inputs[index])
		}
		if input == "" {
			return nil, errModelGuideEvidence
		}
		if call.actor.Agent() && session.ParentSessionID != writer {
			sender, err := s.store.SessionInputSender(ctx, session.ID, input)
			if err != nil {
				return nil, err
			}
			sentCurrent := input == session.Input.ID && session.Input.SentBySessionID == writer
			if sender != writer && !sentCurrent {
				follows, err := s.store.ModelGuideFollowedEvidence(ctx, owner, writer, session.ID)
				if err != nil {
					return nil, err
				}
				if !follows {
					return nil, errModelGuideEvidence
				}
			}
		}
		entry := guideEvidence{sessionID: session.ID, inputID: input}
		if input == session.Input.ID {
			entry.target = store.ModelGuideAlias{Runtime: session.Provider, ProviderID: session.ProfileID, Model: session.Model}
			entry.taskType = session.Input.TaskType
			switch session.Provider {
			case "claude":
				entry.effort = string(session.ClaudeEffort)
			case "codex":
				entry.effort = string(session.CodexReasoningEffort)
			case "antigravity":
				entry.effort = session.AntigravityEffort
			}
		}
		if input != session.Input.ID || observation {
			binding, err := s.store.ModelGuideUsageBinding(ctx, owner, session.ID, input)
			switch {
			case err == nil && binding.Model != "":
				if entry.target.Runtime != binding.Runtime || entry.target.ProviderID != binding.ProviderID {
					entry.effort = ""
				}
				entry.target = binding
			case err != nil && !errors.Is(err, store.ErrNotFound):
				return nil, err
			case input != session.Input.ID:
				return nil, errModelGuideEvidence
			}
		}
		key := [2]string{entry.sessionID, entry.inputID}
		if !seen[key] {
			seen[key] = true
			result = append(result, entry)
		}
	}
	return result, nil
}

func (s *Server) observeModelGuide(call mcpCall, owner, id string, evidence []guideEvidence) (string, error) {
	ctx := call.r.Context()
	taskType, err := store.NormalizeModelTaskType(mcpArgString(call.args, "taskType"))
	if err != nil {
		return "", modelGuideWriteError(err)
	}
	observation := store.ModelObservation{
		GuideID: id, Body: mcpArgString(call.args, "body"), AuthorSessionID: call.actor.Identity.SessionID,
		TaskType: taskType, Outcome: mcpArgString(call.args, "outcome"),
	}
	switch observation.Outcome {
	case "", "completed", "failed", "switched_away", "other":
	default:
		return "", modelGuideInvalid("outcome must be completed, failed, switched_away or other")
	}
	requestedRuntime := mcpArgString(call.args, "runtime")
	requestedEffort := mcpArgString(call.args, "effort")
	observation.Runtime, observation.Effort = string(evidence[0].target.Runtime), evidence[0].effort
	for _, entry := range evidence {
		if entry.target.Model == "" || (observation.TaskType != "" && entry.taskType != "" && observation.TaskType != entry.taskType) ||
			(requestedRuntime != "" && requestedRuntime != string(entry.target.Runtime)) ||
			(requestedEffort != "" && requestedEffort != entry.effort) {
			return "", modelGuideInvalid("observation fields must agree with the cited input's binding and task type")
		}
		guide, _, found, err := s.store.ResolveModelGuide(ctx, owner, entry.target)
		if err != nil {
			return "", err
		}
		if !found || guide.ID != id {
			return "", modelGuideInvalid("cited input's model does not resolve to this guide")
		}
		if observation.Runtime != string(entry.target.Runtime) {
			observation.Runtime = ""
		}
		if observation.Effort != entry.effort {
			observation.Effort = ""
		}
		observation.SessionIDs = append(observation.SessionIDs, entry.sessionID)
		observation.EvidenceInputIDs = append(observation.EvidenceInputIDs, entry.inputID)
	}
	saved, err := s.store.AppendModelObservation(ctx, owner, observation)
	if err != nil {
		return "", modelGuideWriteError(modelGuideNotFound(err))
	}
	return encodeJSON(saved)
}
