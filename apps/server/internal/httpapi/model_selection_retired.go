package httpapi

import (
	"encoding/json"
	"net/http"
)

type modelSelectionRetired struct {
	Code    string `json:"code"`
	Message string `json:"error"`
	Use     string `json:"use"`
}

func retiredModelSelection() *modelSelectionRetired {
	return &modelSelectionRetired{
		Code:    "legacy_model_selection_retired",
		Message: "Legacy model selection has been retired. Choose a model for the target workspace.",
		Use:     "model_options",
	}
}

func (r *modelSelectionRetired) Error() string   { return r.Message }
func (r *modelSelectionRetired) HTTPStatus() int { return http.StatusConflict }
func (r *modelSelectionRetired) mcpText() string {
	raw, _ := json.Marshal(r)
	return string(raw)
}

func legacyModelTool(name string) bool {
	return name == "worker_groups" || name == "get_execution_default"
}
