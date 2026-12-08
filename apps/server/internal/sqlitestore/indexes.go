package sqlitestore

// indexStatements covers the predicates and orderings the workspace-scoped
// list queries actually use today. Each index mirrors one concrete query.
func indexStatements() []string {
	return []string{
		// ListIssues / claimNextIssue
		`CREATE INDEX IF NOT EXISTS idx_issues_workspace_updated ON issues (workspace_id, updated_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_issues_status_updated ON issues (status, updated_at ASC)`,
		`CREATE INDEX IF NOT EXISTS idx_issues_short_id ON issues (short_id)`,
		// ListAgentSessions / GetAgentSession
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_workspace_updated ON agent_sessions (workspace_id, updated_at DESC)`,
		// The chat list, by last conversation activity
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_workspace_activity ON agent_sessions (workspace_id, activity_at DESC)`,
		// A parent's children
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_parent ON agent_sessions (parent_session_id)`,
		// A device's sessions, wherever they ran (device removal)
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_device ON agent_sessions (device_id)`,
		// ActiveAgentSessions: only the few sessions that run hold an entry.
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_active ON agent_sessions (status) WHERE status IN ('running','blocked')`,
		// QueuedAgentSessions: only sessions waiting for their device.
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_queued ON agent_sessions (status) WHERE status = 'queued'`,
		// DeviceSessionTimers, on every device work poll: only the few
		// sessions that hold timers (DEV-395; it read every Claude session of
		// the device, 80–110 ms per poll on dev).
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_scheduled ON agent_sessions (device_id) WHERE json_extract(payload_json, '$.scheduled') IS NOT NULL`,
		// The model guide stats and the guide list's task labels: only the
		// sessions that carry a task type (they parsed every session's payload;
		// 0.21 s on a copy of the dev tables, 0.03 s with it).
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_task_type ON agent_sessions (json_extract(payload_json, '$.input.taskType')) WHERE json_extract(payload_json, '$.input.taskType') <> ''`,
		`CREATE INDEX IF NOT EXISTS idx_agent_session_events_session_created ON agent_session_events (session_id, created_at ASC)`,
		// AgentSessionStateEvents: only the events that have a state key.
		`CREATE INDEX IF NOT EXISTS idx_agent_session_events_state ON agent_session_events (session_id, created_at, state_key) WHERE state_key <> ''`,
		// backfillSessionStateKeys: only the events whose key is not computed yet.
		`CREATE INDEX IF NOT EXISTS idx_agent_session_events_unkeyed ON agent_session_events (session_id) WHERE state_key IS NULL`,
		// ListAgents / getAgent / replaceWorkspaceAgents
		`CREATE INDEX IF NOT EXISTS idx_agents_workspace_device ON agents (workspace_id, device_id)`,
		`CREATE INDEX IF NOT EXISTS idx_agents_workspace_provider_updated ON agents (workspace_id, provider, updated_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_agents_device ON agents (device_id)`,
		// ListAgentProfiles
		`CREATE INDEX IF NOT EXISTS idx_agent_profiles_device_runtime ON agent_profiles (device_id, runtime, id)`,
		// ListWorkspaceFiles / ListAssets and their replacements
		`CREATE INDEX IF NOT EXISTS idx_workspace_files_workspace_path ON workspace_files (workspace_id, path)`,
		`CREATE INDEX IF NOT EXISTS idx_assets_workspace_name ON assets (workspace_id, name)`,
	}
}
