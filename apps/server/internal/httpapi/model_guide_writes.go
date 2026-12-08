package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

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
