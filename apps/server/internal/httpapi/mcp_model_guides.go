package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// modelGuideMCPTools is the tool Issue, clarification and verifier sessions
// never see; only the person's own chats and assistant read and write guides.
var modelGuideMCPTools = map[string]bool{"model_guides": true}

func modelGuideInvalid(message string, args ...any) error {
	return &statusError{http.StatusBadRequest, fmt.Errorf(message, args...)}
}

func mcpModelGuideAlias(call mcpCall) store.ModelGuideAlias {
	return store.ModelGuideAlias{
		ProviderKind: mcpArgString(call.args, "providerKind"), ProviderID: mcpArgString(call.args, "providerId"),
		Runtime: store.NativeRuntimeID(mcpArgString(call.args, "runtime")), Model: mcpArgString(call.args, "model"),
	}
}

type modelGuideSave struct {
	Guide store.ModelGuide `json:"guide"`
	// Saved is false when the request changed nothing, so no revision was made.
	Saved bool   `json:"saved"`
	Code  string `json:"code,omitempty"`
}

func (s *Server) modelGuidesForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	owner, err := modelGuideOwner(s, ctx, call.actor)
	if err != nil {
		return "", err
	}
	id := mcpArgString(call.args, "id")
	needID := func() error {
		if id == "" {
			return modelGuideInvalid("id is required: the guide's canonical id; resolve finds it from a provider's model id")
		}
		return nil
	}
	action := mcpArgString(call.args, "action")
	taskType := mcpArgString(call.args, "taskType")
	switch action {
	case "upsert", "add_alias", "remove_alias", "edit_vocabulary", "observe":
		evidence, err := s.modelGuideEvidence(call, owner, action == "observe")
		if err != nil {
			return "", err
		}
		if action == "observe" {
			if err := needID(); err != nil {
				return "", err
			}
			return s.observeModelGuide(call, owner, id, evidence)
		}
	}
	switch action {
	case "list":
		list, err := s.listModelGuides(ctx, owner, taskType)
		if err != nil {
			return "", err
		}
		return encodeJSON(list)
	case "resolve":
		resolution, err := s.resolveModelGuide(ctx, owner, mcpModelGuideAlias(call), taskType)
		if err != nil {
			return "", err
		}
		return encodeJSON(resolution)
	case "get":
		if err := needID(); err != nil {
			return "", err
		}
		if _, ok := call.args["revision"]; ok {
			revision, err := s.store.GetModelGuideRevision(ctx, owner, id, mcpArgNumber(call.args, "revision", 0))
			if err != nil {
				return "", modelGuideNotFound(err)
			}
			return encodeJSON(revision)
		}
		offset, limit := modelObservationArgs(call)
		detail, err := s.modelGuideDetail(ctx, owner, id, offset, limit)
		if err != nil {
			return "", err
		}
		return encodeJSON(detail)
	case "observations":
		if err := needID(); err != nil {
			return "", err
		}
		return s.modelObservationsForMCP(call, owner, id)
	case "upsert":
		return s.upsertModelGuideForMCP(call, owner)
	case "add_alias", "remove_alias":
		if err := needID(); err != nil {
			return "", err
		}
		return s.editModelGuideAliasForMCP(call, owner, id, action == "add_alias")
	case "get_vocabulary":
		vocabulary, err := s.store.GetModelTaskVocabulary(ctx, owner)
		if err != nil {
			return "", err
		}
		return encodeJSON(vocabulary)
	case "edit_vocabulary":
		input, err := decodeModelVocabularyEdit(call.args)
		if err != nil {
			return "", err
		}
		result, err := s.editModelVocabulary(ctx, owner, input)
		if errors.Is(err, store.ErrModelGuideConflict) {
			return encodeJSON(modelVocabularyConflict{Code: "revision_conflict", Current: result})
		}
		if err != nil {
			return "", modelGuideWriteError(err)
		}
		return encodeJSON(result)
	default:
		return "", modelGuideInvalid("action must be list, get, observations, resolve, upsert, add_alias, remove_alias, observe, get_vocabulary or edit_vocabulary")
	}
}

func (s *Server) modelObservationsForMCP(call mcpCall, owner, id string) (string, error) {
	if _, err := s.store.GetModelGuide(call.r.Context(), owner, id); err != nil {
		return "", modelGuideNotFound(err)
	}
	offset, limit := modelObservationArgs(call)
	page, err := s.modelObservationPage(call.r.Context(), owner, id, offset, limit)
	if err != nil {
		return "", err
	}
	return encodeJSON(page)
}

func modelObservationArgs(call mcpCall) (int, int) {
	return mcpArgNumber(call.args, "offset", 0), min(mcpArgNumber(call.args, "limit", defaultModelObservations), maxModelObservations)
}

func modelGuideExpectedRevision(raw json.RawMessage) (int, error) {
	var revision *int
	if json.Unmarshal(raw, &revision) != nil || revision == nil || *revision < 0 {
		return 0, modelGuideInvalid("expectedRevision must be a nonnegative integer (0 on create)")
	}
	return *revision, nil
}

// applyModelGuideSections sets the sections the call names and keeps the rest.
func applyModelGuideSections(sections *store.ModelGuideSections, given map[string]*string) error {
	for name, value := range given {
		if value == nil {
			continue
		}
		found := false
		for _, section := range store.ModelGuideSectionValues(sections) {
			if section.Name == name {
				*section.Value, found = strings.TrimSpace(*value), true
			}
		}
		if !found {
			return modelGuideInvalid("unknown section %q: use summary, strengths, weaknesses, briefing, avoid, pitfalls or settings", name)
		}
	}
	return nil
}

