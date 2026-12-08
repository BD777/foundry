package httpapi

import (
	"net/http"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
)

func (s *Server) handleModelPreference(w http.ResponseWriter, r *http.Request) {
	ctx, owner := r.Context(), actorFromContext(r.Context()).AccountID()
	var value struct {
		Preference string `json:"preference"`
	}
	if r.Method == http.MethodPut {
		if !decodeJSONRequest(w, r, &value) {
			return
		}
		preference, err := personalagent.NormalizeModelPreference(value.Preference)
		if err != nil {
			writeResult(w, nil, invalid("%s", err))
			return
		}
		value.Preference = preference
		writeResult(w, value, s.store.PutModelPreference(ctx, owner, preference))
		return
	}
	preference, err := s.store.GetModelPreference(ctx, owner)
	value.Preference = preference
	writeResult(w, value, err)
}
