package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type modelVocabularyEdit struct {
	ExpectedRevision *int                  `json:"expectedRevision"`
	Entries          []store.ModelTaskType `json:"entries"`
}

type modelVocabularyConflict struct {
	Code    string                    `json:"code"`
	Current store.ModelTaskVocabulary `json:"current"`
}

func decodeModelVocabularyEdit(args map[string]json.RawMessage) (modelVocabularyEdit, error) {
	var input modelVocabularyEdit
	expected, err := modelGuideExpectedRevision(args["expectedRevision"])
	if err != nil {
		return input, err
	}
	input.ExpectedRevision = &expected
	if json.Unmarshal(args["entries"], &input.Entries) != nil {
		return input, modelGuideInvalid("entries must be a list of task types")
	}
	return input, nil
}

func (s *Server) editModelVocabulary(ctx context.Context, owner string, input modelVocabularyEdit) (store.ModelTaskVocabulary, error) {
	if input.ExpectedRevision == nil || *input.ExpectedRevision < 0 {
		return store.ModelTaskVocabulary{}, modelGuideInvalid("expectedRevision must be a nonnegative integer (0 on create)")
	}
	return s.store.EditModelTaskVocabulary(ctx, owner, *input.ExpectedRevision, input.Entries)
}

func (s *Server) handleGetModelTaskVocabulary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	result, err := s.store.GetModelTaskVocabulary(ctx, actorFromContext(ctx).AccountID())
	writeResult(w, result, err)
}

func (s *Server) handlePutModelTaskVocabulary(w http.ResponseWriter, r *http.Request) {
	var input modelVocabularyEdit
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	ctx := r.Context()
	result, err := s.editModelVocabulary(ctx, actorFromContext(ctx).AccountID(), input)
	if errors.Is(err, store.ErrModelGuideConflict) {
		writeJSON(w, http.StatusConflict, modelVocabularyConflict{Code: "revision_conflict", Current: result})
		return
	}
	writeResult(w, result, modelGuideWriteError(err))
}

func (s *Server) handlePutModelGuide(w http.ResponseWriter, r *http.Request) {
	var args map[string]json.RawMessage
	if !decodeJSONRequest(w, r, &args) {
		return
	}
	ctx := r.Context()
	actor := actorFromContext(ctx)
	result, err := s.upsertModelGuide(ctx, actor, actor.AccountID(), r.PathValue("id"), args)
	if errors.Is(err, store.ErrModelGuideConflict) {
		writeJSON(w, http.StatusConflict, result)
		return
	}
	writeResult(w, result, modelGuideWriteError(err))
}