func (s *Server) upsertModelGuideForMCP(call mcpCall, owner string) (string, error) {
	result, err := s.upsertModelGuide(call.r.Context(), call.actor, owner, mcpArgString(call.args, "id"), call.args)
	if err != nil && !errors.Is(err, store.ErrModelGuideConflict) {
		return "", modelGuideWriteError(err)
	}
	return encodeJSON(result)
}

func (s *Server) upsertModelGuide(ctx context.Context, actor Actor, owner, id string, args map[string]json.RawMessage) (modelGuideSave, error) {
	summary := mcpArgString(args, "changeSummary")
	if id == "" || summary == "" {
		return modelGuideSave{}, modelGuideInvalid("upsert needs id and changeSummary")
	}
	expected, err := modelGuideExpectedRevision(args["expectedRevision"])
	if err != nil {
		return modelGuideSave{}, err
	}

	var sections map[string]*string
	if raw, ok := args["sections"]; ok {
		if err := json.Unmarshal(raw, &sections); err != nil {
			return modelGuideSave{}, modelGuideInvalid("sections must be an object of section name to Markdown text")
		}
	}
	var notes map[string][]string
	if raw, ok := args["taskNotes"]; ok {
		if err := json.Unmarshal(raw, &notes); err != nil {
			return modelGuideSave{}, modelGuideInvalid("taskNotes must map task type IDs to bullet lists or null")
		}
		if err := store.ValidateModelTaskNotes(notes); err != nil {
			return modelGuideSave{}, err
		}
	}
	var aliases []store.ModelGuideAlias
	rawAliases, replaceAliases := args["aliases"]
	if replaceAliases && json.Unmarshal(rawAliases, &aliases) != nil {
		return modelGuideSave{}, modelGuideInvalid("aliases must be a list of {providerKind?, providerId?, runtime?, model}")
	}
	_, hasOwner := args["owner"]
	_, hasFamily := args["family"]
	updater, err := s.modelGuideUpdater(ctx, actor, owner)
	if err != nil {
		return modelGuideSave{}, err
	}
	guide, saved, err := s.store.EditModelGuide(ctx, owner, id, store.ModelGuideEdit{
		ExpectedRevision: expected, ChangeSummary: summary, UpdatedBy: updater,
		Apply: func(guide *store.ModelGuide) error {
			if displayName := mcpArgString(args, "displayName"); displayName != "" {
				guide.DisplayName = displayName
			} else if guide.DisplayName == "" {
				guide.DisplayName = id
			}
			if hasOwner {
				guide.Owner = mcpArgString(args, "owner")
			}
			if hasFamily {
				guide.Family = mcpArgString(args, "family")
			}
			if replaceAliases {
				guide.Aliases = aliases
			}
			if len(notes) > 0 && guide.TaskNotes == nil {
				guide.TaskNotes = make(map[string][]string)
			}
			for key, bullets := range notes {
				if len(bullets) == 0 {
					delete(guide.TaskNotes, key)
				} else {
					guide.TaskNotes[key] = bullets
				}
			}
			return applyModelGuideSections(&guide.Sections, sections)
		},
	})
	return guideSaveResult(guide, saved, err), err
}

func guideSaveResult(guide store.ModelGuide, saved bool, err error) modelGuideSave {
	result := modelGuideSave{Guide: guide, Saved: saved}
	if errors.Is(err, store.ErrModelGuideConflict) {
		result.Code = "revision_conflict"
	}
	return result
}

func (s *Server) editModelGuideAliasForMCP(call mcpCall, owner, id string, add bool) (string, error) {
	ctx := call.r.Context()
	expected, err := modelGuideExpectedRevision(call.args["expectedRevision"])
	if err != nil {
		return "", err
	}
	alias, err := normalizeModelGuideTarget(mcpModelGuideAlias(call))
	if err != nil {
		return "", err
	}
	summary := mcpArgString(call.args, "changeSummary")
	if summary == "" {
		verb := "Add"
		if !add {
			verb = "Remove"
		}
		summary = verb + " alias " + alias.Model
	}
	updater, err := s.modelGuideUpdater(ctx, call.actor, owner)
	if err != nil {
		return "", err
	}
	removed := false
	guide, saved, err := s.store.EditModelGuide(ctx, owner, id, store.ModelGuideEdit{
		ExpectedRevision: expected, ChangeSummary: summary, UpdatedBy: updater,
		Apply: func(guide *store.ModelGuide) error {
			if guide.Revision == 0 {
				return store.ErrModelGuideNotFound
			}
			key := store.ModelGuideAliasKey(alias)
			kept := make([]store.ModelGuideAlias, 0, len(guide.Aliases)+1)
			for _, existing := range guide.Aliases {
				if store.ModelGuideAliasKey(existing) == key {
					removed = true
					continue
				}
				kept = append(kept, existing)
			}
			if add {
				kept = append(kept, alias)
			}
			guide.Aliases = kept
			return nil
		},
	})
	if errors.Is(err, store.ErrModelGuideConflict) {
		return encodeJSON(guideSaveResult(guide, saved, err))
	}
	if err != nil {
		return "", modelGuideWriteError(modelGuideNotFound(err))
	}
	if !add && !removed {
		return "", &statusError{http.StatusNotFound, errors.New("the guide has no such alias; get shows its aliases")}
	}
	return encodeJSON(modelGuideSave{Guide: guide, Saved: saved})
}

func modelGuideWriteError(err error) error {
	var status *statusError
	if errors.As(err, &status) || store.IsBusy(err) {
		return err
	}
	if errors.Is(err, store.ErrModelGuideAliasTaken) {
		return &statusError{http.StatusConflict, err}
	}
	if errors.Is(err, store.ErrModelGuideInvalid) {
		return &statusError{http.StatusBadRequest, err}
	}
	return err
}
